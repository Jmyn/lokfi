/**
 * Portfolio observations: what was held, at which prices and rates, after a
 * sync. The rules are in docs/portfolio-observations.md.
 *
 * An observation is written once and never changed. Everything it needs is
 * stored with it, so later price, rate or preference changes cannot alter it.
 */
import type { BrokerageAccount, BrokeragePosition } from '@lokfi/brokerage-core'
import { getBackupRestoreRevision } from '../db/backup'
import type { FxRateRecord, LokfiDatabase } from '../db/db'
import type {
  DbBrokerageSyncRun,
  DbPortfolioObservation,
  DbPortfolioObservationCash,
  DbPortfolioObservationPosition,
  ObservationIssue,
  ObservationSource,
} from '../db/portfolioHistory'
import { loadRates } from '../fx/loadRates'
import { buildAssignmentLookup, getSecurityKey } from './portfolioBuckets'
import { describeValuationIssue, valuePortfolio, valuePosition } from './portfolioValuation'
import { addDays, marketSession } from './tradingCalendar'

/** Net asset value is always recorded in these, whatever currency is preferred */
const REQUIRED_CURRENCIES = ['USD', 'SGD'] as const
/** Recorded when a rate is available, because it can be chosen as display currency */
const OPTIONAL_CURRENCIES = ['HKD'] as const
/** Rates are not published on weekends and holidays; older ones than this are not from the same market */
const MAX_RATE_AGE_DAYS = 7

export interface ObservationRecords {
  observation: DbPortfolioObservation
  positions: DbPortfolioObservationPosition[]
  cash: DbPortfolioObservationCash[]
}

interface ObservationInput {
  /** Sources that are set up or have stored data */
  sources: string[]
  runs: DbBrokerageSyncRun[]
  positions: BrokeragePosition[]
  accounts: BrokerageAccount[]
  bucketBySecurity: Map<string, string>
  fx: FxRateRecord | null
}

/** Build the observation of the stored portfolio, or null when no source has synced yet. */
export function buildObservation(input: ObservationInput): ObservationRecords | null {
  const { positions, accounts, fx } = input
  const issues: ObservationIssue[] = []
  const usedRuns = new Map<string, DbBrokerageSyncRun>()
  const sources: ObservationSource[] = []

  for (const source of [...input.sources].sort()) {
    const runs = input.runs
      .filter((run) => run.source === source)
      .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt))
    const latest = runs[0]
    if (!latest) {
      issues.push({ kind: 'not_synced', source })
      continue
    }
    if (latest.status !== 'complete') {
      issues.push({ kind: 'sync_failed', source, categories: latest.failedCategories })
    }
    usedRuns.set(latest.id, latest)
    // Holdings come from the last run that could read them, and are the first thing a run requests
    const priced = runs.find((run) => !run.failedCategories.includes('positions'))
    if (priced) usedRuns.set(priced.id, priced)
    sources.push({ source, syncRunId: latest.id, status: latest.status, ...(priced && { pricedAt: priced.startedAt }) })
  }

  const sessions = sources.flatMap(({ source, pricedAt }) =>
    pricedAt ? [{ source, pricedAt, session: marketSession(new Date(pricedAt)) }] : []
  )
  if (sessions.length === 0) return null
  const valuationDate = sessions.map(({ session }) => session.date).reduce((a, b) => (a > b ? a : b))
  for (const { source, pricedAt, session } of sessions) {
    if (session.date !== valuationDate) issues.push({ kind: 'older_prices', source, pricedAt })
  }

  const usedCurrencies = new Set<string>([
    ...REQUIRED_CURRENCIES,
    ...OPTIONAL_CURRENCIES,
    ...positions.map(({ currency }) => currency),
    ...accounts.map(({ currency }) => currency),
  ])
  if (fx && fx.date < addDays(valuationDate, -MAX_RATE_AGE_DAYS)) issues.push({ kind: 'old_rates', date: fx.date })

  const capturedAt = [...usedRuns.values()].map(({ finishedAt }) => finishedAt).reduce((a, b) => (a > b ? a : b))
  const nav: Record<string, number> = {}
  const valueIn = (currency: (typeof REQUIRED_CURRENCIES)[number] | (typeof OPTIONAL_CURRENCIES)[number]) => {
    const valuation = valuePortfolio({
      positions,
      accounts,
      currency,
      fxRates: fx?.rates ?? null,
      asOf: new Date(capturedAt),
    })
    // Without a rate the total leaves money out, which is unknown rather than less
    if (valuation.total !== null && !valuation.issues.some(({ kind }) => kind === 'missing_fx')) {
      nav[currency] = valuation.total
    }
    return valuation
  }
  const valuations = REQUIRED_CURRENCIES.map(valueIn)
  for (const currency of OPTIONAL_CURRENCIES) valueIn(currency)

  const seen = new Set<string>()
  for (const issue of valuations.flatMap((valuation) => valuation.issues)) {
    const key = JSON.stringify(issue)
    // Age is judged above, by trading date
    if (issue.kind === 'stale' || seen.has(key)) continue
    seen.add(key)
    issues.push(issue)
  }
  for (const { source, status } of sources) {
    if (status !== 'complete') continue // already explained by the failed sync
    // Something missing also prevents the comparison, and is already listed
    const explained = issues.some(
      (issue) =>
        issue.kind === 'missing_fx' ||
        ((issue.kind === 'missing_mark' || issue.kind === 'missing_cash') && issue.source === source)
    )
    if (!explained && !valuations[0].comparedSources.includes(source)) issues.push({ kind: 'no_broker_total', source })
  }

  const syncRunIds = [...usedRuns.keys()].sort()
  // The same runs always give the same ID, so capturing them again adds nothing
  const id = `observation:${syncRunIds.join('+')}`
  return {
    observation: {
      id,
      capturedAt,
      valuationDate,
      status: issues.length === 0 ? 'complete' : 'partial',
      provisional: sessions.some(({ session }) => session.open),
      syncRunIds,
      sources,
      nav,
      subtotals: valuations[0].subtotals,
      issues,
      valuationVersion: 2,
      ...(fx && {
        fx: {
          base: fx.base,
          date: fx.date,
          ...(fx.provider && { provider: fx.provider }),
          rates: Object.fromEntries(Object.entries(fx.rates).filter(([currency]) => usedCurrencies.has(currency))),
        },
      }),
    },
    positions: positions.map((position) => toObservedPosition(id, position, input.bucketBySecurity)),
    cash: accounts.map((account) => toObservedCash(id, account)),
  }
}

function toObservedPosition(
  observationId: string,
  position: BrokeragePosition,
  bucketBySecurity: Map<string, string>
): DbPortfolioObservationPosition {
  const { id, source, secType, identifier, currency, quantity, multiplier, marketValue, avgCost } = position
  const securityKey = getSecurityKey(position)
  const units = quantity * (multiplier || 1)
  const derivedPrice =
    marketValue != null && units !== 0 && secType !== 'FUT' ? Math.abs(marketValue / units) : undefined
  return withoutUnknown({
    observationId,
    positionId: id,
    source,
    securityKey,
    secType,
    identifier,
    currency,
    quantity,
    multiplier,
    price: position.latestPrice ?? derivedPrice,
    marketValue,
    navValue: valuePosition(position) ?? undefined,
    // Crypto.com reports no cost; 0 means it has not been worked out
    avgCost: secType === 'CRYPTO' && avgCost === 0 ? undefined : avgCost,
    bucketId: bucketBySecurity.get(securityKey),
  })
}

function toObservedCash(observationId: string, account: BrokerageAccount): DbPortfolioObservationCash {
  const { settledCash, availableCash, withdrawableCash, cashInTransit, lockedCash, initialMargin, maintenanceMargin } =
    account
  const details = {
    settledCash,
    availableCash,
    withdrawableCash,
    cashInTransit,
    lockedCash,
    initialMargin,
    maintenanceMargin,
  }
  return withoutUnknown({
    observationId,
    accountId: account.id,
    source: account.source,
    currency: account.currency,
    segType: account.segType,
    balance: account.cashBalance,
    netLiquidation: account.netLiquidation,
    ...details,
    unknown: (Object.keys(details) as (keyof typeof details)[]).filter((name) => details[name] == null),
  })
}

/** Unknown amounts are left out, so that no reader can mistake one for zero. */
function withoutUnknown<T extends object>(row: T): T {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value != null)) as T
}

/**
 * Record the portfolio as it is stored now. Call after a sync has been saved.
 *
 * Rates are loaded first, because a database transaction must not wait for the
 * network. The caller holds the sync lock, so no other sync replaces the stored
 * data meanwhile. Everything else is read and written in one transaction.
 */
export async function captureObservation(
  db: LokfiDatabase,
  knownSources: readonly string[],
  startRevision: string | null
): Promise<void> {
  const rates = await loadRates('USD')
  await db.transaction(
    'rw',
    [
      db.brokeragePositions,
      db.brokerageAccounts,
      db.brokerageCredentials,
      db.brokerageSyncRuns,
      db.portfolioBucketAssignments,
      db.portfolioObservations,
      db.portfolioObservationPositions,
      db.portfolioObservationCash,
      db.settings,
    ],
    async () => {
      if ((await getBackupRestoreRevision(db)) !== startRevision) return
      const [positions, accounts, runs, assignments, credentials] = await Promise.all([
        db.brokeragePositions.toArray(),
        db.brokerageAccounts.toArray(),
        db.brokerageSyncRuns.toArray(),
        db.portfolioBucketAssignments.toArray(),
        db.brokerageCredentials.toCollection().primaryKeys() as Promise<string[]>,
      ])
      const sources = new Set([...positions, ...accounts].map(({ source }) => source))
      for (const source of credentials) if (knownSources.includes(source)) sources.add(source)

      const records = buildObservation({
        sources: [...sources],
        runs,
        positions,
        accounts,
        bucketBySecurity: buildAssignmentLookup(assignments),
        fx: rates?.record ?? null,
      })
      if (!records || (await db.portfolioObservations.get(records.observation.id))) return
      await db.portfolioObservations.add(records.observation)
      await db.portfolioObservationPositions.bulkAdd(records.positions)
      await db.portfolioObservationCash.bulkAdd(records.cash)
    }
  )
}

const SOURCE_NAMES: Record<string, string> = { tiger: 'Tiger', cdc: 'Crypto.com' }

/** Plain-language reason why an observation is not complete */
export function describeObservationIssue(issue: ObservationIssue): string {
  const source = 'source' in issue ? (SOURCE_NAMES[issue.source] ?? issue.source) : ''
  switch (issue.kind) {
    case 'not_synced':
      return `${source} has not been synced`
    case 'sync_failed':
      return `The last ${source} sync did not finish`
    case 'older_prices':
      return `${source} prices are from an earlier trading day`
    case 'old_rates':
      return `Exchange rates are from ${issue.date}`
    case 'no_broker_total':
      return `${source} reported no total to check against`
    default:
      return describeValuationIssue(issue)
  }
}
