import type { BrokerageCashDetails } from '@lokfi/brokerage-core'
import type { LokfiDatabase } from '../../db/db'
import type {
  DbPortfolioEventOverride,
  DbPortfolioObservation,
  DbPortfolioObservationCash,
  DbPortfolioObservationPosition,
} from '../../db/portfolioHistory'
import type { DbStrategy, DbStrategyEntry, DbStrategyOutsideBalance } from '../../db/strategyRecords'
import { type LedgerBalance, normalizeEvents } from '../events/normalizeEvents'
import { type EffectiveEvent, applyOverrides, readLedgerBalances } from '../events/portfolioEvents'
import { type BalanceCheck, checkBalances } from '../events/reconcileEvents'
import { type PortfolioExportData, portfolioExportTables, readPortfolioExportData } from '../exportPortfolio'
import { valuePosition } from '../portfolioValuation'

export interface JsonExportData extends PortfolioExportData {
  /** Worked out from the records of this same read, with the user's corrections */
  events: EffectiveEvent[]
  observations: DbPortfolioObservation[]
  /** The latest snapshot, if holdings, prices, cash and cash limits are still as it recorded them */
  snapshot: DbPortfolioObservation | null
  balanceCheck: BalanceCheck | null
  strategies: DbStrategy[]
  strategyEntries: DbStrategyEntry[]
  outsideBalances: DbStrategyOutsideBalance[]
}

/** Read everything in one transaction, so that a sync cannot change half of it. */
export async function readJsonExportData(db: LokfiDatabase): Promise<JsonExportData> {
  return db.transaction(
    'r',
    [
      ...portfolioExportTables(db),
      db.portfolioEventOverrides,
      db.portfolioObservations,
      db.portfolioObservationPositions,
      db.portfolioObservationCash,
      db.strategies,
      db.strategyEntries,
      db.strategyOutsideBalances,
    ],
    async () => {
      const data = await readPortfolioExportData(db)
      const [overrides, observations, strategies, strategyEntries, outsideBalances] = await Promise.all([
        db.portfolioEventOverrides.toArray(),
        db.portfolioObservations.toArray(),
        db.strategies.toArray(),
        db.strategyEntries.toArray(),
        db.strategyOutsideBalances.toArray(),
      ])
      const events = currentEvents(data, overrides, await readLedgerBalances(db))

      const latest = observations
        .filter(({ status }) => status !== 'legacy')
        .reduce<DbPortfolioObservation | null>(
          (a, b) => (a && (a.capturedAt ?? '') >= (b.capturedAt ?? '') ? a : b),
          null
        )
      const isCurrent =
        latest !== null &&
        holdsSame(
          data,
          await db.portfolioObservationPositions.where('observationId').equals(latest.id).toArray(),
          await db.portfolioObservationCash.where('observationId').equals(latest.id).toArray()
        )
      return {
        ...data,
        events,
        observations,
        snapshot: isCurrent ? latest : null,
        balanceCheck: await checkBalances(db, events),
        strategies,
        strategyEntries,
        outsideBalances,
      }
    }
  )
}

/** The stored events can be behind the broker records after an interrupted sync, so they are not used here. */
export function currentEvents(
  data: PortfolioExportData,
  overrides: DbPortfolioEventOverride[],
  balances: LedgerBalance[]
): EffectiveEvent[] {
  const { brokerageTransactions: transactions, fundDetails } = data
  const { events, links } = normalizeEvents({ transactions, fundDetails, overrides, balances })
  return applyOverrides(events, links, overrides, transactions, fundDetails).events
}

/** A changed limit, such as less settled cash, counts as a change even if the balance is the same. */
function holdsSame(
  { positions, accounts }: PortfolioExportData,
  recorded: DbPortfolioObservationPosition[],
  cash: DbPortfolioObservationCash[]
): boolean {
  const same = (a: string[], b: string[]) => a.length === b.length && a.sort().join('\n') === b.sort().join('\n')
  const line = (...parts: Array<string | number | undefined | null>) =>
    JSON.stringify(parts.map((part) => part ?? null))
  const limits = (row: BrokerageCashDetails & { netLiquidation?: number }) => [
    row.settledCash,
    row.availableCash,
    row.withdrawableCash,
    row.cashInTransit,
    row.lockedCash,
    row.initialMargin,
    row.maintenanceMargin,
    row.netLiquidation,
  ]
  const priced = new Set(positions.filter((p) => p.latestPrice != null).map(({ id }) => id))
  return (
    same(
      positions.map((p) =>
        line(p.id, p.currency, p.quantity, p.multiplier, p.marketValue, valuePosition(p), p.latestPrice)
      ),
      recorded.map((p) =>
        line(
          p.positionId,
          p.currency,
          p.quantity,
          p.multiplier,
          p.marketValue,
          p.navValue,
          // The snapshot works out a price that the broker left out
          priced.has(p.positionId) ? p.price : null
        )
      )
    ) &&
    same(
      accounts.map((a) => line(a.id, a.cashBalance, ...limits(a))),
      cash.map((c) => line(c.accountId, c.balance, ...limits(c)))
    )
  )
}
