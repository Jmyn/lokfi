/**
 * Checks events against the broker's own balances: opening value, plus every
 * event in between, should give the closing value. What is left over is shown
 * as a difference and never spread or hidden.
 */
import type { LokfiDatabase } from '../../db/db'
import type {
  DbPortfolioEvent,
  DbPortfolioObservation,
  DbPortfolioObservationCash,
  DbPortfolioObservationPosition,
} from '../../db/portfolioHistory'
import { parseOcc } from '../exportPortfolioActivity'
import { CASH_TOLERANCE } from '../portfolioValuation'
import { type BalanceDifference, type RowTiming, findDifferences } from './balanceDifferences'

/** Balances of all brokers at one moment */
export interface BalancePoint {
  /** New York trading date; decides which events without a time are included */
  date: string
  /** Moment the balances of a source were read */
  timeOf: (source: string) => string
  cash: Array<Pick<DbPortfolioObservationCash, 'source' | 'segType' | 'currency' | 'balance'>>
  positions: Array<Pick<DbPortfolioObservationPosition, 'source' | 'securityKey' | 'identifier' | 'quantity'>>
}

export type BridgeStatus =
  | 'matches'
  | 'difference'
  /** The contract expired in this period, which explains the missing units */
  | 'expired'
  /** A balance or an amount is not known, so nothing can be concluded */
  | 'unknown'
  /** Lokfi does not receive the cash entries of this part of the account */
  | 'not_covered'

export interface BridgeRow {
  source: string
  kind: 'cash' | 'units'
  /** Currency, or security key with the contract for options */
  label: string
  segType?: string
  opening?: number
  /** Sum of the known changes from events */
  change: number
  closing?: number
  /** Closing minus opening minus change; absent when a balance is not known */
  difference?: number
  status: BridgeStatus
  eventIds: string[]
  /** For a `difference`: entries that were probably booked on another day than the cash moved */
  timing?: RowTiming
}

const UNIT_TOLERANCE = 1e-6

const contractOf = (identifier: string | undefined) => identifier?.replace(/\s+/g, ' ').trim()
const unitKey = (source: string, securityKey: string, identifier?: string) =>
  [source, securityKey, contractOf(identifier) ?? ''].join('|')
const cashKey = (source: string, segType: string | undefined, currency: string) =>
  [source, segType ?? '', currency].join('|')

interface Change {
  amount: number
  unknown: boolean
  eventIds: Set<string>
}

/** One change of a balance. An absent amount is not known. */
export interface Move {
  kind: 'cash' | 'units'
  source: string
  key: string
  eventId: string
  at: string
  amount?: number
  /** Whose dividend this pays, or takes the tax of. Not a payment ID: several on one day have the same. */
  payment?: string
}

/** Whether a snapshot already includes what happened then. A date without a time is compared with the trading date. */
export function isIncluded(point: BalancePoint, source: string, at: string): boolean {
  if (at.length === 10) return at <= point.date
  return Date.parse(at) <= Date.parse(point.timeOf(source))
}

/** Every change of a balance that the events describe */
export function movesOf(events: DbPortfolioEvent[], points: BalancePoint[]): Move[] {
  // A broker that gives one overall balance has no segments to tell apart.
  const segmented = new Set(points.flatMap(({ cash }) => cash.filter((c) => c.segType).map((c) => c.source)))
  const moves: Move[] = []

  for (const event of events) {
    const { id: eventId, source, currency, occurredAt, securityKey, symbol, identifier, quantity, type } = event
    // The other record in question already counts this cash.
    const countedElsewhere = event.review?.some((r) => r.kind === 'possible_same_trade') ?? false
    // Cash can be booked on a later day than the units, and on more than one day.
    for (const { at, amount } of event.cashMoves ?? [{ at: occurredAt, amount: event.netAmount }]) {
      if (amount === 0 || (amount === undefined && countedElsewhere)) continue
      const segment = segmented.has(source) ? event.accountId?.split(':')[1] : undefined
      // Crypto.com holds every currency but USD as units.
      const isUnits = source === 'cdc' && currency !== 'USD'
      const key = isUnits ? unitKey(source, `CRYPTO:${currency}`) : cashKey(source, segment, currency)
      // A refunded tax does not come with a dividend.
      const isPayment = (type === 'DIVIDEND' && Number(amount) > 0) || (type === 'DIVIDEND_TAX' && Number(amount) < 0)
      const payment = isPayment ? (securityKey ?? symbol) : undefined
      moves.push({
        kind: isUnits ? 'units' : 'cash',
        source,
        key,
        eventId,
        at,
        amount,
        ...(payment && { payment }),
      })
    }
    // The broker holds the legs of a combination, which this event does not name.
    if (!securityKey || event.secType === 'MLEG') continue
    if (quantity !== undefined || type === 'BUY' || type === 'SELL' || type === 'CORPORATE_ACTION') {
      const key = unitKey(source, securityKey, identifier)
      moves.push({ kind: 'units', source, key, eventId, at: occurredAt, amount: quantity })
    }
  }
  return moves
}

const cashBalances = (point: BalancePoint) =>
  new Map(point.cash.map((c) => [cashKey(c.source, c.segType, c.currency), c.balance]))

/** Units held, by key. A complete holdings list leaves out what is no longer held, so absent means none. */
function holdingsOf(point: BalancePoint): { keys: Iterable<string>; get: (key: string) => number | undefined } {
  const held = new Map<string, number>()
  for (const p of point.positions) {
    const key = unitKey(p.source, p.securityKey, p.identifier && parseOcc(p.identifier) ? p.identifier : undefined)
    held.set(key, (held.get(key) ?? 0) + p.quantity)
  }
  const known = new Set([...point.positions, ...point.cash].map(({ source }) => source))
  return { keys: held.keys(), get: (key) => held.get(key) ?? (known.has(key.split('|')[0]) ? 0 : undefined) }
}

/** Tiger's ledger is only read for the securities segment. */
const isCovered = (source: string, segType: string) => source !== 'tiger' || segType === '' || segType === 'SEC'

/** One balance over all snapshots */
export interface BalanceSeries {
  row: Pick<BridgeRow, 'source' | 'kind' | 'label' | 'segType'>
  tolerance: number
  /** One for each snapshot. Missing if not known. */
  balances: Array<number | undefined>
  moves: Move[]
  /** Last trading day of an option */
  expiry?: string
}

/** All balances that the events should explain */
export function balanceSeries(points: BalancePoint[], events: DbPortfolioEvent[]): BalanceSeries[] {
  const movesByKey = { cash: new Map<string, Move[]>(), units: new Map<string, Move[]>() }
  for (const move of movesOf(events, points)) {
    const list = movesByKey[move.kind].get(move.key)
    if (list) list.push(move)
    else movesByKey[move.kind].set(move.key, [move])
  }
  const cash = points.map(cashBalances)
  const held = points.map(holdingsOf)
  const cashSeries = [...new Set(cash.flatMap((balances) => [...balances.keys()]))].flatMap((key): BalanceSeries[] => {
    const [source, segType, label] = key.split('|')
    if (!isCovered(source, segType)) return []
    return [
      {
        row: { source, kind: 'cash', label, segType: segType || undefined },
        tolerance: CASH_TOLERANCE,
        balances: cash.map((balances) => balances.get(key)),
        moves: movesByKey.cash.get(key) ?? [],
      },
    ]
  })
  const unitKeys = new Set([...held.flatMap(({ keys }) => [...keys]), ...movesByKey.units.keys()])
  const unitSeries = [...unitKeys].map((key): BalanceSeries => {
    const [source, securityKey, contract] = key.split('|')
    return {
      row: { source, kind: 'units', label: contract || securityKey },
      tolerance: UNIT_TOLERANCE,
      balances: held.map(({ get }) => get(key)),
      moves: movesByKey.units.get(key) ?? [],
      expiry: parseOcc(contract)?.expiry,
    }
  })
  return [...cashSeries, ...unitSeries]
}

/** The units left because the contract ended between these snapshots. */
export function hasExpired(
  expiry: string | undefined,
  [openedOn, before]: [string, number | undefined],
  [closedOn, after]: [string, number | undefined]
): boolean {
  if (!expiry || after !== 0 || expiry > closedOn) return false
  // On its last day a contract is still held after the close.
  return expiry > openedOn || !!before
}

export function bridgeBalances(opening: BalancePoint, closing: BalancePoint, events: DbPortfolioEvent[]): BridgeRow[] {
  const cash = new Map<string, Change>()
  const units = new Map<string, Change>()
  for (const { kind, source, key, eventId, at, amount } of movesOf(events, [opening, closing])) {
    if (isIncluded(opening, source, at) || !isIncluded(closing, source, at)) continue
    const to = kind === 'cash' ? cash : units
    const change = to.get(key) ?? { amount: 0, unknown: false, eventIds: new Set() }
    change.amount += amount ?? 0
    change.unknown ||= amount === undefined
    change.eventIds.add(eventId)
    to.set(key, change)
  }

  const rows: BridgeRow[] = []
  const [cashBefore, cashAfter] = [cashBalances(opening), cashBalances(closing)]
  for (const key of new Set([...cashBefore.keys(), ...cashAfter.keys(), ...cash.keys()])) {
    const [source, segType, label] = key.split('|')
    rows.push(
      finish(
        { source, kind: 'cash', label, segType: segType || undefined },
        cashBefore.get(key),
        cashAfter.get(key),
        cash.get(key),
        CASH_TOLERANCE,
        isCovered(source, segType) ? 'difference' : 'not_covered'
      )
    )
  }

  const [heldBefore, heldAfter] = [holdingsOf(opening), holdingsOf(closing)]
  for (const key of new Set([...heldBefore.keys, ...heldAfter.keys, ...units.keys()])) {
    const [source, securityKey, contract] = key.split('|')
    const [before, after] = [heldBefore.get(key), heldAfter.get(key)]
    const expired = hasExpired(parseOcc(contract)?.expiry, [opening.date, before], [closing.date, after])
    rows.push(
      finish(
        { source, kind: 'units', label: contract || securityKey },
        before,
        after,
        units.get(key),
        UNIT_TOLERANCE,
        expired ? 'expired' : 'difference'
      )
    )
  }
  return rows
}

function finish(
  row: Pick<BridgeRow, 'source' | 'kind' | 'label' | 'segType'>,
  opening: number | undefined,
  closing: number | undefined,
  change: Change | undefined,
  tolerance: number,
  whenDifferent: 'difference' | 'expired' | 'not_covered'
): BridgeRow {
  const amount = change?.amount ?? 0
  const difference = opening === undefined || closing === undefined ? undefined : closing - opening - amount
  let status: BridgeStatus
  if (difference === undefined || change?.unknown) status = 'unknown'
  else status = Math.abs(difference) <= tolerance ? 'matches' : whenDifferent
  return { ...row, opening, closing, change: amount, difference, status, eventIds: [...(change?.eventIds ?? [])] }
}

export interface BalanceCheck {
  rows: BridgeRow[]
  opening: DbPortfolioObservation
  closing: DbPortfolioObservation
  /** Observations the check can start from, newest first */
  choices: DbPortfolioObservation[]
  /** Differences in all complete observations, newest first. A later sync does not hide an older one. */
  differences: ObservedDifference[]
}

export interface ObservedDifference
  extends Omit<BalanceDifference, 'lastMatched' | 'firstSeen' | 'matchedAgain'>,
    Pick<BridgeRow, 'source' | 'kind' | 'label' | 'segType'> {
  /** The last observation that agreed with the events before this one. Absent if there is none. */
  lastMatched?: DbPortfolioObservation
  firstSeen: DbPortfolioObservation
  /** The first later observation without this difference */
  matchedAgain?: DbPortfolioObservation
}

/**
 * Check the period up to the latest complete observation. It starts at the
 * given one, or else at the last one of an earlier trading day. Null until
 * there are two complete observations.
 */
export async function checkBalances(
  db: LokfiDatabase,
  events: DbPortfolioEvent[],
  openingId?: string
): Promise<BalanceCheck | null> {
  const [closing, ...choices] = await db.portfolioObservations
    .orderBy('capturedAt')
    .reverse()
    .filter((observation) => observation.status === 'complete')
    .toArray()
  if (choices.length === 0) return null
  const opening =
    choices.find((o) => o.id === openingId) ??
    choices.find((o) => o.valuationDate < closing.valuationDate) ??
    choices[0]

  const observations = [closing, ...choices].reverse()
  const points = await toBalancePoints(db, observations)
  const [from, to] = [observations.indexOf(opening), observations.length - 1]
  const rows = bridgeBalances(points[from], points[to], events)

  const rowKey = ({ source, kind, label, segType }: BalanceSeries['row']) => [source, kind, segType, label].join('|')
  const rowOf = new Map(rows.map((row) => [rowKey(row), row]))
  const differences: ObservedDifference[] = []
  for (const series of balanceSeries(points, events)) {
    const history = findDifferences(points, series)
    const row = rowOf.get(rowKey(series.row))
    if (row?.status === 'difference') row.timing = history.timingBetween(from, to)
    const at = (index: number | undefined) => (index === undefined ? undefined : observations[index])
    for (const { lastMatched, firstSeen, matchedAgain, ...difference } of history.differences) {
      differences.push({
        ...series.row,
        ...difference,
        lastMatched: at(lastMatched),
        firstSeen: observations[firstSeen],
        matchedAgain: at(matchedAgain),
      })
    }
  }
  const seenAt = ({ firstSeen }: ObservedDifference) => firstSeen.capturedAt ?? ''
  differences.sort((a, b) => seenAt(b).localeCompare(seenAt(a)) || rowKey(a).localeCompare(rowKey(b)))
  return { rows, opening, closing, choices, differences }
}

async function toBalancePoints(db: LokfiDatabase, observations: DbPortfolioObservation[]): Promise<BalancePoint[]> {
  const ids = observations.map(({ id }) => id)
  const [cash, positions] = await Promise.all([
    db.portfolioObservationCash.where('observationId').anyOf(ids).toArray(),
    db.portfolioObservationPositions.where('observationId').anyOf(ids).toArray(),
  ])
  const byObservation = <T extends { observationId: string }>(rows: T[]) => {
    const groups = new Map<string, T[]>(ids.map((id) => [id, []]))
    for (const row of rows) groups.get(row.observationId)?.push(row)
    return groups
  }
  const [cashOf, positionsOf] = [byObservation(cash), byObservation(positions)]
  return observations.map((observation) => ({
    date: observation.valuationDate,
    // Brokers are read one after the other.
    timeOf: (source) => observation.sources?.find((s) => s.source === source)?.pricedAt ?? observation.capturedAt ?? '',
    cash: cashOf.get(observation.id) ?? [],
    positions: positionsOf.get(observation.id) ?? [],
  }))
}
