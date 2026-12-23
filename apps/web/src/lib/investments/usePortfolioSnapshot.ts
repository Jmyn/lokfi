import type { BrokerageAccount, BrokeragePosition } from '@lokfi/brokerage-core'
import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect } from 'react'
import type { CurrencyOption } from '../../pages/investments/currencyPreference'
import { db } from '../db/db'
import type { ValuedSnapshot } from './portfolioPerformance'
import { valuePortfolio } from './portfolioValuation'

/** Build today's history row, or null when there is nothing meaningful to record. */
export function buildPortfolioSnapshot(
  positions: BrokeragePosition[],
  accounts: BrokerageAccount[],
  currency: CurrencyOption,
  fxRates: Record<string, number> | null,
  now: Date
): ValuedSnapshot | null {
  // Mixed original currencies are not comparable across days
  if (currency === 'Original') return null
  if (positions.length === 0 && accounts.length === 0) return null
  const { total, complete, issues } = valuePortfolio({ positions, accounts, currency, fxRates, asOf: now })
  if (total === null) return null
  // Rates are still loading or unavailable
  if (fxRates === null && issues.some((issue) => issue.kind === 'missing_fx')) return null
  return {
    date: now.toISOString().slice(0, 10),
    totalValue: total,
    currency,
    valuationVersion: 2,
    coverage: complete ? 'complete' : 'incomplete',
  }
}

export function usePortfolioSnapshot(preferredCurrency: CurrencyOption, fxRates: Record<string, number> | null): void {
  const positions = useLiveQuery(() => db.brokeragePositions.toArray(), [])
  const accounts = useLiveQuery(() => db.brokerageAccounts.toArray(), [])

  useEffect(() => {
    if (!positions || !accounts) return
    const snapshot = buildPortfolioSnapshot(positions, accounts, preferredCurrency, fxRates, new Date())
    if (!snapshot) return
    db.transaction('rw', db.portfolioSnapshots, async () => {
      if (snapshot.coverage === 'incomplete') {
        // Never replace a complete total from earlier today with a partial one
        const existing: ValuedSnapshot | undefined = await db.portfolioSnapshots.get(snapshot.date)
        if (existing?.coverage === 'complete') return
      }
      await db.portfolioSnapshots.put(snapshot)
    }).catch((error) => console.error('[portfolio-snapshot] Could not save the daily total', error))
  }, [positions, accounts, preferredCurrency, fxRates])
}
