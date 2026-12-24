import type { DbPortfolioSnapshot } from '../db/db'

export type RangeKey = '1M' | '3M' | '6M' | '1Y' | 'YTD' | 'All'

export interface SnapshotPoint {
  date: string // YYYY-MM-DD
  value: number
}

/**
 * A daily total. Rows without `valuationVersion` predate the valuation rules in
 * portfolioValuation.ts: they could count cash twice and use cost for a missing
 * price, so they are not comparable with later rows.
 */
export interface ValuedSnapshot extends DbPortfolioSnapshot {
  valuationVersion?: 2
  coverage?: 'complete' | 'incomplete'
}

/** Keep complete totals calculated the same way, preferring the current rules. */
export function comparableSnapshots(snapshots: ValuedSnapshot[]): ValuedSnapshot[] {
  const current = snapshots.filter((s) => s.valuationVersion === 2)
  return (current.length > 0 ? current : snapshots).filter((s) => s.coverage !== 'incomplete')
}

export function filterSnapshotsByRange(snapshots: SnapshotPoint[], range: RangeKey, now: Date): SnapshotPoint[] {
  if (range === 'All') return [...snapshots]

  let cutoff: Date
  if (range === 'YTD') {
    cutoff = new Date(now.getFullYear(), 0, 1)
  } else {
    const monthsBack = { '1M': 1, '3M': 3, '6M': 6, '1Y': 12 }[range]
    cutoff = new Date(now)
    cutoff.setMonth(cutoff.getMonth() - monthsBack)
  }

  const cutoffStr = cutoff.toISOString().slice(0, 10)
  return snapshots.filter((s) => s.date >= cutoffStr)
}

export function computeReturn(points: SnapshotPoint[]): { pct: number; abs: number } | null {
  if (points.length < 2) return null
  const first = points[0].value
  const last = points[points.length - 1].value
  if (first === 0) return null
  return { pct: ((last - first) / first) * 100, abs: last - first }
}
