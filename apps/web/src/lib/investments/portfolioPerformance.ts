import type { DbPortfolioObservation } from '../db/portfolioHistory'
import { addDays, marketSession, tradingDaysBetween } from './tradingCalendar'

export type RangeKey = '1M' | '3M' | '6M' | '1Y' | 'YTD' | 'All'

export interface SnapshotPoint {
  date: string // YYYY-MM-DD
  value: number
}

/** The value recorded for one day */
export interface DailyClose {
  /** New York trading date; for a legacy total the UTC date it was saved on */
  date: string
  observation: DbPortfolioObservation
}

/**
 * Pick one value per day, oldest first:
 *
 * 1. the first complete observation after the market closed, so that a day's
 *    close stays the same however often Lokfi syncs afterwards
 * 2. otherwise the last complete one from while the market was open
 * 3. otherwise the daily total saved by an older version
 *
 * A day with only partial observations has no close.
 */
export function dailyCloses(observations: DbPortfolioObservation[]): DailyClose[] {
  const byDate = new Map<string, DbPortfolioObservation>()
  const rank = ({ status, provisional }: DbPortfolioObservation) => (status === 'legacy' ? 0 : provisional ? 1 : 2)
  for (const observation of observations) {
    if (observation.status === 'partial' || observation.legacyIncomplete) continue
    const chosen = byDate.get(observation.valuationDate)
    if (chosen) {
      const difference = rank(observation) - rank(chosen)
      const later = (observation.capturedAt ?? '') > (chosen.capturedAt ?? '')
      if (difference < 0 || (difference === 0 && later !== (rank(observation) === 1))) continue
    }
    byDate.set(observation.valuationDate, observation)
  }
  return [...byDate].map(([date, observation]) => ({ date, observation })).sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * The value of a close as it was recorded, never recalculated with today's
 * rates. Null when it was not recorded in this currency.
 */
export function closeIn({ observation }: DailyClose, currency: string): number | null {
  return observation.nav[currency] ?? null
}

/** Only complete observations can be compared; legacy totals followed other rules. */
export function comparableCloses(closes: DailyClose[]): DailyClose[] {
  return closes.filter(({ observation }) => observation.status === 'complete')
}

export interface HistoryGap {
  date: string
  /** Nothing was synced for that day, or only part of the portfolio was */
  reason: 'not_synced' | 'incomplete'
}

/** Trading days without a close, from the first observation up to the last finished trading day. */
export function historyGaps(observations: DbPortfolioObservation[], now: Date): HistoryGap[] {
  const recorded = observations.filter(({ status }) => status !== 'legacy')
  if (recorded.length === 0) return []
  const attempted = new Set(recorded.map(({ valuationDate }) => valuationDate))
  const closed = new Set(comparableCloses(dailyCloses(recorded)).map(({ date }) => date))
  const first = [...attempted].reduce((a, b) => (a < b ? a : b))
  const session = marketSession(now)
  const end = session.open ? session.date : addDays(session.date, 1)
  return tradingDaysBetween(addDays(first, -1), end)
    .filter((date) => !closed.has(date))
    .map((date) => ({ date, reason: attempted.has(date) ? 'incomplete' : 'not_synced' }))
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
