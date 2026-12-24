import { describe, expect, it } from 'vitest'
import type { DbPortfolioEvent } from '../../db/portfolioHistory'
import { normalizeEvents } from './normalizeEvents'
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

  describe('with cash booked on another day than the trade', () => {
    const fill = {
      id: 'tiger_1',
      source: 'tiger',
      orderId: '1',
      symbol: 'AAA',
      action: 'BUY' as const,
      quantity: 10,
      price: 100,
      currency: 'USD',
      secType: 'STK' as const,
      executedAt: '2026-06-10T15:00:00.000Z',
    }
    const booked = (id: string, businessDate: string, amount: number, classifiedType: 'TRADE' | 'FEE' = 'TRADE') => ({
      id: `tiger_fund_${id}`,
      source: 'tiger',
      rawType: classifiedType,
      classifiedType,
      symbol: 'AAA',
      amount,
      currency: 'USD',
      businessDate,
      segType: 'SEC',
    })
    const eventsOf = (...fundDetails: ReturnType<typeof booked>[]) =>
      normalizeEvents({ transactions: [fill], fundDetails, overrides: [] }).events
    const before = point('2026-06-09', 5000)
    const held = (date: string, cash: number) => point(date, cash, [['STK:AAA', 10]])

    it('counts units on the trade day and cash on the booking day', () => {
      const events = eventsOf(booked('1', '2026-06-11', -1000))
      const tradeDay = bridgeBalances(before, held('2026-06-10', 5000), events)
      expect(row(tradeDay, 'USD')).toMatchObject({ change: 0, status: 'matches', eventIds: [] })
      expect(row(tradeDay, 'STK:AAA')).toMatchObject({ change: 10, status: 'matches' })
      const nextDay = bridgeBalances(held('2026-06-10', 5000), held('2026-06-11', 4000), events)
      expect(row(nextDay, 'USD')).toMatchObject({ change: -1000, status: 'matches', eventIds: ['trade:tiger_1'] })
      expect(row(nextDay, 'STK:AAA')).toMatchObject({ change: 0, status: 'matches' })
    })

    it('keeps the day of every part of a split booking and its fee', () => {
      const events = eventsOf(
        booked('1', '2026-06-10', -300),
        booked('2', '2026-06-11', -700),
        booked('3', '2026-06-11', -2, 'FEE')
      )
      expect(events).toMatchObject([{ netAmount: -1002 }])
      const tradeDay = bridgeBalances(before, held('2026-06-10', 4700), events)
      expect(row(tradeDay, 'USD')).toMatchObject({ change: -300, status: 'matches' })
      const nextDay = bridgeBalances(held('2026-06-10', 4700), held('2026-06-11', 3998), events)
      expect(row(nextDay, 'USD')).toMatchObject({ change: -702, status: 'matches' })
      const both = bridgeBalances(before, held('2026-06-11', 3998), events)
      expect(row(both, 'USD')).toMatchObject({ change: -1002, status: 'matches', eventIds: ['trade:tiger_1'] })
    })

    it('uses the time of the fill for cash booked on the trade day', () => {
      const events = eventsOf(booked('1', '2026-06-10', -1000))
      const morning = { ...point('2026-06-10', 5000), timeOf: () => '2026-06-10T14:00:00.000Z' }
      const rows = bridgeBalances(morning, held('2026-06-10', 4000), events)
      expect(row(rows, 'USD')).toMatchObject({ change: -1000, status: 'matches' })
    })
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
