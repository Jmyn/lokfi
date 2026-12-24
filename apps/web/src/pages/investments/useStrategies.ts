import { useLiveQuery } from 'dexie-react-hooks'
import { useMemo } from 'react'
import { db } from '../../lib/db/db'
import type { EffectiveEvent } from '../../lib/investments/events/portfolioEvents'
import { type PortfolioAllocation, allocatePortfolio, snapshotNow } from '../../lib/investments/strategies/allocation'
import { type StrategyData, loadStrategyData } from '../../lib/investments/strategies/strategies'
import { type OpenEvent, findOpenEvents } from '../../lib/investments/strategies/strategyEvents'

export interface StrategyOverview extends StrategyData {
  allocation: PortfolioAllocation
  /** Events that concern a strategy and wait for the user */
  open: OpenEvent[]
  events: EffectiveEvent[]
}

/** The current portfolio split over the strategies. Undefined while it is loading. */
export function useStrategies(events: EffectiveEvent[] | undefined): StrategyOverview | undefined {
  const stored = useLiveQuery(
    () =>
      db.transaction(
        'r',
        [db.brokeragePositions, db.brokerageAccounts, db.strategies, db.strategyEntries, db.strategyOutsideBalances],
        async () => ({
          positions: await db.brokeragePositions.toArray(),
          accounts: await db.brokerageAccounts.toArray(),
          data: await loadStrategyData(db),
        })
      ),
    []
  )
  return useMemo(() => {
    if (!stored || !events) return undefined
    const { positions, accounts, data } = stored
    const allocation = allocatePortfolio(snapshotNow(positions, accounts), data.entries)
    return { ...data, allocation, events, open: findOpenEvents(events, data.entries, allocation) }
  }, [stored, events])
}
