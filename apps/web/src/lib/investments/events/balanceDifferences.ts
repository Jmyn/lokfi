/**
 * Follows one balance through all snapshots and says where the events do not
 * explain it.
 *
 * Cash can be in the balance some days before or after the date of its ledger
 * entry. Such a difference goes away by itself, which is the evidence that it
 * was only timing: a nearby entry has the amount AND the balance agrees again
 * once that entry is posted. An equal amount alone is no evidence.
 */
import type { BalancePoint, BalanceSeries, Move } from './reconcileEvents'
import { hasExpired, isIncluded } from './reconcileEvents'

/** An entry can be dated this many days away from the snapshot that shows its cash */
const NEAR_DAYS = 5
/** More entries or payments than this have too many combinations for a matching sum to mean anything */
const MAX_COMBINED = 12
const CENT = 0.01

export type DifferenceStatus =
  /** Entries nearby explain it, and the balance agreed again once they were posted */
  | 'timing'
  /** Entries nearby have the amount, but no snapshot shows yet, or can show, that they are the reason */
  | 'possible_timing'
  | 'unexplained'

export interface BalanceDifference {
  status: DifferenceStatus
  /** What the broker reported above the events, compared with the last snapshot that agreed */
  amount: number
  /** Index of the snapshot. Absent if none before agreed. */
  lastMatched?: number
  firstSeen: number
  matchedAgain?: number
  /** Entries that may explain it */
  eventIds: string[]
  /** False if several entries would explain it equally well: then `eventIds` lists all of them */
  isExact: boolean
}

/** What explains the difference of a compared row */
export interface RowTiming {
  status: 'timing' | 'possible_timing'
  eventIds: string[]
  isExact: boolean
}

export interface DifferenceHistory {
  /** Oldest first */
  differences: BalanceDifference[]
  /** Undefined if timing does not explain the whole difference between two snapshots */
  timingBetween: (from: number, to: number) => RowTiming | undefined
}

interface Explanation {
  moves: Move[]
  eventIds: string[]
  isExact: boolean
  /** Different amounts would explain it as well */
  isAmbiguous: boolean
}

const dayNumber = (at: string) => Date.parse(`${at.slice(0, 10)}T00:00:00Z`) / 86_400_000

export function findDifferences(points: BalancePoint[], series: BalanceSeries): DifferenceHistory {
  const { balances, moves, tolerance, expiry, row } = series
  const isZero = (amount: number) => Math.abs(amount) <= tolerance
  /** The first snapshot that includes each move. All later ones do too. */
  const firstWith = new Map(moves.map((move) => [move, firstIncluding(points, row.source, move.at)]))
  const includes = (index: number, move: Move) => (firstWith.get(move) ?? points.length) <= index

  const added = points.map(() => ({ sum: 0, unknown: 0 }))
  for (const [{ amount }, index] of firstWith) {
    if (index >= points.length) continue
    added[index].sum += amount ?? 0
    if (amount === undefined) added[index].unknown++
  }
  let sum = 0
  let unknown = 0
  // Balance minus all events so far stays the same while the events explain every change. An event
  // without a known amount breaks the comparison, so each stretch between those stands alone.
  const stretches = new Map<number, Array<{ index: number; offset: number }>>()
  balances.forEach((balance, index) => {
    sum += added[index].sum
    unknown += added[index].unknown
    if (balance === undefined) return
    const point = { index, offset: Number((balance - sum).toFixed(8)) }
    stretches.set(unknown, [...(stretches.get(unknown) ?? []), point])
  })

  const differences: BalanceDifference[] = []
  /** The difference that each snapshot is part of */
  const openAt = new Map<number, BalanceDifference>()
  /** Differences after which the balance stayed off, by snapshot */
  const lasting = new Map<number, BalanceDifference>()

  for (const [unknownSoFar, stretch] of stretches) {
    // If all events ever add up to the balance, the history is whole and also the first snapshot can be judged.
    const isWhole = unknownSoFar === 0 && moves.length > 0 && stretch.some(({ offset }) => isZero(offset))
    checkStretch(stretch, isWhole)
  }
  return { differences, timingBetween }

  function checkStretch(stretch: Array<{ index: number; offset: number }>, isWhole: boolean) {
    let base = isWhole ? 0 : stretch[0].offset
    let lastMatched: number | undefined
    let open: BalanceDifference | undefined
    stretch.forEach(({ index, offset }, n) => {
      const amount = offset - base
      if (isZero(amount)) {
        lastMatched = index
        open = undefined
        return
      }
      if (open && isZero(open.amount - amount)) {
        openAt.set(index, open)
        return
      }
      const previous = stretch[n - 1]
      if (
        previous &&
        hasExpired(
          expiry,
          [points[previous.index].date, balances[previous.index]],
          [points[index].date, balances[index]]
        )
      ) {
        base = offset
        lastMatched = index
        open = undefined
        return
      }

      const later = stretch.slice(n + 1)
      const found = explain(index, amount)
      const outcome = follow(index, later, base, amount, found)
      const isOpen = found !== undefined && !outcome.isRefuted
      const opening = stretch[0].index
      // Without older snapshots or a whole history, nothing can show what the first one already included.
      const inOpening =
        !isOpen && !isWhole && lastMatched === opening && outcome.matchedAgain === undefined
          ? explain(opening, -amount)
          : undefined
      const explanation = isOpen ? found : inOpening
      const status = !explanation
        ? 'unexplained'
        : outcome.matchedAgain !== undefined && !explanation.isAmbiguous
          ? 'timing'
          : 'possible_timing'
      const difference: BalanceDifference = {
        status,
        amount: Number(amount.toFixed(8)),
        ...(lastMatched !== undefined && { lastMatched }),
        firstSeen: index,
        ...(outcome.matchedAgain !== undefined && { matchedAgain: outcome.matchedAgain }),
        eventIds: explanation?.eventIds ?? [],
        isExact: explanation?.isExact ?? false,
      }
      differences.push(difference)
      openAt.set(index, difference)
      if (outcome.matchedAgain !== undefined || isOpen) {
        open = difference
        return
      }
      // It stays: compare later snapshots with this one, so that a new difference shows on its own.
      lasting.set(index, difference)
      base = offset
      lastMatched = index
      open = undefined
    })
  }

  /** What later snapshots say about a difference */
  function follow(
    index: number,
    later: Array<{ index: number; offset: number }>,
    base: number,
    amount: number,
    explanation: Explanation | undefined
  ): { matchedAgain?: number; isRefuted: boolean } {
    const days = [points[index].date, ...(explanation?.moves ?? []).map(({ at }) => at)].map(dayNumber)
    const lastDay = Math.max(...days) + NEAR_DAYS
    for (const { index: next, offset } of later) {
      const isPosted = explanation?.moves.every((move) => includes(next, move)) ?? true
      if (isPosted && isZero(offset - base)) return { matchedAgain: next, isRefuted: false }
      // An early entry is posted by now, and the balance is still off by the same amount.
      const wasEarly = explanation?.moves.every((move) => !includes(index, move)) ?? false
      if (isPosted && wasEarly && isZero(offset - base - amount)) return { isRefuted: true }
      if (dayNumber(points[next].date) > lastDay) return { isRefuted: true }
    }
    return { isRefuted: false }
  }

  /** Entries near a snapshot whose cash it had too early or not yet, and that add up to the difference */
  function explain(index: number, amount: number): Explanation | undefined {
    const day = dayNumber(points[index].date)
    const near = moves
      .flatMap((move) => {
        const distance = Math.abs(dayNumber(move.at) - day)
        if (!move.amount || distance > NEAR_DAYS) return []
        // A fill has the exact time its units moved. Its cash can still come on another day.
        if (move.kind === 'units' && move.at.length > 10) return []
        const isPosted = includes(index, move)
        return [{ move, isPosted, distance, effect: isPosted ? -move.amount : move.amount }]
      })
      .sort((a, b) => a.distance - b.distance || (a.move.eventId < b.move.eventId ? -1 : 1))
    type Near = (typeof near)[number]
    const limit = Math.min(tolerance, CENT)
    const fits = (rows: Near[]) => Math.abs(rows.reduce((sum, { effect }) => sum + effect, 0) - amount) <= limit

    // Brokers book a day at once, so whole days come first, then one entry, or a day without one entry.
    const days = [
      ...groupBy(
        near.filter(({ move }) => move.at.length === 10),
        ({ move, isPosted }) => `${move.at}|${isPosted}`
      ).values(),
    ]
    const tiers: Array<() => Near[][]> = [
      () => days,
      () => [
        ...near.map((row) => [row]),
        ...days.filter(({ length }) => length > 2).flatMap((rows) => rows.map((out) => rows.filter((r) => r !== out))),
      ],
      () => {
        if (near.length <= MAX_COMBINED) return subsetsOf(near)
        const payments = paymentsAround(near)
        return payments.length <= MAX_COMBINED ? subsetsOf(payments).map((rows) => rows.flat()) : []
      },
    ]
    for (const tier of tiers) {
      const found = tier().filter(fits)
      if (found.length === 0) continue
      const amounts = (rows: Near[]) =>
        rows
          .map(({ effect }) => effect)
          .sort((a, b) => a - b)
          .join('|')
      const eventIds = (rows: Near[]) => [...new Set(rows.map(({ move }) => move.eventId))].sort()
      return {
        moves: found[0].map(({ move }) => move),
        eventIds: eventIds(found.flat()),
        isExact: new Set(found.map((rows) => eventIds(rows).join('|'))).size === 1,
        isAmbiguous: new Set(found.map(amounts)).size > 1,
      }
    }
    return undefined
  }

  function timingBetween(from: number, to: number): RowTiming | undefined {
    const involved = new Set<BalanceDifference>()
    for (const index of [from, to]) {
      const open = openAt.get(index)
      // What stayed is already part of the level that both snapshots share.
      if (open && !lasting.has(index)) involved.add(open)
    }
    for (const [index, difference] of lasting) if (index > from && index <= to) involved.add(difference)
    const all = [...involved]
    if (all.length === 0 || all.some(({ status }) => status === 'unexplained')) return undefined
    return {
      status: all.every(({ status }) => status === 'timing') ? 'timing' : 'possible_timing',
      eventIds: [...new Set(all.flatMap(({ eventIds }) => eventIds))].sort(),
      isExact: all.every(({ isExact }) => isExact),
    }
  }
}

/**
 * The payments of the last day a snapshot includes and of the next day. While a broker books
 * these days, a balance can lack some payments of the first and already have some of the second.
 * One dividend and one tax belong together. With more of them nothing says which do, so each entry stands alone.
 */
function paymentsAround<T extends { move: Move; isPosted: boolean }>(rows: T[]): T[][] {
  const dated = rows.filter(({ move }) => move.at.length === 10)
  const days = (posted: boolean) =>
    dated
      .filter(({ isPosted }) => isPosted === posted)
      .map(({ move }) => move.at)
      .sort()
  const around = [days(true).at(-1), days(false)[0]]
  const payments = groupBy(
    dated.filter(({ move }) => around.includes(move.at)),
    ({ move }) => `${move.at}|${move.payment ?? `entry ${rows.findIndex((row) => row.move === move)}`}`
  )
  return [...payments.values()].flatMap((entries) => {
    const dividends = entries.filter(({ move }) => Number(move.amount) > 0).length
    return entries.length === 2 && dividends === 1 ? [entries] : entries.map((entry) => [entry])
  })
}

function firstIncluding(points: BalancePoint[], source: string, at: string): number {
  let [low, high] = [0, points.length]
  while (low < high) {
    const middle = (low + high) >> 1
    if (isIncluded(points[middle], source, at)) high = middle
    else low = middle + 1
  }
  return low
}

function groupBy<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) ?? []), row])
  return groups
}

function subsetsOf<T>(rows: T[]): T[][] {
  const subsets: T[][] = []
  for (let mask = 1; mask < 1 << rows.length; mask++) subsets.push(rows.filter((_, i) => mask & (1 << i)))
  return subsets
}
