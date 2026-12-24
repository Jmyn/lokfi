import type { BrokerageAccount, BrokeragePosition } from '@lokfi/brokerage-core'
import { describe, expect, it } from 'vitest'
import { buildPortfolioSnapshot } from './usePortfolioSnapshot'

const now = new Date('2026-12-23T12:00:00.000Z')
const pos = (currency: string, marketValue?: number): BrokeragePosition => ({
  id: currency,
  source: 'tiger',
  symbol: 'DEMO',
  currency,
  marketValue,
  quantity: 10,
  avgCost: 50,
  updatedAt: now.toISOString(),
})
const acc = (currency: string, cashBalance: number): BrokerageAccount => ({
  id: currency,
  source: 'tiger',
  currency,
  cashBalance,
  updatedAt: now.toISOString(),
})
const rates = { SGD: 1.35, USD: 1 }

describe('buildPortfolioSnapshot', () => {
  it('converts positions and cash to the preferred currency', () => {
    const row = buildPortfolioSnapshot([pos('USD', 1000), pos('SGD', 500)], [acc('USD', 200)], 'SGD', rates, now)
    expect(row).toMatchObject({ date: '2026-12-23', currency: 'SGD', coverage: 'complete', valuationVersion: 2 })
    expect(row?.totalValue).toBeCloseTo(1000 * 1.35 + 500 + 200 * 1.35, 2)
  })

  it('marks a partial total as incomplete and never uses cost', () => {
    const row = buildPortfolioSnapshot([pos('SGD')], [acc('SGD', 5)], 'SGD', rates, now)
    expect(row).toMatchObject({ totalValue: 5, coverage: 'incomplete' })
  })

  it('records nothing for original currencies, an empty profile or rates that have not loaded', () => {
    expect(buildPortfolioSnapshot([pos('USD', 1)], [acc('USD', 1)], 'Original', rates, now)).toBeNull()
    expect(buildPortfolioSnapshot([], [], 'SGD', rates, now)).toBeNull()
    expect(buildPortfolioSnapshot([pos('USD', 1)], [acc('USD', 1)], 'SGD', null, now)).toBeNull()
  })

  it('does not need rates when everything is already in the preferred currency', () => {
    expect(buildPortfolioSnapshot([pos('SGD', 1)], [acc('SGD', 1)], 'SGD', null, now)?.totalValue).toBe(2)
  })
})
