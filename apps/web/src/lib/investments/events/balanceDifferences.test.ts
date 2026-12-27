import { describe, expect, it } from 'vitest'
import type { DbPortfolioEvent } from '../../db/portfolioHistory'
import { findDifferences } from './balanceDifferences'
import { type BalancePoint, balanceSeries, bridgeBalances } from './reconcileEvents'

/** A snapshot after the close of a trading day */
const point = (date: string, cash: number | undefined, extra: Partial<BalancePoint> = {}): BalancePoint => ({
  date,
  timeOf: () => `${date}T22:00:00.000Z`,
  cash: [{ source: 'tiger', segType: 'SEC', currency: 'USD', balance: cash }],
  positions: [],
  ...extra,
})

const entry = (id: string, occurredAt: string, netAmount: number | undefined, extra: Partial<DbPortfolioEvent> = {}) =>
  ({
    id,
    source: 'tiger',
    accountId: 'tiger:SEC',
    type: 'DIVIDEND',
    occurredAt,
    currency: 'USD',
    netAmount,
    ...extra,
  }) as DbPortfolioEvent

function check(points: BalancePoint[], events: DbPortfolioEvent[], label = 'USD') {
  const series = balanceSeries(points, events).find(({ row }) => row.label === label)!
  return findDifferences(points, series)
}

/** The same date for all of these */
const on = (date: string, amounts: number[]) => amounts.map((amount, i) => entry(`${date}#${i}`, date, amount))

describe('cash that moved on another day than its entry', () => {
  it('is confirmed when a dividend credited early is posted and the balance agrees again', () => {
    const points = [point('2026-06-09', 1000), point('2026-06-10', 1070), point('2026-06-12', 1070)]
    const events = [entry('d', '2026-06-11', 70)]
    const { differences, timingBetween } = check(points, events)
    expect(differences).toEqual([
      {
        status: 'timing',
        amount: 70,
        lastMatched: 0,
        firstSeen: 1,
        matchedAgain: 2,
        eventIds: ['d'],
        isExact: true,
      },
    ])
    // Both periods are off, by the same amount in opposite directions, and together they agree.
    expect(timingBetween(0, 1)).toEqual({ status: 'timing', eventIds: ['d'], isExact: true })
    expect(timingBetween(1, 2)).toEqual({ status: 'timing', eventIds: ['d'], isExact: true })
    const [whole] = bridgeBalances(points[0], points[2], events)
    expect(whole).toMatchObject({ change: 70, status: 'matches' })
  })

  it('is confirmed for a late tax correction that is debited after midnight', () => {
    // Dated the 10th, but the broker took the money only after the snapshot of that evening.
    const points = [point('2026-06-09', 1000), point('2026-06-10', 1000), point('2026-06-11', 970)]
    const { differences } = check(points, [entry('t', '2026-06-10', -30, { type: 'DIVIDEND_TAX' })])
    expect(differences).toMatchObject([{ status: 'timing', amount: 30, firstSeen: 1, matchedAgain: 2 }])
  })

  it('is only possible while no later snapshot exists, or before the entry is posted', () => {
    const points = [point('2026-06-09', 1000), point('2026-06-10', 1070)]
    expect(check(points, [entry('d', '2026-06-11', 70)]).differences).toMatchObject([
      { status: 'possible_timing', eventIds: ['d'] },
    ])
    expect(check(points, []).differences).toMatchObject([{ status: 'unexplained', eventIds: [] }])
  })

  it('stays unexplained if an unrelated movement has the same amount', () => {
    // Something else brought 70 on the 10th. The dividend arrived on its own day.
    const points = [
      point('2026-06-09', 1000),
      point('2026-06-10', 1070),
      point('2026-06-12', 1140),
      point('2026-06-30', 1140),
    ]
    const { differences, timingBetween } = check(points, [entry('d', '2026-06-11', 70)])
    expect(differences).toEqual([
      { status: 'unexplained', amount: 70, lastMatched: 0, firstSeen: 1, eventIds: [], isExact: false },
    ])
    expect(timingBetween(0, 1)).toBeUndefined()
    expect(timingBetween(0, 3)).toBeUndefined()
  })

  it('is told apart when two payments overlap', () => {
    const points = [
      point('2026-06-09', 1000),
      point('2026-06-10', 1070),
      point('2026-06-11', 1095),
      point('2026-06-12', 1095),
    ]
    const events = [entry('a', '2026-06-11', 70), entry('b', '2026-06-12', 25)]
    expect(check(points, events).differences).toMatchObject([
      { status: 'timing', amount: 70, eventIds: ['a'] },
      { status: 'timing', amount: 25, eventIds: ['b'] },
    ])
  })

  it('is not confirmed if different entries would explain it', () => {
    const points = [point('2026-06-09', 1000), point('2026-06-10', 1070), point('2026-06-12', 1150)]
    const events = [...on('2026-06-11', [30, 40, 20, 50]), entry('x', '2026-06-12', 10)]
    const [difference] = check(points, events).differences
    expect(difference).toMatchObject({ status: 'possible_timing', isExact: false })
  })

  it('names all candidates if several entries have the amount', () => {
    const points = [point('2026-06-09', 1000), point('2026-06-10', 1070), point('2026-06-12', 1140)]
    const [difference] = check(points, on('2026-06-11', [70, 70])).differences
    expect(difference).toMatchObject({
      status: 'timing',
      eventIds: ['2026-06-11#0', '2026-06-11#1'],
      isExact: false,
    })
  })
})

describe('the first snapshot', () => {
  const later = on('2026-06-10', [50, -15, 31.2, -9.36, 12.5, -3.75, 8])
  const early = later.slice(0, 6)
  const sum = early.reduce((total, { netAmount }) => total + netAmount!, 0)

  it('can already include most entries of the next day, if the whole ledger adds up afterwards', () => {
    const points = [point('2026-06-09', 1000 + sum), point('2026-06-10', 1000 + sum + 8)]
    const { differences, timingBetween } = check(points, [entry('start', '2020-01-02', 1000), ...later])
    expect(differences).toMatchObject([{ status: 'timing', firstSeen: 0, matchedAgain: 1, isExact: true }])
    expect(differences[0]).not.toHaveProperty('lastMatched')
    expect(differences[0].eventIds).toEqual(early.map(({ id }) => id))
    expect(timingBetween(0, 1)?.status).toBe('timing')
  })

  it('leaves it possible if the ledger does not go back to the start', () => {
    const points = [point('2026-06-09', 1000 + sum), point('2026-06-10', 1000 + sum + 8), point('2026-07-01', 1072.59)]
    points[2].cash[0].balance = 1000 + sum + 8
    const { differences, timingBetween } = check(points, later)
    expect(differences).toMatchObject([{ status: 'possible_timing', amount: -sum }])
    expect(timingBetween(0, 2)?.status).toBe('possible_timing')
  })
})

describe('snapshots taken while the broker books two days', () => {
  /** A dividend and its tax */
  const paid = (symbol: string, date: string, amount: number, tax: number) => [
    entry(`${symbol}-${date}`, date, amount, { symbol }),
    entry(`${symbol}-${date}-tax`, date, tax, { symbol, type: 'DIVIDEND_TAX' }),
  ]
  const ids = (symbol: string, date: string) => [`${symbol}-${date}`, `${symbol}-${date}-tax`]
  // Too many entries nearby to try every combination of them
  const before = ['AAA', 'BBB', 'CCC', 'DDD'].flatMap((symbol, i) => paid(symbol, '2026-06-08', 40.1 + i, -12.03 - i))
  const today = [...paid('EEE', '2026-06-10', 80, -24), ...paid('FFF', '2026-06-10', 300, -90)]
  const next = [...paid('GGG', '2026-06-11', 61.5, -18.45), ...paid('HHH', '2026-06-11', 90.3, -27.09)]
  const events = [entry('start', '2020-01-02', 1000), ...before, ...today, ...next]
  const sum = (rows: DbPortfolioEvent[]) => rows.reduce((total, { netAmount }) => total + netAmount!, 0)
  const included = sum(events) - sum(next)

  it('can lack one payment and already have another', () => {
    // EEE (56) is missing in both. GGG (43.05) is in both, and HHH (63.21) in the second.
    const points = [
      point('2026-06-10', included - 56 + 43.05),
      point('2026-06-10', included - 56 + 43.05 + 63.21),
      point('2026-06-11', sum(events)),
    ]
    const { differences } = check(points, events)
    expect(differences).toMatchObject([
      { status: 'timing', firstSeen: 0, matchedAgain: 2, isExact: true },
      { status: 'timing', firstSeen: 1, matchedAgain: 2, isExact: true },
    ])
    expect(differences[0].eventIds).toEqual([...ids('EEE', '2026-06-10'), ...ids('GGG', '2026-06-11')])
    expect(differences[1].eventIds).toEqual([
      ...ids('EEE', '2026-06-10'),
      ...ids('GGG', '2026-06-11'),
      ...ids('HHH', '2026-06-11'),
    ])
  })

  it('stay possible if other payments fit as well', () => {
    const more = [...events, entry('III', '2026-06-10', 3), entry('JJJ', '2026-06-11', -9.95)]
    const points = [point('2026-06-10', included + 3 - 12.95), point('2026-06-11', sum(more))]
    const [difference] = check(points, more).differences
    // 56 less and 43.05 more, or 3 less and 9.95 less
    expect(difference).toMatchObject({ status: 'possible_timing', isExact: false })
  })

  it('stay possible if one of several dividends of a security on one day fits as well', () => {
    // EEE (56) less and GGG (43.05) more, or the first III (100) less and JJJ (87.05) more
    const twice = [
      ...paid('III', '2026-06-10', 125, -25),
      ...paid('III', '2026-06-10', 200, -40).map((event) => ({ ...event, id: `${event.id}-second` })),
    ]
    const more = [...events, ...twice, ...paid('JJJ', '2026-06-11', 120, -32.95)]
    const points = [point('2026-06-10', included + 260 - 12.95), point('2026-06-11', sum(more))]
    const [difference] = check(points, more).differences
    expect(difference).toMatchObject({ status: 'possible_timing', isExact: false })
    expect(difference.eventIds).toEqual(expect.arrayContaining([...ids('EEE', '2026-06-10'), 'III-2026-06-10']))
  })

  it('do not pair a dividend with a tax refund', () => {
    // Only the refund (7.77) came early, not the dividend of the same security and day.
    const more = [...events, ...paid('JJJ', '2026-06-11', 120, 7.77)]
    const points = [point('2026-06-10', included - 56 + 7.77), point('2026-06-11', sum(more))]
    expect(check(points, more).differences).toMatchObject([
      { status: 'timing', eventIds: [...ids('EEE', '2026-06-10'), 'JJJ-2026-06-11-tax'] },
    ])
  })

  it('stay unexplained if the balance does not agree again', () => {
    const points = [
      point('2026-06-09', included - 266),
      point('2026-06-10', included - 12.95),
      point('2026-06-11', sum(events) - 12.95),
      point('2026-06-30', sum(events) - 12.95),
    ]
    expect(check(points, events).differences).toMatchObject([{ status: 'unexplained', amount: -12.95 }])
  })
})

describe('older differences', () => {
  it('stay listed after later snapshots that match each other', () => {
    const points = ['09', '10', '11', '12'].map((day, i) => point(`2026-06-${day}`, i === 0 ? 1000 : 960))
    const { differences, timingBetween } = check(points, [])
    expect(differences).toMatchObject([{ status: 'unexplained', amount: -40, lastMatched: 0, firstSeen: 1 }])
    expect(timingBetween(2, 3)).toBeUndefined()
    expect(bridgeBalances(points[2], points[3], [])[0].status).toBe('matches')
  })

  it('disappear when the missing entry arrives later with its real date', () => {
    const points = [point('2026-06-09', 1000), point('2026-06-10', 960), point('2026-06-12', 960)]
    expect(check(points, [entry('late', '2026-06-10', -40)]).differences).toEqual([])
  })

  it('are listed one by one', () => {
    const points = [point('2026-06-09', 1000), point('2026-06-10', 960), point('2026-07-10', 965)]
    expect(check(points, []).differences.map(({ amount }) => amount)).toEqual([-40, 5])
  })

  it('skip a balance or amount that is not known instead of guessing', () => {
    const gap = [point('2026-06-09', 1000), point('2026-06-10', undefined), point('2026-06-11', 1070)]
    expect(check(gap, [entry('d', '2026-06-10', 70)]).differences).toEqual([])
    const unknown = [point('2026-06-09', 1000), point('2026-06-10', 1070), point('2026-06-11', 1070)]
    expect(check(unknown, [entry('u', '2026-06-10', undefined)]).differences).toEqual([])
  })
})

describe('units', () => {
  const contract = 'AAA   260612P00050000'
  const holding = (date: string, quantity: number, securityKey = 'STK:AAA', identifier?: string) =>
    point(date, 0, {
      positions: quantity ? [{ source: 'tiger', securityKey, quantity, identifier }] : [],
    })

  it('that change without a trade are listed', () => {
    const points = [holding('2026-06-09', 10), holding('2026-06-10', 12), holding('2026-06-11', 12)]
    expect(check(points, [], 'STK:AAA').differences).toMatchObject([{ status: 'unexplained', amount: 2 }])
  })

  it('of an expired contract are no difference, also if it was held on its last day', () => {
    const points = [
      holding('2026-06-11', -1, 'OPT:AAA', contract),
      holding('2026-06-12', -1, 'OPT:AAA', contract),
      holding('2026-06-15', 0),
    ]
    const label = 'AAA 260612P00050000'
    expect(check(points, [], label).differences).toEqual([])
    const row = bridgeBalances(points[1], points[2], []).find((r) => r.label === label)
    expect(row?.status).toBe('expired')
  })
})
