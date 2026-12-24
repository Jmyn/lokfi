import type { LokfiDatabase } from '../../db/db'
import type {
  DbPortfolioEventOverride,
  DbPortfolioObservation,
  DbPortfolioObservationCash,
  DbPortfolioObservationPosition,
} from '../../db/portfolioHistory'
import type { DbStrategy, DbStrategyEntry, DbStrategyOutsideBalance } from '../../db/strategyRecords'
import { normalizeEvents } from '../events/normalizeEvents'
import { type EffectiveEvent, applyOverrides } from '../events/portfolioEvents'
import { type BalanceCheck, checkBalances } from '../events/reconcileEvents'
import { type PortfolioExportData, portfolioExportTables, readPortfolioExportData } from '../exportPortfolio'

export interface JsonExportData extends PortfolioExportData {
  /** Worked out from the records of this same read, with the user's corrections */
  events: EffectiveEvent[]
  observations: DbPortfolioObservation[]
  /** The recorded snapshot that holds exactly the stored holdings and cash, if there is one */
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
      const events = currentEvents(data, overrides)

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
export function currentEvents(data: PortfolioExportData, overrides: DbPortfolioEventOverride[]): EffectiveEvent[] {
  const { brokerageTransactions: transactions, fundDetails } = data
  const { events, links } = normalizeEvents({ transactions, fundDetails, overrides })
  return applyOverrides(events, links, overrides, transactions, fundDetails).events
}

function holdsSame(
  { positions, accounts }: PortfolioExportData,
  recorded: DbPortfolioObservationPosition[],
  cash: DbPortfolioObservationCash[]
): boolean {
  const same = (a: string[], b: string[]) => a.length === b.length && a.sort().join('\n') === b.sort().join('\n')
  const line = (...parts: Array<string | number | undefined | null>) =>
    JSON.stringify(parts.map((part) => part ?? null))
  return (
    same(
      positions.map((p) => line(p.id, p.quantity, p.marketValue)),
      recorded.map((p) => line(p.positionId, p.quantity, p.marketValue))
    ) &&
    same(
      accounts.map((a) => line(a.id, a.cashBalance)),
      cash.map((c) => line(c.accountId, c.balance))
    )
  )
}
