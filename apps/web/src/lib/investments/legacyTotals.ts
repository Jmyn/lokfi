/**
 * Daily totals saved before observations existed. Each holds one amount in the
 * currency that was preferred at the time, so holdings, cash and other
 * currencies cannot be recovered from it.
 */
import type { DbPortfolioSnapshot, LokfiDatabase } from '../db/db'
import type { DbPortfolioObservation } from '../db/portfolioHistory'

/** Rows without `valuationVersion` could count cash twice and use cost for a missing price. */
interface StoredDailyTotal extends DbPortfolioSnapshot {
  valuationVersion?: 2
  coverage?: 'complete' | 'incomplete'
}

function toLegacyObservation(total: StoredDailyTotal): DbPortfolioObservation {
  return {
    id: `legacy:${total.date}`,
    valuationDate: total.date,
    status: 'legacy',
    syncRunIds: [],
    nav: { [total.currency]: total.totalValue },
    ...(total.valuationVersion ? { valuationVersion: total.valuationVersion } : {}),
    ...(total.coverage === 'incomplete' ? { legacyIncomplete: true } : {}),
  }
}

/**
 * Add a legacy observation for each daily total that has none. The totals stay
 * where they are, and running this again changes nothing.
 */
export async function convertDailyTotals(db: LokfiDatabase): Promise<void> {
  await db.transaction('rw', db.portfolioSnapshots, db.portfolioObservations, async () => {
    const legacy = (await db.portfolioSnapshots.toArray()).map(toLegacyObservation)
    const existing = await db.portfolioObservations.bulkGet(legacy.map(({ id }) => id))
    await db.portfolioObservations.bulkAdd(legacy.filter((_, i) => !existing[i]))
  })
}
