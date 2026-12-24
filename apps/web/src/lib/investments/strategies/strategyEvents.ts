/**
 * Connects portfolio events with strategies: which events the user still has
 * to assign, and what counts as money in and out of a strategy.
 *
 * An event never says which strategy it was for, so nothing here guesses.
 */
import { fundDetailKey, transactionKey } from '../../brokerage/record-keys'
import type { PortfolioEventType } from '../../db/portfolioHistory'
import type { AssetRef, DbStrategyEntry, StrategyEventRef } from '../../db/strategyRecords'
import { refId } from '../events/eventRecords'
import type { EffectiveEvent } from '../events/portfolioEvents'
import { newYorkDate } from '../tradingCalendar'
import type { PortfolioAllocation } from './allocation'
import { AMOUNT_TOLERANCE, UNIT_TOLERANCE, assetKey, cashAsset, holdingAsset, replayEntries, tidy } from './ledger'

/** Money that enters or leaves the whole portfolio, not only a strategy */
const EXTERNAL_TYPES = new Set<PortfolioEventType>(['DEPOSIT', 'WITHDRAWAL', 'TRANSFER_IN', 'TRANSFER_OUT'])
const INCOME_TYPES = new Set<PortfolioEventType>(['DIVIDEND', 'DIVIDEND_TAX', 'INTEREST'])

export function eventRef(event: EffectiveEvent): StrategyEventRef {
  return {
    id: event.id,
    type: event.type,
    records: event.records.map((entry) =>
      entry.recordTable === 'brokerageTransactions'
        ? { recordTable: entry.recordTable, recordId: entry.record.id, key: transactionKey(entry.record) }
        : { recordTable: entry.recordTable, recordId: entry.record.id, key: fundDetailKey(entry.record) }
    ),
  }
}

/** Finds the event an entry was made for, also after the broker renumbered its records. */
export function eventFinder(events: EffectiveEvent[]) {
  const byId = new Map(events.map((event) => [event.id, event]))
  const byRecord = new Map<string, EffectiveEvent>()
  const byContent = new Map<string, EffectiveEvent | null>()
  for (const event of events) {
    for (const record of eventRef(event).records) {
      byRecord.set(refId(record), event)
      const content = `${record.recordTable}|${record.key}`
      // Two records with the same content cannot be told apart
      byContent.set(content, byContent.has(content) ? null : event)
    }
  }
  return ({ id, records }: StrategyEventRef): EffectiveEvent | undefined =>
    byId.get(id) ??
    records.map((record) => byRecord.get(refId(record))).find(Boolean) ??
    records.map((record) => byContent.get(`${record.recordTable}|${record.key}`)).find(Boolean) ??
    undefined
}

/** The holding an event is about: the one it adds or removes, or the one that paid income */
export function eventHolding({ source, securityKey, identifier }: EffectiveEvent): AssetRef | undefined {
  return securityKey ? holdingAsset(source, securityKey, identifier) : undefined
}

/** Where the cash of an event was booked. Crypto.com holds every currency but USD as units. */
export function eventCash(event: EffectiveEvent, segmented: ReadonlySet<string>): AssetRef {
  const { source, currency, accountId } = event
  if (source === 'cdc' && currency !== 'USD') return holdingAsset(source, `CRYPTO:${currency}`)
  return cashAsset(source, currency, segmented.has(source) ? accountId?.split(':')[1] : undefined)
}

/** Sources that report cash by segment */
export const segmentedSources = (assets: AssetRef[]): Set<string> =>
  new Set(assets.flatMap((asset) => (asset.kind === 'cash' && asset.segType ? [asset.source] : [])))

export interface OpenEvent {
  event: EffectiveEvent
  /** Units not yet assigned or left out by the user. Absent when the event has none or they are not known. */
  unitsLeft?: number
  /** The same for cash, in the currency of the event */
  cashLeft?: number
  /** Part of it was already assigned, for example before the rest of an order was filled */
  started: boolean
}

export function remainingOf(event: EffectiveEvent, entries: DbStrategyEntry[]): Omit<OpenEvent, 'event'> {
  const holding = eventHolding(event)
  const used = { units: 0, cash: 0 }
  for (const { kind, asset, quantity } of entries) {
    if (kind !== 'event') continue
    used[holding && assetKey(asset) === assetKey(holding) ? 'units' : 'cash'] += quantity
  }
  return {
    unitsLeft: event.quantity === undefined ? undefined : tidy(event.quantity - used.units),
    cashLeft: event.netAmount === undefined ? undefined : tidy(event.netAmount - used.cash),
    started: entries.length > 0,
  }
}

const isDecided = ({ unitsLeft = 0, cashLeft = 0, started }: Omit<OpenEvent, 'event'>) =>
  started && Math.abs(unitsLeft) <= UNIT_TOLERANCE && Math.abs(cashLeft) <= AMOUNT_TOLERANCE

export function entriesByEvent(events: EffectiveEvent[], entries: DbStrategyEntry[]): Map<string, DbStrategyEntry[]> {
  const find = eventFinder(events)
  const result = new Map<string, DbStrategyEntry[]>()
  for (const entry of entries) {
    if (entry.deletedAt || !entry.event) continue
    const id = find(entry.event)?.id ?? entry.event.id
    result.set(id, [...(result.get(id) ?? []), entry])
  }
  return result
}

/**
 * Events the user has to look at, oldest first:
 * - trades and income of a holding that belonged to a strategy at that moment
 * - events that belong together with one of these, such as an option assignment and its shares
 * - events that are only partly assigned
 * - payments out of a cash balance of which more is assigned than there is
 */
export function findOpenEvents(
  events: EffectiveEvent[],
  entries: DbStrategyEntry[],
  allocation: PortfolioAllocation
): OpenEvent[] {
  const active = entries.filter(({ deletedAt }) => !deletedAt)
  if (active.length === 0) return []
  const byEvent = entriesByEvent(events, active)
  const byAsset = new Map<string, DbStrategyEntry[]>()
  for (const entry of active) {
    const key = assetKey(entry.asset)
    byAsset.set(key, [...(byAsset.get(key) ?? []), entry])
  }
  const wasAssigned = (asset: AssetRef, event: EffectiveEvent) => {
    const before = (byAsset.get(assetKey(asset)) ?? []).filter((entry) => countsBefore(entry, event))
    return before.length > 0 && replayEntries(before).balances.length > 0
  }
  const segmented = segmentedSources(allocation.cash.map(({ asset }) => asset))
  const shortOfCash = new Set(
    allocation.cash.filter(({ state }) => state === 'too_much_money').map(({ asset }) => assetKey(asset))
  )

  const open: OpenEvent[] = []
  const undecided: OpenEvent[] = []
  const groups = new Set<string>()
  for (const event of events) {
    const remaining = remainingOf(event, byEvent.get(event.id) ?? [])
    const holding = eventHolding(event)
    const concerned =
      (holding !== undefined && wasAssigned(holding, event)) ||
      ((event.netAmount ?? 0) < 0 &&
        shortOfCash.has(assetKey(eventCash(event, segmented))) &&
        wasAssigned(eventCash(event, segmented), event))
    // The rest of a group is worth a look even when this event is already dealt with
    if (event.groupId && (concerned || remaining.started)) groups.add(`${event.source}|${event.groupId}`)
    if (isDecided(remaining)) continue
    if (concerned || remaining.started) open.push({ event, ...remaining })
    else undecided.push({ event, ...remaining })
  }
  for (const item of undecided) {
    if (item.event.groupId && groups.has(`${item.event.source}|${item.event.groupId}`)) open.push(item)
  }
  return open.sort((a, b) => a.event.occurredAt.localeCompare(b.event.occurredAt) || (a.event.id < b.event.id ? -1 : 1))
}

/** Whether an entry already counted when the event happened. Holdings assigned later already include the event. */
function countsBefore(entry: DbStrategyEntry, event: EffectiveEvent): boolean {
  const date = newYorkDate(event.occurredAt)
  if (entry.date !== date) return entry.date < date
  if (event.occurredAt.length === 10) return false
  return Date.parse(entry.at ?? entry.createdAt) < Date.parse(event.occurredAt)
}

export interface StrategyFlow {
  entry: DbStrategyEntry
  /** Null is everything unassigned */
  strategyId: string | null
  /** `internal` flows add up to zero over the portfolio; `external` money entered or left it */
  scope: 'internal' | 'external'
  /** Positive when it came in. Absent when the value of moved units was not known. */
  amount?: number
  currency?: string
}

/**
 * Money in and out of each strategy. A trade or dividend inside a strategy is
 * not a flow. Moving its proceeds elsewhere is: out of one, into the other,
 * and nothing for the portfolio.
 */
export function strategyFlows(entries: DbStrategyEntry[]): StrategyFlow[] {
  return entries.flatMap((entry): StrategyFlow[] => {
    if (entry.deletedAt) return []
    const { amount, currency } = worthOf(entry)
    if (entry.kind === 'event') {
      if (!entry.event || !EXTERNAL_TYPES.has(entry.event.type)) return []
      return [{ entry, strategyId: entry.to?.strategyId ?? null, scope: 'external', amount, currency }]
    }
    const from = entry.from?.strategyId ?? null
    const to = entry.to?.strategyId ?? null
    if (entry.kind !== 'move' || from === to) return []
    return [
      { entry, strategyId: from, scope: 'internal', amount: amount === undefined ? undefined : -amount, currency },
      { entry, strategyId: to, scope: 'internal', amount, currency },
    ]
  })
}

function worthOf(entry: DbStrategyEntry): { amount?: number; currency?: string } {
  if (entry.measure === 'units') return entry.value ?? {}
  return {
    amount: entry.quantity,
    currency: entry.currency ?? (entry.asset.kind === 'cash' ? entry.asset.currency : undefined),
  }
}

export interface StrategyIncome {
  strategyId: string
  currency: string
  /** Dividends and interest after tax */
  received: number
  /** The part moved out of the strategy when it was recorded */
  paidOut: number
  retained: number
}

export function strategyIncome(entries: DbStrategyEntry[]): StrategyIncome[] {
  const active = entries.filter(({ deletedAt, event }) => !deletedAt && event && INCOME_TYPES.has(event.type))
  const receivers = new Map(
    active.flatMap(({ kind, groupId, to }) => (kind === 'event' && to ? [[groupId, to.strategyId] as const] : []))
  )
  const rows = new Map<string, StrategyIncome>()
  for (const entry of active) {
    const strategyId = receivers.get(entry.groupId)
    const { amount, currency } = worthOf(entry)
    if (!strategyId || amount === undefined || !currency) continue
    const key = `${strategyId}|${currency}`
    const row = rows.get(key) ?? { strategyId, currency, received: 0, paidOut: 0, retained: 0 }
    if (entry.kind === 'event') row.received = tidy(row.received + amount)
    // A tax can also be covered from outside the strategy, which is the opposite of paying out
    else row.paidOut = tidy(row.paidOut + (entry.from?.strategyId === strategyId ? amount : -amount))
    row.retained = tidy(row.received - row.paidOut)
    rows.set(key, row)
  }
  return [...rows.values()]
}
