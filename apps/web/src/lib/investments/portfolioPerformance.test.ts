import { describe, expect, it } from 'vitest'
import type { DbPortfolioObservation } from '../db/portfolioHistory'
import {
  closeIn,
  comparableCloses,
  computeReturn,
  dailyCloses,
  filterSnapshotsByRange,
  historyGaps,
} from './portfolioPerformance'

const snap = (date: string, value: number) => ({ date, value })

describe('filterSnapshotsByRange', () => {
  const snapshots = [
    snap('2025-05-12', 10000),
    snap('2025-08-12', 11000),
    snap('2025-11-12', 11500),
    snap('2026-02-12', 12000),
    snap('2026-05-11', 12500),
  ]
  const now = new Date('2026-05-12T00:00:00Z')

  it('returns all snapshots for All', () => {
    expect(filterSnapshotsByRange(snapshots, 'All', now)).toHaveLength(5)
  })

  it('filters to last 1 month', () => {
    const result = filterSnapshotsByRange(snapshots, '1M', now)
    expect(result.every((s) => s.date >= '2026-04-12')).toBe(true)
    expect(result).toHaveLength(1)
  })

  it('filters to last 3 months', () => {
    const result = filterSnapshotsByRange(snapshots, '3M', now)
    expect(result.every((s) => s.date >= '2026-02-12')).toBe(true)
    expect(result).toHaveLength(2)
  })

  it('filters to last 6 months', () => {
    const result = filterSnapshotsByRange(snapshots, '6M', now)
    expect(result.every((s) => s.date >= '2025-11-12')).toBe(true)
    expect(result).toHaveLength(3)
  })

  it('filters to last 12 months (1Y)', () => {
    const result = filterSnapshotsByRange(snapshots, '1Y', now)
    expect(result.every((s) => s.date >= '2025-05-12')).toBe(true)
    expect(result).toHaveLength(5)
  })

  it('filters YTD from Jan 1 of current year', () => {
    const result = filterSnapshotsByRange(snapshots, 'YTD', now)
    expect(result.every((s) => s.date >= '2026-01-01')).toBe(true)
    expect(result).toHaveLength(2)
  })
})

describe('computeReturn', () => {
  it('returns null for fewer than 2 points', () => {
    expect(computeReturn([])).toBeNull()
    expect(computeReturn([snap('2026-01-01', 10000)])).toBeNull()
  })

  it('returns null if first value is zero', () => {
    expect(computeReturn([snap('2026-01-01', 0), snap('2026-01-02', 100)])).toBeNull()
  })

  it('computes positive return', () => {
    const result = computeReturn([snap('2026-01-01', 10000), snap('2026-05-01', 11000)])
    expect(result).not.toBeNull()
    expect(result!.pct).toBeCloseTo(10, 5)
    expect(result!.abs).toBeCloseTo(1000, 5)
  })

  it('computes negative return', () => {
    const result = computeReturn([snap('2026-01-01', 10000), snap('2026-05-01', 9000)])
    expect(result!.pct).toBeCloseTo(-10, 5)
    expect(result!.abs).toBeCloseTo(-1000, 5)
  })

  it('uses first and last points only, ignoring middle values', () => {
    const result = computeReturn([snap('2026-01-01', 10000), snap('2026-03-01', 999999), snap('2026-05-01', 12000)])
    expect(result!.pct).toBeCloseTo(20, 5)
    expect(result!.abs).toBeCloseTo(2000, 5)
  })
})

let count = 0
const observed = (valuationDate: string, extra: Partial<DbPortfolioObservation> = {}): DbPortfolioObservation => ({
  id: `observation-${count++}`,
  valuationDate,
  capturedAt: `${valuationDate}T21:00:00.000Z`,
  status: 'complete',
  provisional: false,
  syncRunIds: [],
  nav: { USD: 100, SGD: 130 },
  ...extra,
})
const legacy = (date: string): DbPortfolioObservation => ({
  id: `legacy:${date}`,
  valuationDate: date,
  status: 'legacy',
  syncRunIds: [],
  nav: { SGD: 200 },
})

describe('dailyCloses', () => {
  const at = (time: string, extra: Partial<DbPortfolioObservation> = {}) =>
    observed('2026-12-22', { capturedAt: `2026-12-${time}:00.000Z`, ...extra })
  const morning = at('22T15:00', { provisional: true })
  const afternoon = at('22T20:00', { provisional: true })
  const close = at('22T22:00')
  const nextMorning = at('23T10:00')
  const failed = at('23T11:00', { status: 'partial' })
  const chosen = (...rows: DbPortfolioObservation[]) => dailyCloses(rows).map(({ observation }) => observation)

  it('uses the first complete observation after the close, in any order', () => {
    const rows = [morning, afternoon, close, nextMorning, failed, legacy('2026-12-22')]
    expect(chosen(...rows)).toEqual([close])
    expect(chosen(...rows.reverse())).toEqual([close])
  })

  it('falls back to the last one before the close, then to an older daily total', () => {
    expect(chosen(afternoon, morning, legacy('2026-12-22'))).toEqual([afternoon])
    expect(chosen(morning, afternoon)).toEqual([afternoon])
    expect(chosen(failed, legacy('2026-12-22'))).toEqual([legacy('2026-12-22')])
  })

  it('has no close for a day that is only partly known', () => {
    expect(chosen(failed, { ...legacy('2026-12-21'), legacyIncomplete: true })).toEqual([])
  })

  it('leaves older daily totals out of comparisons', () => {
    const closes = dailyCloses([legacy('2026-12-18'), close])
    expect(closes).toHaveLength(2)
    expect(comparableCloses(closes).map(({ date }) => date)).toEqual(['2026-12-22'])
  })
})

describe('closeIn', () => {
  it('reads the recorded amount and does not convert', () => {
    const [close] = dailyCloses([observed('2026-12-22')])
    expect(closeIn(close, 'SGD')).toBe(130)
    expect(closeIn(close, 'HKD')).toBeNull()
  })
})

describe('historyGaps', () => {
  it('lists trading days without a close, not weekends, holidays or the day in progress', () => {
    const rows = [
      legacy('2026-12-01'),
      observed('2026-12-17'),
      observed('2026-12-21', { status: 'partial' }),
      observed('2026-12-23'),
    ]
    // 25 December is a holiday; on the 28th the market is open
    expect(historyGaps(rows, new Date('2026-12-28T16:00:00.000Z'))).toEqual([
      { date: '2026-12-18', reason: 'not_synced' },
      { date: '2026-12-21', reason: 'incomplete' },
      { date: '2026-12-22', reason: 'not_synced' },
      { date: '2026-12-24', reason: 'not_synced' },
    ])
  })

  it('includes a day as soon as its market has closed', () => {
    const rows = [observed('2026-12-21')]
    const datesAt = (now: string) => historyGaps(rows, new Date(now)).map(({ date }) => date)
    expect(datesAt('2026-12-22T20:59:00.000Z')).toEqual([])
    expect(datesAt('2026-12-22T22:00:00.000Z')).toEqual(['2026-12-22'])
    // Before the open on Wednesday, then during that session
    expect(datesAt('2026-12-23T12:00:00.000Z')).toEqual(['2026-12-22'])
    expect(datesAt('2026-12-23T16:00:00.000Z')).toEqual(['2026-12-22'])
  })

  it('reports nothing before the first observation', () => {
    expect(historyGaps([legacy('2026-12-01')], new Date('2026-12-28T16:00:00.000Z'))).toEqual([])
  })
})
