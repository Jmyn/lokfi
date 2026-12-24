import { describe, expect, it } from 'vitest'
import type { DbPortfolioEvent } from '../../db/portfolioHistory'
import { type BalancePoint, bridgeBalances } from './reconcileEvents'

const point = (
  date: string,
  cash: number | undefined,
  positions: Array<[string, number, string?]> = []
): BalancePoint => ({
  date,
  timeOf: () => `${date}T22:00:00.000Z`,
  cash: [{ source: 'tiger', segType: 'SEC', currency: 'USD', balance: cash }],
  positions: positions.map(([securityKey, quantity, identifier]) => ({
    source: 'tiger',
    securityKey,
    quantity,
    identifier,
  })),
})

const event = (id: string, extra: Partial<DbPortfolioEvent>): DbPortfolioEvent => ({
  id,
  source: 'tiger',
  accountId: 'tiger:SEC',
  type: 'BUY',
  occurredAt: '2026-06-10T15:00:00.000Z',
  currency: 'USD',
  ...extra,
})

const row = (rows: ReturnType<typeof bridgeBalances>, label: string) => rows.find((r) => r.label === label)

describe('bridgeBalances', () => {
  const buy = event('b', { securityKey: 'STK:AAA', quantity: 10, netAmount: -1002 })
  const dividend = event('d', { type: 'DIVIDEND', occurredAt: '2026-06-12', securityKey: 'STK:AAA', netAmount: 5 })

  it('explains cash and units exactly', () => {
    const rows = bridgeBalances(
      point('2026-06-09', 5000, [['STK:AAA', 5]]),
      point('2026-06-12', 4003, [['STK:AAA', 15]]),
      [buy, dividend]
    )
    expect(row(rows, 'USD')).toMatchObject({ opening: 5000, change: -997, closing: 4003, status: 'matches' })
    expect(row(rows, 'STK:AAA')).toMatchObject({ opening: 5, change: 10, closing: 15, status: 'matches' })
  })

  it('leaves out events outside the period', () => {
    const before = event('x', { occurredAt: '2026-06-09T21:59:00.000Z', netAmount: -7 })
    const sameDay = event('y', { occurredAt: '2026-06-09', netAmount: -7 })
    const rows = bridgeBalances(point('2026-06-09', 100), point('2026-06-12', 100), [before, sameDay])
    expect(row(rows, 'USD')).toMatchObject({ change: 0, status: 'matches' })
  })

  it('shows what is left over', () => {
    const rows = bridgeBalances(point('2026-06-09', 5000), point('2026-06-12', 3990, [['STK:AAA', 10]]), [buy])
    expect(row(rows, 'USD')).toMatchObject({ status: 'difference' })
    expect(row(rows, 'USD')?.difference).toBeCloseTo(-8)
  })

  it('concludes nothing from an unknown balance or amount', () => {
    const unknownCash = bridgeBalances(point('2026-06-09', undefined), point('2026-06-12', 100), [])
    expect(row(unknownCash, 'USD')).toMatchObject({ status: 'unknown', opening: undefined })
    const unknownAmount = bridgeBalances(point('2026-06-09', 100), point('2026-06-12', 100), [event('u', {})])
    expect(row(unknownAmount, 'USD')?.status).toBe('unknown')
  })

  it('names an expired contract as the reason for missing units', () => {
    const contract = 'AAA   260612P00050000'
    const rows = bridgeBalances(
      point('2026-06-09', 0, [['OPT:AAA', -1, contract]]),
      point('2026-06-13', 0, [['STK:ZZZ', 1]]),
      []
    )
    expect(rows.find((r) => r.label.startsWith('AAA'))).toMatchObject({ closing: 0, status: 'expired' })
  })
})
