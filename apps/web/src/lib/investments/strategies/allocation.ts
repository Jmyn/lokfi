/**
 * Splits a portfolio, now or as it was recorded, over the strategies.
 *
 * The parts always add up to what the broker reports, because the unassigned
 * part is what is left over. The app and the exports should read it from here.
 */
import type { BrokerageAccount, BrokeragePosition, SecurityType } from '@lokfi/brokerage-core'
import type {
  DbPortfolioObservation,
  DbPortfolioObservationCash,
  DbPortfolioObservationPosition,
} from '../../db/portfolioHistory'
import type { AssetRef, CashHold, DbStrategyEntry, StrategyPlace } from '../../db/strategyRecords'
import { getSecurityKey } from '../portfolioBuckets'
import { type CurrencySubtotal, countedCashRows, valuePosition } from '../portfolioValuation'
import { newYorkDate } from '../tradingCalendar'
import {
  AMOUNT_TOLERANCE,
  type PlaceBalance,
  UNIT_TOLERANCE,
  assetKey,
  cashAsset,
  holdingAsset,
  replayEntries,
  tidy,
} from './ledger'

export interface SnapshotHolding {
  asset: AssetRef
  symbol: string
  name?: string
  secType?: SecurityType
  currency: string
  quantity: number
  /** What it adds to the portfolio total, in `currency`. Absent when unknown. */
  value?: number
}

export interface SnapshotCash {
  asset: AssetRef
  currency: string
  /** Absent when unknown */
  balance?: number
  /** What the broker itself says can be used; it may include borrowing power */
  brokerAvailable?: number
  /** Reserved by the broker, plus funding on its way */
  brokerHeld?: number
}

/** The portfolio at one moment, each holding and cash balance once */
export interface PortfolioSnapshot {
  holdings: SnapshotHolding[]
  cash: SnapshotCash[]
}

export function snapshotNow(positions: BrokeragePosition[], accounts: BrokerageAccount[]): PortfolioSnapshot {
  return {
    holdings: mergeHoldings(
      positions.map((p) => ({
        asset: holdingAsset(p.source, getSecurityKey(p), p.identifier),
        symbol: p.symbol,
        name: p.name,
        secType: p.secType,
        currency: p.currency,
        quantity: p.quantity,
        value: valuePosition(p) ?? undefined,
      }))
    ),
    cash: snapshotCash(accounts.map((account) => ({ ...account, balance: account.cashBalance }))),
  }
}

export function snapshotOfObservation(
  positions: DbPortfolioObservationPosition[],
  cash: DbPortfolioObservationCash[]
): PortfolioSnapshot {
  return {
    holdings: mergeHoldings(
      positions.map((p) => ({
        asset: holdingAsset(p.source, p.securityKey, p.identifier),
        symbol: p.securityKey.slice(p.securityKey.indexOf(':') + 1),
        secType: p.secType,
        currency: p.currency,
        quantity: p.quantity,
        value: p.navValue,
      }))
    ),
    cash: snapshotCash(cash),
  }
}

function mergeHoldings(rows: SnapshotHolding[]): SnapshotHolding[] {
  const merged = new Map<string, SnapshotHolding>()
  for (const row of rows) {
    const same = merged.get(assetKey(row.asset))
    if (!same) merged.set(assetKey(row.asset), { ...row })
    else {
      same.quantity = tidy(same.quantity + row.quantity)
      same.value = same.value === undefined || row.value === undefined ? undefined : same.value + row.value
    }
  }
  return [...merged.values()]
}

function snapshotCash(rows: Array<Omit<DbPortfolioObservationCash, 'observationId' | 'accountId'>>): SnapshotCash[] {
  const groups = new Map<string, typeof rows>()
  for (const row of rows) {
    const key = `${row.source}|${row.currency}`
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  return [...groups.values()].flatMap((group) =>
    countedCashRows(group, (row) => row.balance).map((row) => ({
      asset: cashAsset(row.source, row.currency, row.segType),
      currency: row.currency,
      balance: row.balance ?? undefined,
      brokerAvailable: row.availableCash ?? undefined,
      brokerHeld:
        row.lockedCash == null && row.cashInTransit == null
          ? undefined
          : (row.lockedCash ?? 0) + Math.max(0, row.cashInTransit ?? 0),
    }))
  )
}

/**
 * The entries that counted when an observation was captured. An event with a
 * time is compared with the moment its broker was read, anything else by date.
 */
export function entriesAt(entries: DbStrategyEntry[], observation: DbPortfolioObservation): DbStrategyEntry[] {
  const { sources, capturedAt, valuationDate } = observation
  return entries.filter(({ asset, at, date }) => {
    const readAt = sources?.find(({ source }) => source === asset.source)?.pricedAt ?? capturedAt
    if (at && readAt) return Date.parse(at) <= Date.parse(readAt)
    return date <= (readAt ? newYorkDate(readAt) : valuationDate)
  })
}

export type AllocationState =
  | 'ok'
  /** More units are assigned than are held, for example after a sale nobody assigned yet */
  | 'too_many_units'
  /** The fixed amounts are more than the holding or balance is worth */
  | 'too_much_money'
  /** The broker gave no price or balance to compare with */
  | 'unknown'
  /** Assigned cash of an account the broker now reports under another account, such as its segments */
  | 'account_changed'
  /** Cash of the same broker and currency is `account_changed`, so what is available cannot be told */
  | 'unclear'

export interface HoldingAllocation extends SnapshotHolding {
  parts: Array<{ strategyId: string; units: number; amount: number; value?: number }>
  /** Can be negative when more is assigned than held */
  unassignedUnits: number
  /** What is left of the value after every part, including fixed amounts */
  unassignedValue?: number
  state: AllocationState
}

export interface CashAllocation extends SnapshotCash {
  parts: Array<{ strategyId: string; amount: number; place: StrategyPlace }>
  /** All cash that belongs to a strategy */
  assigned: number
  /** Assigned without a stricter reason */
  earmarked: number
  /** Cash with several reasons is in each of these, but only once in `assigned` */
  protected: number
  pending: number
  encumbered: number
  /** Held back by the broker beyond what strategies already account for */
  otherBrokerHeld: number
  /** Can be negative when more is assigned than there is */
  unassigned?: number
  /** Free for anything: neither assigned nor held by the broker. Never below zero. Absent when not known. */
  available?: number
  state: AllocationState
}

export interface StrategyValue {
  /** Null is everything unassigned */
  strategyId: string | null
  subtotals: CurrencySubtotal[]
  /** False when a part has no known value */
  complete: boolean
}

export interface PortfolioAllocation {
  holdings: HoldingAllocation[]
  cash: CashAllocation[]
  /** Every strategy with a balance, then the unassigned rest. Together they are the portfolio. */
  values: StrategyValue[]
}

export function allocatePortfolio(snapshot: PortfolioSnapshot, entries: DbStrategyEntry[]): PortfolioAllocation {
  const byAsset = new Map<string, PlaceBalance[]>()
  for (const balance of replayEntries(entries).balances) {
    const key = assetKey(balance.asset)
    byAsset.set(key, [...(byAsset.get(key) ?? []), balance])
  }
  const take = (asset: AssetRef) => {
    const balances = byAsset.get(assetKey(asset)) ?? []
    byAsset.delete(assetKey(asset))
    return balances
  }

  const holdings = snapshot.holdings.map((holding) => allocateHolding(holding, take(holding.asset)))
  let cash = snapshot.cash.map((row) => allocateCash(row, take(row.asset)))
  // What is left is assigned but no longer reported. A complete holdings list leaves out what is gone.
  for (const balances of byAsset.values()) {
    const { asset, currency = '' } = balances[0]
    if (asset.kind === 'cash') {
      const isSame = (row: SnapshotCash) => row.asset.source === asset.source && row.currency === asset.currency
      const orphan = { asset, currency: asset.currency }
      if (!snapshot.cash.some(isSame)) cash.push(allocateCash(orphan, balances))
      else {
        // The money is in the other accounts, but only the user can say in which one the assigned part is.
        cash = cash.map((row) =>
          isSame(row) && row.state !== 'account_changed' ? { ...row, available: undefined, state: 'unclear' } : row
        )
        cash.push({ ...allocateCash({ ...orphan, balance: 0 }, balances), state: 'account_changed' })
      }
    } else {
      const symbol = asset.securityKey.slice(asset.securityKey.indexOf(':') + 1)
      holdings.push(allocateHolding({ asset, symbol, currency, quantity: 0, value: 0 }, balances))
    }
  }
  return { holdings, cash, values: valueStrategies(holdings, cash) }
}

function allocateHolding(holding: SnapshotHolding, balances: PlaceBalance[]): HoldingAllocation {
  const { quantity, value } = holding
  const parts = new Map<string, HoldingAllocation['parts'][number]>()
  for (const { place, measure, quantity: assigned } of balances) {
    const part = parts.get(place.strategyId) ?? { strategyId: place.strategyId, units: 0, amount: 0 }
    if (measure === 'units') part.units = tidy(part.units + assigned)
    else part.amount = tidy(part.amount + assigned)
    parts.set(place.strategyId, part)
  }
  let assignedUnits = 0
  let assignedValue = 0
  for (const part of parts.values()) {
    assignedUnits = tidy(assignedUnits + part.units)
    // Units of a holding that is gone are worth nothing any more
    const unitsValue = part.units === 0 || quantity === 0 ? 0 : value && (value / quantity) * part.units
    part.value = unitsValue === undefined ? undefined : unitsValue + part.amount
    assignedValue += part.value ?? 0
  }

  const unassignedUnits = tidy(quantity - assignedUnits)
  const unassignedValue = value === undefined ? undefined : value - assignedValue
  const hasAmounts = [...parts.values()].some(({ amount }) => amount !== 0)
  let state: AllocationState = 'ok'
  if (Math.abs(assignedUnits) > UNIT_TOLERANCE && assignedUnits * quantity <= 0) state = 'too_many_units'
  else if (Math.abs(assignedUnits) > Math.abs(quantity) + UNIT_TOLERANCE) state = 'too_many_units'
  else if (hasAmounts && unassignedValue === undefined) state = 'unknown'
  else if (hasAmounts && unassignedValue !== undefined && unassignedValue < -AMOUNT_TOLERANCE) state = 'too_much_money'
  return { ...holding, parts: [...parts.values()], unassignedUnits, unassignedValue, state }
}

function allocateCash(row: SnapshotCash, balances: PlaceBalance[]): CashAllocation {
  const { balance, brokerHeld = 0, brokerAvailable } = row
  const sum = (matches: (place: StrategyPlace) => boolean) =>
    tidy(balances.reduce((total, { place, quantity }) => total + (matches(place) ? quantity : 0), 0))
  const withHold = (hold: CashHold) => sum(({ holds }) => holds?.includes(hold) ?? false)

  const assigned = sum(() => true)
  // The broker's locked amount and the user's own entry can describe the same cash.
  const inBoth = Math.min(
    brokerHeld,
    sum(({ heldByBroker }) => !!heldByBroker)
  )
  const otherBrokerHeld = tidy(brokerHeld - inBoth)
  const unassigned = balance === undefined ? undefined : tidy(balance - assigned)
  let available: number | undefined
  if (unassigned !== undefined) {
    const free = [unassigned - otherBrokerHeld]
    // The broker's figure already leaves out what it holds.
    if (brokerAvailable !== undefined) free.push(brokerAvailable - (assigned - inBoth))
    available = tidy(Math.max(0, Math.min(...free)))
  }

  let state: AllocationState = 'ok'
  if (assigned > 0 && unassigned === undefined) state = 'unknown'
  else if (assigned > 0 && assigned > Math.max(0, balance ?? 0) + AMOUNT_TOLERANCE) state = 'too_much_money'
  return {
    ...row,
    parts: balances.map(({ place, quantity }) => ({ strategyId: place.strategyId, amount: quantity, place })),
    assigned,
    earmarked: sum(({ holds }) => !holds?.length),
    protected: withHold('protected'),
    pending: withHold('pending'),
    encumbered: withHold('encumbered'),
    otherBrokerHeld,
    unassigned,
    available,
    state,
  }
}

function valueStrategies(holdings: HoldingAllocation[], cash: CashAllocation[]): StrategyValue[] {
  const rows = new Map<string | null, { byCurrency: Map<string, CurrencySubtotal>; complete: boolean }>()
  const add = (id: string | null, currency: string, part: 'positions' | 'cash', amount: number | undefined) => {
    const row = rows.get(id) ?? { byCurrency: new Map(), complete: true }
    rows.set(id, row)
    if (amount === undefined) row.complete = false
    if (!amount) return
    const subtotal = row.byCurrency.get(currency) ?? { currency, positions: 0, cash: 0 }
    subtotal[part] += amount
    row.byCurrency.set(currency, subtotal)
  }
  for (const { currency, parts, unassignedValue, unassignedUnits } of holdings) {
    for (const part of parts) add(part.strategyId, currency, 'positions', part.value)
    // Without a price, only units that are really left over are missing from the rest
    if (unassignedValue !== undefined || unassignedUnits !== 0) add(null, currency, 'positions', unassignedValue)
  }
  for (const { currency, parts, unassigned } of cash) {
    for (const part of parts) add(part.strategyId, currency, 'cash', part.amount)
    add(null, currency, 'cash', unassigned)
  }
  const ids = [...rows.keys()].filter((id) => id !== null)
  return [...ids, null].map((strategyId) => {
    const row = rows.get(strategyId)
    return {
      strategyId,
      subtotals: [...(row?.byCurrency.values() ?? [])].sort((a, b) => a.currency.localeCompare(b.currency)),
      complete: row?.complete ?? true,
    }
  })
}
