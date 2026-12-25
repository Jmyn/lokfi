/**
 * Builds the JSON export for an AI agent that analyses the portfolio. The
 * format is described in docs/portfolio-json-export.md.
 *
 * Every field is written explicitly: raw records, IDs, notes and broker
 * descriptions never reach the file. Whatever the text export shows comes from
 * the same functions, so the two cannot disagree.
 */
import type { BrokerageAccount, BrokeragePosition } from '@lokfi/brokerage-core'
import type { EventReviewKind } from '../../db/portfolioHistory'
import type { AssetRef, StrategyPlace } from '../../db/strategyRecords'
import { tryConvertAmount } from '../../fx/convert'
import { segmentOf } from '../events/normalizeEvents'
import type { EffectiveEvent } from '../events/portfolioEvents'
import type { BridgeRow, ObservedDifference } from '../events/reconcileEvents'
import { readBasisQuality, textExportFilename } from '../exportPortfolio'
import {
  type AssignmentNeed,
  type TransactionRow,
  buildDistributionSummary,
  buildOpenOptions,
  buildTransactionRows,
  createDatedUsdRateLookup,
  createUsdRateLookup,
  getExportWindows,
  roundRate,
  tradeDate,
} from '../exportPortfolioActivity'
import { describeObservationIssue } from '../observations'
import { buildAssignmentLookup, buildBucketLookup, getSecurityKey } from '../portfolioBuckets'
import { dailyCloses, historyGaps } from '../portfolioPerformance'
import { type ValuationIssue, countedCashRows, valuePortfolio, valuePosition } from '../portfolioValuation'
import { type CashAllocation, allocatePortfolio, snapshotNow } from '../strategies/allocation'
import { assetKey, cashAsset, compareEntries, holdingAsset } from '../strategies/ledger'
import { eventFinder, findOpenEvents, strategyFlows, strategyIncome } from '../strategies/strategyEvents'
import { type CodeOf, contentHash, withCodes } from './codes'
import { CURRENT_GUIDE, HISTORY_GUIDE } from './guide'
import type { JsonExportData } from './readExportData'
import { type SafeSymbol, createSafeSymbol, safeSecurityKey } from './symbols'

export const JSON_EXPORT_FORMAT = 'lokfi.portfolio'
/** Raise the second number for new fields, and the first when old readers would misread the file. */
export const JSON_EXPORT_VERSION = '2.1'

const VALUED_IN = ['USD', 'SGD', 'HKD'] as const

/** Unknown amounts become null. Rounding only removes floating point noise. */
function known(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null
  return Number(value.toFixed(8)) + 0
}

const accountOfPosition = ({ source, secType }: BrokeragePosition) =>
  source === 'cdc' ? 'cdc:SPOT' : `${source}:${segmentOf(secType)}`

const accountOfCash = ({ source, segType }: BrokerageAccount) =>
  `${source}:${segType ?? (source === 'cdc' ? 'SPOT' : 'overall')}`

/** The open questions of an event, each kind once: a trade has one review for every cash entry it may belong to. */
const questionKinds = ({ review = [] }: EffectiveEvent) => [...new Set(review.map(({ kind }) => kind))]

// ── History by month ────────────────────────────────────────────────────────

function buildEvent(event: EffectiveEvent, rowOf: Map<string, TransactionRow>, safeSymbol: SafeSymbol, codeOf: CodeOf) {
  const fill = event.records.find((entry) => entry.recordTable === 'brokerageTransactions')
  /** The exchange's trade date, as in the text export. Ledger entries have only a date. */
  const dateOf = (at: string) =>
    fill?.recordTable === 'brokerageTransactions' && at.length > 10
      ? tradeDate(at, fill.record.currency, fill.record.secType)
      : at.slice(0, 10)

  return {
    id: codeOf('evt', event.id),
    date: dateOf(event.occurredAt),
    at: event.occurredAt.length > 10 ? event.occurredAt : null,
    source: event.source,
    account: event.accountId ?? event.source,
    type: event.type as string,
    securityKey: safeSecurityKey(safeSymbol, event.source, event.securityKey),
    symbol: safeSymbol(event.source, event.symbol),
    contract: event.identifier ?? null,
    quantity: known(event.quantity),
    price: known(event.price),
    currency: event.currency,
    netAmount: known(event.netAmount),
    fees: known(event.fees),
    taxes: known(event.taxes),
    amountSource: event.amountSource ?? null,
    ...(event.cashMoves && {
      cashMoves: event.cashMoves.map(({ at, amount }) => ({ date: dateOf(at), amount: known(amount) })),
    }),
    ...(event.groupId && { groupId: codeOf('grp', `${event.source}|${event.groupId}`) }),
    ...(event.fxRate !== undefined && { conversionRate: roundRate(event.fxRate) }),
    ...(event.inKindValue !== undefined && { inKindValue: known(event.inKindValue) }),
    correctedByUser: event.override !== undefined,
    review: questionKinds(event) as string[],
    records: event.records
      .map((entry) => buildRecord(entry, rowOf, safeSymbol, codeOf))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  }
}

/** One broker record, with the values of its line in the text export if it has one */
function buildRecord(
  entry: EffectiveEvent['records'][number],
  rowOf: Map<string, TransactionRow>,
  safeSymbol: SafeSymbol,
  codeOf: CodeOf
) {
  const { record } = entry
  const row = rowOf.get(record.id)
  const id = codeOf('rec', record.id)
  const repeats = 'repeats' in entry && entry.repeats ? { repeats: { ...entry.repeats } } : {}
  if (row) {
    return {
      id,
      kind: row.kind as string,
      date: row.date,
      type: row.type,
      // A fill names its instrument in a field of its own
      symbol: row.kind === 'fill' ? row.symbol || null : safeSymbol(row.source, row.symbol),
      quantity: known(row.quantity),
      price: known(row.price),
      currency: row.currency,
      grossAmount: known(row.gross),
      fees: known(row.fees),
      netAmount: known(row.net),
      note: row.note || null,
      ...repeats,
    }
  }
  // Dividends, taxes and cash entries of a trade that the text export shows as a fill
  const detail = entry.recordTable === 'brokerageFundDetails' ? entry.record : undefined
  const type = detail?.classifiedType === 'TRADE' ? (detail.action ?? (detail.amount < 0 ? 'BUY' : 'SELL')) : undefined
  return {
    id,
    kind: 'ledger',
    date: detail?.businessDate.slice(0, 10) ?? '',
    type: type ?? detail?.classifiedType ?? 'UNKNOWN',
    symbol: detail ? safeSymbol(detail.source, detail.symbol) : null,
    quantity: null,
    price: null,
    currency: record.currency,
    grossAmount: known(detail?.amount),
    fees: null,
    netAmount: known(detail?.amount),
    note: detail?.rawType ?? null,
    ...repeats,
  }
}

const buildAsset = (asset: AssetRef) => ({
  kind: asset.kind as string,
  source: asset.source,
  securityKey: asset.kind === 'holding' ? asset.securityKey : null,
  contract: asset.kind === 'holding' ? (asset.identifier ?? null) : null,
  segment: asset.kind === 'cash' ? (asset.segType ?? 'overall') : null,
  currency: asset.kind === 'cash' ? asset.currency : null,
})

function buildStrategyEntries(data: JsonExportData, codeOf: CodeOf) {
  const active = data.strategyEntries.filter(({ deletedAt }) => !deletedAt).sort(compareEntries)
  const scopeOf = new Map(strategyFlows(active).map(({ entry, scope }) => [entry.id, scope]))
  const findEvent = eventFinder(data.events)
  const place = (at: StrategyPlace | undefined) =>
    at
      ? {
          strategyId: codeOf('str', at.strategyId),
          holds: [...(at.holds ?? [])].sort(),
          heldByBroker: at.heldByBroker ?? false,
        }
      : null
  return active.map((entry) => {
    const event = entry.event && findEvent(entry.event)
    return {
      id: codeOf('sen', entry.id),
      actionId: codeOf('act', entry.groupId),
      date: entry.date,
      at: entry.at ?? null,
      kind: entry.kind,
      scope: scopeOf.get(entry.id) ?? null,
      asset: buildAsset(entry.asset),
      measure: entry.measure,
      currency: entry.currency ?? null,
      quantity: known(entry.quantity),
      from: place(entry.from),
      to: place(entry.to),
      ratio: known(entry.ratio),
      value: entry.value ? { amount: known(entry.value.amount), currency: entry.value.currency } : null,
      eventType: entry.event?.type ?? null,
      eventId: event ? codeOf('evt', event.id) : null,
    }
  })
}

const isMonth = (month: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(month)

function nextMonth(month: string): string {
  const [year, number] = month.split('-').map(Number)
  return number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, '0')}`
}

function buildMonths(data: JsonExportData, exportedAt: Date, codeOf: CodeOf) {
  const { exportDate, transactionsWindowStart } = getExportWindows(exportedAt)
  // Rows of all dates, because older months are exported too
  const rowOf = new Map(buildTransactionRows(data, exportDate, '', '9999').map((row) => [row.recordId, row]))
  const safeSymbol = createSafeSymbol(data)
  const events = data.events
    .map((event) => buildEvent(event, rowOf, safeSymbol, codeOf))
    .sort((a, b) => b.date.localeCompare(a.date) || (a.id < b.id ? -1 : 1))
  const closes = dailyCloses(data.observations).map(({ date, observation }) => ({
    date,
    provisional: observation.provisional ?? false,
    // Saved by an older version under other rules, so not comparable with the rest
    legacy: observation.status === 'legacy',
    total: Object.fromEntries(Object.entries(observation.nav).map(([currency, total]) => [currency, known(total)])),
  }))
  const gaps = historyGaps(data.observations, exportedAt)
  const entries = buildStrategyEntries(data, codeOf)

  const byMonth = <T extends { date: string }>(rows: T[]) => {
    const groups = new Map<string, T[]>()
    for (const row of rows) {
      const month = row.date.slice(0, 7)
      groups.set(month, [...(groups.get(month) ?? []), row])
    }
    return (month: string) => groups.get(month) ?? []
  }
  const [eventsOf, closesOf, gapsOf, entriesOf] = [byMonth(events), byMonth(closes), byMonth(gaps), byMonth(entries)]

  const currentMonth = exportDate.slice(0, 7)
  const used = [...events, ...closes, ...gaps, ...entries, { date: currentMonth }]
    .map(({ date }) => date.slice(0, 7))
    .filter(isMonth)
    .sort()
  const months = []
  // Months without anything are listed too, so that a missing one is always a gap in the reader's data
  for (let month = used[0]; month <= used[used.length - 1]; month = nextMonth(month)) {
    const content = {
      month,
      dailyCloses: closesOf(month),
      gaps: gapsOf(month),
      events: eventsOf(month),
      strategyEntries: entriesOf(month),
    }
    months.unshift({
      content,
      open: month >= currentMonth,
      /** Part of the current file: everything the text export shows is in these months */
      recent:
        month >= transactionsWindowStart.slice(0, 7) ||
        content.events.some(({ records }) => records.some(({ date }) => date >= transactionsWindowStart)),
    })
  }
  return months
}

type BuiltMonth = ReturnType<typeof buildMonths>[number]

/** The first and last month of the list, so that a reader notices a cut one */
const coverageOf = (months: BuiltMonth[]) => ({
  from: months[months.length - 1].content.month,
  to: months[0].content.month,
})

async function finishMonths(months: BuiltMonth[], includeAll: boolean) {
  return Promise.all(
    months.map(async ({ content, open, recent }) => {
      const { month, ...rest } = content
      const included = includeAll || recent
      return {
        month,
        contentHash: await contentHash(content),
        open,
        eventCount: content.events.length,
        included,
        ...(included && rest),
      }
    })
  )
}

// ── What is not certain ─────────────────────────────────────────────────────

const REVIEW_MESSAGES: Record<EventReviewKind, string> = {
  unclassified: 'The type of this broker entry is not known to Lokfi.',
  possible_same_trade:
    'A fill and a cash entry may be one trade. Only the entry counts as cash until the user decides.',
  no_cash_entry: 'No cash entry was found for this trade, so its amount is an estimate.',
  no_fill: 'This cash entry is for a trade without a matching fill, so the units are not known.',
  unpaired_conversion: 'One side of this currency conversion has no clear partner.',
  unclear_option: 'It is not clear which option contract this is about.',
  repeated_entry: 'The broker returned identical entries. They count once until the user or the balance decides.',
}

const SOURCE_NAMES: Record<string, string> = { tiger: 'Tiger', cdc: 'Crypto.com' }
const nameOf = (source: string) => SOURCE_NAMES[source] ?? source

/** The app's own texts follow the user's locale; the file must not. */
function describeIssue(issue: ValuationIssue): string {
  const amount = (value: number) => Math.abs(value).toFixed(2)
  switch (issue.kind) {
    case 'missing_mark':
      return `${nameOf(issue.source)} gave no price for ${[...new Set(issue.symbols)].join(', ')}.`
    case 'missing_cash':
      return `${nameOf(issue.source)} did not report its ${issue.currency ? `${issue.currency} ` : ''}cash balance.`
    case 'missing_fx':
      return `There is no exchange rate for ${issue.currency}.`
    case 'stale':
      return `${nameOf(issue.source)} data was last read on ${issue.since.slice(0, 10)}.`
    case 'cash_mismatch':
      return `${nameOf(issue.source)} reports two ${issue.currency} cash balances that are ${amount(issue.difference)} apart.`
    case 'broker_mismatch':
      return `The total is ${issue.currency} ${amount(issue.difference)} ${issue.difference > 0 ? 'above' : 'below'} the one ${nameOf(issue.source)} reports.`
  }
}

interface Unresolved {
  id: string
  kind: string
  message: string
  leftOutOfTotal: boolean
  /** The event it is about, and the month that event is in */
  eventId: string | null
  month: string | null
  positionIds: string[]
}

// ── The current file ────────────────────────────────────────────────────────

function buildSync(data: JsonExportData) {
  const latest = new Map<
    string,
    { source: string; category: string; status: string; lastAttemptAt: string; lastSuccessAt: string | null }
  >()
  for (const { source, category, status, lastSyncAt } of data.syncLogs) {
    const key = `${source} / ${category}`
    const entry = latest.get(key) ?? { source, category, status, lastAttemptAt: '', lastSuccessAt: null }
    if (lastSyncAt >= entry.lastAttemptAt) Object.assign(entry, { status, lastAttemptAt: lastSyncAt })
    if (status === 'success' && lastSyncAt > (entry.lastSuccessAt ?? '')) entry.lastSuccessAt = lastSyncAt
    latest.set(key, entry)
  }
  return [...latest].sort(([a], [b]) => a.localeCompare(b)).map(([, entry]) => entry)
}

function buildAssignment(need: AssignmentNeed) {
  const none = { grossCashRequired: null, sharesMissing: null }
  switch (need.kind) {
    case 'long':
      return { kind: 'not_applicable', ...none }
    case 'unknown':
      return { kind: 'unknown', ...none }
    case 'put':
      return { kind: 'put', grossCashRequired: known(need.cash), sharesMissing: null }
    case 'covered_call':
      return { kind: 'covered_call', grossCashRequired: 0, sharesMissing: 0 }
    case 'uncovered_call':
      return { kind: 'uncovered_call', grossCashRequired: null, sharesMissing: known(need.sharesMissing) }
  }
}

function buildCurrent(data: JsonExportData, exportedAt: Date, codeOf: CodeOf) {
  const { positions, accounts, snapshot } = data
  const windows = getExportWindows(exportedAt)
  const months = buildMonths(data, exportedAt, codeOf)

  // The rates of the recorded snapshot, so that the total is the same as in the history
  const cached = data.fxRates
    .filter(({ base, date }) => base === 'USD' && /^\d{4}-\d{2}-\d{2}$/.test(date))
    .reduce<JsonExportData['fxRates'][number] | null>((a, b) => (a && a.date > b.date ? a : b), null)
  const fx = snapshot?.fx ?? cached
  const usedCurrencies = new Set<string>([...VALUED_IN, ...[...positions, ...accounts].map(({ currency }) => currency)])
  const valueIn = (currency: (typeof VALUED_IN)[number]) =>
    valuePortfolio({ positions, accounts, currency, fxRates: fx?.rates ?? null, asOf: exportedAt })
  const inUsd = (amount: number | null | undefined, currency: string) =>
    amount == null ? null : tryConvertAmount(amount, currency, 'USD', fx?.rates ?? null)
  const usd = valueIn('USD')

  const bucketById = buildBucketLookup(data.buckets)
  const bucketOf = buildAssignmentLookup(data.assignments)
  const optionOf = new Map(buildOpenOptions(data).map((option) => [option.position, option]))
  const builtPositions = [...positions]
    .sort((a, b) =>
      `${a.currency}|${a.source}|${a.symbol}|${a.identifier ?? ''}`.localeCompare(
        `${b.currency}|${b.source}|${b.symbol}|${b.identifier ?? ''}`
      )
    )
    .map((position) => {
      const securityKey = getSecurityKey(position)
      const bucket = bucketById.get(bucketOf.get(securityKey) ?? '')
      const value = valuePosition(position)
      const valueUsd = inUsd(value, position.currency)
      const option = optionOf.get(position)
      return {
        id: codeOf('pos', position.id),
        source: position.source,
        account: accountOfPosition(position),
        securityKey,
        symbol: position.symbol,
        name: position.name ?? null,
        type: position.secType ?? null,
        contract: position.identifier ?? null,
        multiplier: known(position.multiplier),
        currency: position.currency,
        quantity: known(position.quantity),
        price: known(position.latestPrice),
        marketValue: known(position.marketValue),
        averageCost: known(position.avgCost),
        costBasisQuality: readBasisQuality(data.extensions, position.id) ?? 'not_recorded',
        unrealizedPnl: known(position.unrealizedPnl),
        unrealizedPnlPercent: known(position.unrealizedPnlPercent),
        valueInTotal: known(value),
        valueInTotalUsd: known(valueUsd),
        percentOfTotal: valueUsd !== null && usd.total ? Number(((valueUsd / usd.total) * 100).toFixed(4)) : null,
        bucketId: bucket ? codeOf('bkt', bucket.id) : null,
        bucket: bucket?.name ?? 'Unassigned',
        fetchedAt: position.updatedAt,
        ...(option && {
          option: {
            side: option.side,
            contracts: known(option.contracts),
            right: option.contract ? (option.contract.right === 'P' ? 'put' : 'call') : null,
            strike: known(option.contract?.strike),
            expiry: option.contract?.expiry ?? null,
            multiplier: option.multiplier,
            multiplierSource: option.multiplierAssumed ? 'assumed' : 'broker',
            costBasis: known(option.costBasis),
            mark: known(option.mark),
            ifAssigned: buildAssignment(option.assignment),
          },
        }),
      }
    })

  const counted = new Set(
    accounts.flatMap(({ source, currency }) =>
      countedCashRows(
        accounts.filter((row) => row.source === source && row.currency === currency),
        (row) => row.cashBalance
      )
    )
  )
  const cash = [...accounts]
    .sort((a, b) =>
      `${a.currency}|${a.source}|${a.segType ?? ''}`.localeCompare(`${b.currency}|${b.source}|${b.segType ?? ''}`)
    )
    .map((row) => ({
      id: codeOf('csh', row.id),
      source: row.source,
      account: accountOfCash(row),
      segment: row.segType ?? 'overall',
      currency: row.currency,
      balance: known(row.cashBalance),
      countedInTotal: counted.has(row) && known(row.cashBalance) !== null,
      settled: known(row.settledCash),
      available: known(row.availableCash),
      withdrawable: known(row.withdrawableCash),
      inTransit: known(row.cashInTransit),
      locked: known(row.lockedCash),
      initialMargin: known(row.initialMargin),
      maintenanceMargin: known(row.maintenanceMargin),
      brokerTotal: known(row.netLiquidation),
      fetchedAt: row.updatedAt,
    }))

  const allocation = allocatePortfolio(snapshotNow(positions, accounts), data.strategyEntries)
  const safeSymbol = createSafeSymbol(data)
  const summary = buildDistributionSummary(data, windows, createUsdRateLookup(data.fxRates))
  const eventOfRecord = new Map(
    data.events.flatMap((event) => event.records.map(({ record }) => [record.id, codeOf('evt', event.id)] as const))
  )
  const usdRate = createDatedUsdRateLookup(data.fxRates)
  const sync = buildSync(data)

  const recent = months.filter((month) => month.recent)
  const recordRates = new Map<
    string,
    { currency: string; date: string; rate: number | null; rateDate: string | null }
  >()
  for (const { records } of recent.flatMap(({ content }) => content.events)) {
    for (const { currency, date } of records) {
      if (currency === 'USD') continue
      const found = usdRate(currency, date)
      recordRates.set(`${date}|${currency}`, {
        currency,
        date,
        rate: found ? roundRate(found.rate) : null,
        rateDate: found?.date ?? null,
      })
    }
  }

  return {
    months,
    sections: {
      snapshot: snapshot && {
        id: codeOf('snp', snapshot.id),
        capturedAt: snapshot.capturedAt ?? null,
        valuationDate: snapshot.valuationDate,
        status: snapshot.status,
        provisional: snapshot.provisional ?? false,
      },
      totals: {
        complete: usd.complete,
        valued: VALUED_IN.map((currency) => {
          const valuation = valueIn(currency)
          // Without a rate the sum leaves money out, which is unknown rather than less
          const usable = !valuation.issues.some(({ kind }) => kind === 'missing_fx')
          const total = usable ? valuation.total : null
          const totalCash = usable ? valuation.cash : null
          return {
            currency,
            total: known(total),
            holdings: total === null || totalCash === null ? null : known(total - totalCash),
            cash: known(totalCash),
          }
        }),
        original: usd.subtotals.map((row) => ({
          currency: row.currency,
          holdings: known(row.positions),
          cash: known(row.cash),
        })),
      },
      reconciliation: buildReconciliation(),
      unresolved: buildUnresolved(),
      positions: builtPositions,
      cash,
      buckets: [...data.buckets]
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((bucket) => {
          const id = codeOf('bkt', bucket.id)
          const values = builtPositions.filter(({ bucketId }) => bucketId === id).map((p) => p.valueInTotalUsd)
          return { id, name: bucket.name, targetPercent: known(bucket.targetPct), valueUsd: sumKnown(values) }
        }),
      strategies: [...data.strategies]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : 1))
        .map(({ id, name, closedOn }) => ({ id: codeOf('str', id), name, closedOn: closedOn ?? null })),
      allocations: buildAllocations(),
      distributions: {
        from: windows.distributionsWindowStart,
        to: windows.exportDate,
        payments: summary.payments.map((payment) => ({
          payDate: payment.payDate,
          symbol: safeSymbol(payment.source, payment.symbol),
          currency: payment.currency,
          grossAmount: known(payment.gross),
          withholdingTax: known(payment.tax),
          netAmount: known(payment.gross - payment.tax),
          entries: payment.entries
            .map(({ recordId, date, amount, kind }) => ({
              eventId: eventOfRecord.get(recordId) ?? null,
              date,
              kind,
              amount: known(amount),
            }))
            .sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind)),
        })),
        monthlyNetBySymbol: summary.bySymbol.map((row) => ({
          month: row.month,
          symbol: summary.payments.some((p) => p.symbol === row.symbol && safeSymbol(p.source, p.symbol))
            ? row.symbol
            : null,
          currency: row.currency,
          netAmount: known(row.net),
        })),
        monthlyNetUsd: summary.byMonth.map((row) => ({
          month: row.month,
          netAmountUsd: known(row.usd),
          currenciesLeftOut: row.unconverted,
        })),
      },
      fx: {
        snapshot: fx && {
          base: fx.base,
          date: fx.date,
          provider: fx.provider ?? null,
          rates: Object.fromEntries(Object.entries(fx.rates).filter(([currency]) => usedCurrencies.has(currency))),
        },
        toUsd: [...recordRates].sort(([a], [b]) => b.localeCompare(a)).map(([, rate]) => rate),
      },
      sync,
      textExport: {
        filename: textExportFilename(exportedAt),
        exportedAt: exportedAt.toISOString(),
        transactionsFrom: windows.transactionsWindowStart,
        distributionsFrom: windows.distributionsWindowStart,
      },
    },
  }

  /** What the events explain between two snapshots, and what could not be checked */
  function buildReconciliation() {
    if (!data.balanceCheck)
      return { status: 'not_available', opening: null, closing: null, isCurrent: false, rows: [], differences: [] }
    const { opening, closing, rows, differences } = data.balanceCheck
    const point = ({ id, capturedAt, valuationDate, sources = [] }: typeof opening) => ({
      snapshotId: codeOf('snp', id),
      capturedAt: capturedAt ?? null,
      valuationDate,
      // Brokers are read one after the other
      readAt: Object.fromEntries(sources.map(({ source, pricedAt }) => [source, pricedAt ?? null])),
    })
    return {
      status: 'compared',
      opening: point(opening),
      closing: point(closing),
      isCurrent: closing.id === snapshot?.id,
      rows: rows.map((row) => {
        const { securityKey, contract } = instrumentOf(row)
        return {
          kind: row.kind,
          source: row.source,
          segment: row.kind === 'cash' ? (row.segType ?? 'overall') : null,
          currency: row.kind === 'cash' ? row.label : null,
          securityKey,
          contract,
          opening: known(row.opening),
          closing: known(row.closing),
          knownChange: known(row.change),
          residual: row.status === 'unknown' ? null : known(row.difference),
          status: row.status as string,
          eventIds: [...new Set(row.eventIds)].map((id) => codeOf('evt', id)).sort(),
          timing: row.timing ? { status: row.timing.status as string, ...explainedBy(row.timing) } : null,
        }
      }),
      differences: differences.map((difference) => ({
        id: codeOf('dif', differenceKey(difference)),
        kind: difference.kind,
        source: difference.source,
        segment: difference.kind === 'cash' ? (difference.segType ?? 'overall') : null,
        currency: difference.kind === 'cash' ? difference.label : null,
        ...instrumentOf(difference),
        amount: known(difference.amount),
        status: difference.status as string,
        lastMatched: difference.lastMatched ? point(difference.lastMatched) : null,
        firstSeen: point(difference.firstSeen),
        matchedAgain: difference.matchedAgain ? point(difference.matchedAgain) : null,
        ...explainedBy(difference),
      })),
    }
  }

  /** The entries behind a timing difference, with the dates the broker gives them */
  function explainedBy({ eventIds, isExact }: { eventIds: string[]; isExact: boolean }) {
    return {
      isExact,
      events: data.events
        .filter(({ id }) => eventIds.includes(id))
        .map((event) => ({
          eventId: codeOf('evt', event.id),
          bookedOn: [
            ...new Set((event.cashMoves ?? [{ at: event.occurredAt }]).map(({ at }) => at.slice(0, 10))),
          ].sort(),
          amount: known(event.netAmount),
        }))
        .sort((a, b) => (a.eventId < b.eventId ? -1 : 1)),
    }
  }

  function instrumentOf({ kind, source, label }: Pick<BridgeRow, 'kind' | 'source' | 'label'>) {
    if (kind === 'cash') return { securityKey: null, contract: null }
    // A contract has no colon and comes from the holdings or fills
    if (!label.includes(':')) return { securityKey: null, contract: label }
    return { securityKey: safeSecurityKey(safeSymbol, source, label), contract: null }
  }

  /**
   * Whether cash can be spent is never certain, because open orders are not synced.
   * What is known still limits it.
   */
  function buildSpendable(row: CashAllocation) {
    const rows = accounts.filter((a) => assetKey(cashAsset(a.source, a.currency, a.segType)) === assetKey(row.asset))
    const limits = {
      headroom: row.available,
      settled: total(rows.map((a) => a.settledCash)),
      broker_available: total(rows.map((a) => a.availableCash)),
      withdrawable: total(rows.map((a) => a.withdrawableCash)),
    }
    const found = Object.values(limits).filter((limit) => limit !== undefined)
    const locked = total(rows.map((a) => a.lockedCash))
    return {
      status: 'unknown',
      atMost: found.length > 0 ? known(Math.max(0, Math.min(...found))) : null,
      notKnown: [
        ...Object.entries({ ...limits, locked }).flatMap(([name, limit]) => (limit === undefined ? [name] : [])),
        'open_orders',
      ],
    }
  }

  function buildAllocations() {
    const positionIds = (asset: AssetRef) =>
      positions
        .filter((p) => assetKey(holdingAsset(p.source, getSecurityKey(p), p.identifier)) === assetKey(asset))
        .map(({ id }) => codeOf('pos', id))
    const cashIds = (asset: AssetRef) =>
      accounts
        .filter((row) => assetKey(cashAsset(row.source, row.currency, row.segType)) === assetKey(asset))
        .map(({ id }) => codeOf('csh', id))

    // A new balance of an outside account is a new row, so only the newest one counts
    const outside = new Map<string, JsonExportData['outsideBalances'][number]>()
    for (const balance of data.outsideBalances
      .filter(({ deletedAt }) => !deletedAt)
      .sort((a, b) => a.asOf.localeCompare(b.asOf) || a.createdAt.localeCompare(b.createdAt))) {
      outside.set(balance.accountId, balance)
    }

    return {
      values: allocation.values.map(({ strategyId, subtotals, complete }) => ({
        strategyId: strategyId && codeOf('str', strategyId),
        complete,
        valueUsd: sumAll(subtotals.map((row) => inUsd(row.positions + row.cash, row.currency))),
        original: subtotals.map((row) => ({
          currency: row.currency,
          holdings: known(row.positions),
          cash: known(row.cash),
        })),
      })),
      holdings: allocation.holdings
        .filter(({ parts, state }) => parts.length > 0 || state !== 'ok')
        .map((holding) => ({
          positionIds: positionIds(holding.asset),
          asset: buildAsset(holding.asset),
          currency: holding.currency,
          quantity: known(holding.quantity),
          parts: holding.parts.map((part) => ({
            strategyId: codeOf('str', part.strategyId),
            units: known(part.units),
            fixedAmount: known(part.amount),
            value: known(part.value),
          })),
          unassignedUnits: known(holding.unassignedUnits),
          unassignedValue: known(holding.unassignedValue),
          state: holding.state,
        })),
      cash: allocation.cash.map((row) => ({
        cashIds: cashIds(row.asset),
        asset: buildAsset(row.asset),
        currency: row.currency,
        balance: known(row.balance),
        parts: row.parts.map(({ strategyId, amount, place }) => ({
          strategyId: codeOf('str', strategyId),
          amount: known(amount),
          holds: [...(place.holds ?? [])].sort(),
          heldByBroker: place.heldByBroker ?? false,
        })),
        assigned: known(row.assigned),
        earmarked: known(row.earmarked),
        protected: known(row.protected),
        pending: known(row.pending),
        encumbered: known(row.encumbered),
        otherBrokerHeld: known(row.otherBrokerHeld),
        unassigned: known(row.unassigned),
        allocationHeadroom: known(row.available),
        spendable: buildSpendable(row),
        state: row.state,
      })),
      income: strategyIncome(data.strategyEntries).map((row) => ({
        strategyId: codeOf('str', row.strategyId),
        currency: row.currency,
        received: known(row.received),
        paidOut: known(row.paidOut),
        retained: known(row.retained),
      })),
      outside: [...outside.values()].map((balance) => ({
        id: codeOf('out', balance.accountId),
        strategyId: codeOf('str', balance.strategyId),
        currency: balance.currency,
        amount: known(balance.amount),
        asOf: balance.asOf,
        countedInTotal: false,
      })),
    }
  }

  function buildUnresolved(): Unresolved[] {
    const list: Unresolved[] = []
    const add = (kind: string, about: string, message: string, extra: Partial<Unresolved> = {}) =>
      list.push({
        id: codeOf('iss', `${kind}|${about}`),
        kind,
        message,
        leftOutOfTotal: false,
        eventId: null,
        month: null,
        positionIds: [],
        ...extra,
      })

    for (const issue of usd.issues) {
      const about = [issue.kind, 'source' in issue ? issue.source : '', 'currency' in issue ? issue.currency : ''].join(
        '|'
      )
      add(issue.kind, about, describeIssue(issue), {
        leftOutOfTotal: issue.kind.startsWith('missing_'),
        positionIds:
          issue.kind === 'missing_mark'
            ? positions
                .filter((p) => p.source === issue.source && valuePosition(p) === null)
                .map(({ id }) => codeOf('pos', id))
            : [],
      })
    }
    // The rest of the snapshot's issues is about the valuation, listed above, or a failed sync, listed below
    for (const issue of snapshot?.issues ?? []) {
      if (['older_prices', 'old_rates', 'no_broker_total', 'not_synced'].includes(issue.kind)) {
        add(issue.kind, 'source' in issue ? issue.source : '', `${describeObservationIssue(issue)}.`)
      }
    }
    for (const { source, category, status, lastSuccessAt } of sync) {
      if (status === 'success') continue
      const age = lastSuccessAt ? `Its data is from ${lastSuccessAt.slice(0, 10)}.` : 'It has never succeeded.'
      add('sync_failed', `${source}|${category}`, `The last ${nameOf(source)} sync of ${category} failed. ${age}`)
    }
    const { rows = [], differences = [], opening, closing } = data.balanceCheck ?? {}
    if (!closing) {
      add('no_balance_check', '', 'Events were not checked against balances. That needs two complete snapshots.')
    } else if (closing.id !== snapshot?.id) {
      add(
        'balance_check_older',
        '',
        `Events were checked against balances up to ${closing.valuationDate}, not up to the holdings and cash in this file.`
      )
    }
    for (const row of rows) {
      const { securityKey, contract } = instrumentOf(row)
      const units = contract ?? securityKey ?? 'a holding whose symbol is not certain'
      const segment = row.segType ? ` ${row.segType}` : ''
      const what = row.kind === 'cash' ? `${row.label} cash` : `units of ${units}`
      const about = [row.source, row.segType, row.kind, row.label].join('|')
      const difference = known(row.difference) ?? 0
      if (row.status === 'difference') {
        // The balance already showed that these entries only came on another day.
        if (row.timing?.status === 'timing') continue
        add(
          'balance_difference',
          about,
          `${nameOf(row.source)}${segment} reports ${Math.abs(difference)} ${difference > 0 ? 'more' : 'less'} ${what} than the balance of ${opening?.valuationDate} plus all events since. ${row.timing ? 'Entries booked on another day may explain it, which is not confirmed.' : 'An event may be missing or wrong.'}`
        )
      } else if (row.status === 'unknown') {
        add(
          'balance_unknown',
          about,
          `${nameOf(row.source)}${segment} ${what} could not be checked, because a balance or the amount of an event is not known.`
        )
      } else if (row.status === 'not_covered') {
        add(
          'balance_not_covered',
          about,
          `${nameOf(row.source)}${segment} ${what} changed by ${known((row.closing ?? 0) - (row.opening ?? 0))}, and Lokfi does not receive the entries that would explain it.`
        )
      }
    }
    // The rows above only compare two snapshots. A difference before or between them still matters for the history.
    for (const difference of differences) {
      const { firstSeen, matchedAgain, status, kind, source, label, segType } = difference
      if (status === 'timing') continue
      if (!matchedAgain && opening && firstSeen.valuationDate > opening.valuationDate) continue
      const { securityKey, contract } = instrumentOf(difference)
      const what =
        kind === 'cash'
          ? `${label} cash`
          : `units of ${contract ?? securityKey ?? 'a holding whose symbol is not certain'}`
      const amount = known(difference.amount) ?? 0
      add(
        'older_balance_difference',
        differenceKey(difference),
        `${matchedAgain ? `From ${firstSeen.valuationDate} until before ${matchedAgain.valuationDate}` : `Since ${firstSeen.valuationDate}`}, ${nameOf(source)}${segType ? ` ${segType}` : ''} ${matchedAgain ? 'had' : 'has'} ${Math.abs(amount)} ${amount > 0 ? 'more' : 'less'} ${what} than the events explain. ${status === 'possible_timing' ? 'Entries booked on another day may explain it, which is not confirmed.' : 'An event may be missing or wrong.'}`
      )
    }
    for (const { position } of [...optionOf.values()].filter(({ multiplierAssumed }) => multiplierAssumed)) {
      const contract = position.identifier ?? position.symbol
      add('multiplier_assumed', position.id, `Amounts of ${contract} assume 100 units per contract.`, {
        positionIds: [codeOf('pos', position.id)],
      })
    }

    // Questions about single events. Older ones are on the events in the history file.
    const monthOf = new Map(
      months.flatMap(({ content }) => content.events.map(({ id }) => [id, content.month] as const))
    )
    const recentMonths = new Set(recent.map(({ content }) => content.month))
    let older = 0
    const addEvent = (kind: string, event: EffectiveEvent, message: string) => {
      const eventId = codeOf('evt', event.id)
      const month = monthOf.get(eventId) ?? null
      if (month && recentMonths.has(month)) add(kind, event.id, message, { eventId, month })
      else older++
    }
    for (const event of data.events) {
      for (const kind of questionKinds(event)) addEvent(kind, event, REVIEW_MESSAGES[kind])
    }
    for (const { event } of findOpenEvents(data.events, data.strategyEntries, allocation)) {
      addEvent('strategy_not_assigned', event, 'The user has not said which strategy this event was for.')
    }
    if (older > 0) {
      add('older_questions', '', `${older} more open questions are about events in months that are not in this file.`)
    }
    return list
  }
}

const differenceKey = ({ source, segType, kind, label, firstSeen }: ObservedDifference) =>
  [source, segType, kind, label, firstSeen.id].join('|')

/** Unknown as soon as one part is unknown, or without any part */
const total = (values: Array<number | null | undefined>) =>
  values.length === 0 || values.some((value) => value == null)
    ? undefined
    : values.reduce<number>((sum, value) => sum + (value ?? 0), 0)

/** Unknown as soon as one part is unknown */
const sumAll = (values: Array<number | null>) =>
  values.includes(null) ? null : known(values.reduce<number>((sum, value) => sum + (value ?? 0), 0))

/** Leaves out what is unknown, which `unresolved` lists */
const sumKnown = (values: Array<number | null>) => known(values.reduce<number>((sum, value) => sum + (value ?? 0), 0))

const header = (kind: 'current' | 'history', guide: string[], exportedAt: Date, codeOf: CodeOf) => ({
  format: JSON_EXPORT_FORMAT,
  schemaVersion: JSON_EXPORT_VERSION,
  kind,
  guide,
  export: {
    exportedAt: exportedAt.toISOString(),
    date: getExportWindows(exportedAt).exportDate,
    /** The same for all exports whose codes can be compared */
    idSpace: codeOf('ids', 'portfolio'),
  },
})

/** Recent months in full and a list of the older ones. Covers everything in the text export of the same moment. */
export async function buildCurrentExport(data: JsonExportData, exportedAt: Date, key: string) {
  const { head, months, sections } = await withCodes(key, (codeOf) => ({
    head: header('current', CURRENT_GUIDE, exportedAt, codeOf),
    ...buildCurrent(data, exportedAt, codeOf),
  }))
  return { ...head, coverage: coverageOf(months), ...sections, months: await finishMonths(months, false) }
}

/** All months in full */
export async function buildHistoryExport(data: JsonExportData, exportedAt: Date, key: string) {
  const { head, months } = await withCodes(key, (codeOf) => ({
    head: header('history', HISTORY_GUIDE, exportedAt, codeOf),
    months: buildMonths(data, exportedAt, codeOf),
  }))
  return { ...head, coverage: coverageOf(months), months: await finishMonths(months, true) }
}

export type CurrentExport = Awaited<ReturnType<typeof buildCurrentExport>>
export type HistoryExport = Awaited<ReturnType<typeof buildHistoryExport>>
