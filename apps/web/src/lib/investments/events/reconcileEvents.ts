import type { LokfiDatabase } from '../../db/db'
import type {
  DbPortfolioEvent,
  DbPortfolioObservation,
  DbPortfolioObservationCash,
  DbPortfolioObservationPosition,
} from '../../db/portfolioHistory'
import { parseOcc } from '../exportPortfolioActivity'
/**
 * Checks events against the broker's own balances: opening value, plus every
 * event in between, should give the closing value. What is left over is shown
 * as a difference and never spread or hidden.
 */
import { CASH_TOLERANCE } from '../portfolioValuation'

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
  eventIds: string[]
}

export function bridgeBalances(opening: BalancePoint, closing: BalancePoint, events: DbPortfolioEvent[]): BridgeRow[] {
  const inPeriod = (source: string, at: string) => {
    if (at.length === 10) return at > opening.date && at <= closing.date
    const time = Date.parse(at)
    return time > Date.parse(opening.timeOf(source)) && time <= Date.parse(closing.timeOf(source))
  }

  // A broker that gives one overall balance has no segments to tell apart.
  const segmented = new Set([...opening.cash, ...closing.cash].filter((c) => c.segType).map((c) => c.source))
  const cash = new Map<string, Change>()
  const units = new Map<string, Change>()
  const add = (to: Map<string, Change>, key: string, id: string, amount: number | undefined) => {
    const change = to.get(key) ?? { amount: 0, unknown: false, eventIds: [] }
    change.amount += amount ?? 0
    change.unknown ||= amount === undefined
    change.eventIds.push(id)
    to.set(key, change)
  }

  for (const event of events) {
    const { id, source, currency, occurredAt, securityKey, identifier, quantity, type } = event
    const unitsMoved = inPeriod(source, occurredAt)
    // Cash can be booked on a later day than the units, and on more than one day.
    const moves = event.cashMoves?.filter(({ at }) => inPeriod(source, at))
    const cashMoved = moves ? moves.length > 0 : unitsMoved
    const netAmount = moves ? moves.reduce((sum, { amount }) => sum + amount, 0) : event.netAmount
    // The other record in question already counts this cash.
    const countedElsewhere = event.review?.some((r) => r.kind === 'possible_same_trade') ?? false
    if (cashMoved && netAmount !== 0 && !(netAmount === undefined && countedElsewhere)) {
      const segment = segmented.has(source) ? event.accountId?.split(':')[1] : undefined
      // Crypto.com holds every currency but USD as units.
      if (source === 'cdc' && currency !== 'USD') add(units, unitKey(source, `CRYPTO:${currency}`), id, netAmount)
      else add(cash, cashKey(source, segment, currency), id, netAmount)
    }
    if (!unitsMoved || !securityKey) continue
    if (quantity !== undefined) add(units, unitKey(source, securityKey, identifier), id, quantity)
    else if (type === 'BUY' || type === 'SELL' || type === 'CORPORATE_ACTION') {
      add(units, unitKey(source, securityKey, identifier), id, undefined)
    }
  }

  const rows: BridgeRow[] = []
  const balance = (point: BalancePoint) =>
    new Map(point.cash.map((c) => [cashKey(c.source, c.segType, c.currency), c.balance]))
  const [cashBefore, cashAfter] = [balance(opening), balance(closing)]
  for (const key of new Set([...cashBefore.keys(), ...cashAfter.keys(), ...cash.keys()])) {
    const [source, segType, label] = key.split('|')
    rows.push(
      finish(
        { source, kind: 'cash', label, segType: segType || undefined },
        cashBefore.get(key),
        cashAfter.get(key),
        cash.get(key),
        CASH_TOLERANCE,
        // Tiger's ledger is only read for the securities segment.
        source === 'tiger' && segType !== '' && segType !== 'SEC' ? 'not_covered' : 'difference'
      )
    )
  }

  const holdings = (point: BalancePoint) => {
    const held = new Map<string, number>()
    for (const p of point.positions) {
      const key = unitKey(p.source, p.securityKey, p.identifier && parseOcc(p.identifier) ? p.identifier : undefined)
      held.set(key, (held.get(key) ?? 0) + p.quantity)
    }
    return held
  }
  const [heldBefore, heldAfter] = [holdings(opening), holdings(closing)]
  const known = (point: BalancePoint, source: string) =>
    point.positions.some((p) => p.source === source) || point.cash.some((c) => c.source === source)
  for (const key of new Set([...heldBefore.keys(), ...heldAfter.keys(), ...units.keys()])) {
    const [source, securityKey, contract] = key.split('|')
    // A complete holdings list leaves out what is no longer held, so absent means none.
    const unitsAt = (point: BalancePoint, held: Map<string, number>) =>
      held.get(key) ?? (known(point, source) ? 0 : undefined)
    const expiry = parseOcc(contract)?.expiry
    const after = unitsAt(closing, heldAfter)
    const expired = !!expiry && after === 0 && expiry > opening.date && expiry <= closing.date
    rows.push(
      finish(
        { source, kind: 'units', label: contract || securityKey },
        unitsAt(opening, heldBefore),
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
  return { ...row, opening, closing, change: amount, difference, status, eventIds: change?.eventIds ?? [] }
}

export interface BalanceCheck {
  rows: BridgeRow[]
  opening: DbPortfolioObservation
  closing: DbPortfolioObservation
  /** Observations the check can start from, newest first */
  choices: DbPortfolioObservation[]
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
  const rows = bridgeBalances(await toBalancePoint(db, opening), await toBalancePoint(db, closing), events)
  return { rows, opening, closing, choices }
}

async function toBalancePoint(db: LokfiDatabase, observation: DbPortfolioObservation): Promise<BalancePoint> {
  const [cash, positions] = await Promise.all([
    db.portfolioObservationCash.where('observationId').equals(observation.id).toArray(),
    db.portfolioObservationPositions.where('observationId').equals(observation.id).toArray(),
  ])
  // Brokers are read one after the other. #43 records when each one was.
  const { sources = [] } = observation as { sources?: Array<{ source: string; pricedAt?: string }> }
  return {
    date: observation.valuationDate,
    timeOf: (source) => sources.find((s) => s.source === source)?.pricedAt ?? observation.capturedAt ?? '',
    cash,
    positions,
  }
}
