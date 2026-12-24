/**
 * Saves what the user decides about strategies. Every change is checked first,
 * so no strategy can hold more than it was given, and no more can be assigned
 * than is held. The rules are in docs/portfolio-strategies.md.
 */
import type { LokfiDatabase } from '../../db/db'
import type {
  AssetRef,
  DbStrategy,
  DbStrategyEntry,
  DbStrategyOutsideBalance,
  StrategyPlace,
} from '../../db/strategyRecords'
import { type EffectiveEvent, loadPortfolioEvents } from '../events/portfolioEvents'
import { newYorkDate } from '../tradingCalendar'
import { type PortfolioSnapshot, allocatePortfolio, entriesAt, snapshotNow, snapshotOfObservation } from './allocation'
import { AMOUNT_TOLERANCE, UNIT_TOLERANCE, assetKey, placeKey, replayEntries, tidy } from './ledger'
import { entriesByEvent, eventCash, eventHolding, eventRef, remainingOf, segmentedSources } from './strategyEvents'

/** A change that cannot be saved. The message is written for the user. */
export class StrategyError extends Error {}

export interface StrategyData {
  strategies: DbStrategy[]
  /** Includes undone entries, which carry `deletedAt` */
  entries: DbStrategyEntry[]
  outside: DbStrategyOutsideBalance[]
}

export async function loadStrategyData(db: LokfiDatabase): Promise<StrategyData> {
  const [strategies, entries, outside] = await Promise.all([
    db.strategies.toArray(),
    db.strategyEntries.toArray(),
    db.strategyOutsideBalances.toArray(),
  ])
  strategies.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  return { strategies, entries, outside }
}

/** The split of the portfolio when an observation was captured, with everything known about it since */
export async function allocateObservation(db: LokfiDatabase, observationId: string) {
  return db.transaction('r', [db.strategyEntries, ...observationTables(db)], async () => {
    const observation = await db.portfolioObservations.get(observationId)
    if (!observation || observation.status === 'legacy') return null
    const entries = entriesAt(await db.strategyEntries.toArray(), observation)
    return allocatePortfolio(await readSnapshot(db, observationId), entries)
  })
}

const observationTables = (db: LokfiDatabase) => [
  db.portfolioObservations,
  db.portfolioObservationPositions,
  db.portfolioObservationCash,
]

async function readSnapshot(db: LokfiDatabase, observationId: string): Promise<PortfolioSnapshot> {
  const [positions, cash] = await Promise.all([
    db.portfolioObservationPositions.where('observationId').equals(observationId).toArray(),
    db.portfolioObservationCash.where('observationId').equals(observationId).toArray(),
  ])
  return snapshotOfObservation(positions, cash)
}

/** Everything a check reads, so that it sees one state of the database */
const inTransaction = <T>(db: LokfiDatabase, change: () => Promise<T>) =>
  db.transaction(
    'rw',
    [
      db.strategies,
      db.strategyEntries,
      db.brokeragePositions,
      db.brokerageAccounts,
      db.brokerageTransactions,
      db.brokerageFundDetails,
      db.portfolioEvents,
      db.portfolioEventLinks,
      db.portfolioEventOverrides,
      ...observationTables(db),
    ],
    change
  )

export const today = () => newYorkDate(new Date().toISOString())

// ── Strategies ──────────────────────────────────────────────────────────────

/** Create a strategy, or change the name and note of one. */
export async function saveStrategy(
  db: LokfiDatabase,
  { id, name, note }: { id?: string; name: string; note?: string }
): Promise<string> {
  const trimmed = name.trim()
  if (!trimmed) throw new StrategyError('Enter a name for the strategy.')
  return db.transaction('rw', db.strategies, async () => {
    const all = await db.strategies.toArray()
    const same = (s: DbStrategy) => s.id !== id && !s.closedOn && s.name.toLowerCase() === trimmed.toLowerCase()
    if (all.some(same)) throw new StrategyError(`You already have a strategy called ${trimmed}.`)
    const now = new Date().toISOString()
    const existing = all.find((strategy) => strategy.id === id)
    const { note: _, ...rest } = existing ?? { id: crypto.randomUUID(), createdAt: now }
    const saved = { ...rest, name: trimmed, ...(note?.trim() ? { note: note.trim() } : {}), updatedAt: now }
    await db.strategies.put(saved)
    return saved.id
  })
}

/** Everything the strategy holds becomes unassigned from today. Its history stays. */
export async function closeStrategy(db: LokfiDatabase, id: string): Promise<void> {
  await inTransaction(db, async () => {
    const balances = replayEntries(await db.strategyEntries.toArray()).balances.filter(
      ({ place }) => place.strategyId === id
    )
    const date = today()
    const entries = newGroup(
      balances.map(({ asset, measure, currency, place, quantity }) => ({
        kind: 'move',
        date,
        asset,
        measure,
        currency,
        quantity,
        from: place,
      }))
    )
    await saveEntries(db, entries, 'reducing')
    await db.strategies.update(id, { closedOn: date, updatedAt: new Date().toISOString() })
  })
}

export async function reopenStrategy(db: LokfiDatabase, id: string): Promise<void> {
  const strategy = await db.strategies.get(id)
  if (!strategy) return
  const { closedOn: _, ...open } = strategy
  await db.strategies.put({ ...open, updatedAt: new Date().toISOString() })
}

// ── Moving units and cash ───────────────────────────────────────────────────

export interface MoveInput {
  asset: AssetRef
  measure: DbStrategyEntry['measure']
  /** Always positive; a short holding is moved as short */
  quantity: number
  from?: StrategyPlace
  to?: StrategyPlace
  date: string
  note?: string
}

/** Assign, take back or transfer. The portfolio total stays the same. */
export async function recordMove(db: LokfiDatabase, input: MoveInput): Promise<void> {
  const { asset, measure, from, to, date } = input
  if (!(input.quantity > 0) || !Number.isFinite(input.quantity)) {
    throw new StrategyError('Enter a number above zero.')
  }
  checkDate(date)
  if ((from ? placeKey(from) : '') === (to ? placeKey(to) : '')) {
    throw new StrategyError('Choose two different places.')
  }
  await inTransaction(db, async () => {
    const entries = await db.strategyEntries.toArray()
    const history = await loadHistory(db)
    const snapshots = await history.around(date)
    const rows = snapshots.flatMap(({ holdings }) =>
      holdings.filter((holding) => assetKey(holding.asset) === assetKey(asset))
    )
    const known = entries.filter((entry) => entry.date <= date)
    const source =
      from &&
      replayEntries(known).balances.find(
        (b) => b.measure === measure && assetKey(b.asset) === assetKey(asset) && placeKey(b.place) === placeKey(from)
      )
    let sign = 1
    if (measure === 'units') {
      sign = Math.sign((from ? source?.quantity : rows.find((row) => row.quantity !== 0)?.quantity) ?? 1) || 1
    } else if (asset.kind === 'holding' && !rows.some(({ value }) => (value ?? 0) > 0) && !from) {
      throw new StrategyError('A fixed amount needs a holding with a known value above zero. Assign units instead.')
    }
    const priced = rows.filter((row) => row.value !== undefined && row.quantity !== 0).at(-1)
    const quantity = tidy(sign * input.quantity)
    const note = input.note?.trim()
    await saveEntries(
      db,
      newGroup([
        {
          kind: 'move',
          date,
          asset,
          measure,
          currency: asset.kind === 'cash' ? asset.currency : (source?.currency ?? rows[0]?.currency),
          quantity,
          from,
          to,
          value:
            measure === 'units' && priced
              ? { amount: tidy(((priced.value as number) / priced.quantity) * quantity), currency: priced.currency }
              : undefined,
          note: note || undefined,
        },
      ]),
      from ? 'reducing' : 'assigning',
      history
    )
  })
}

/** Multiply all assigned units of a holding, for a share split or a reverse split. */
export async function recordSplit(
  db: LokfiDatabase,
  { asset, newUnits, oldUnits, date }: { asset: AssetRef; newUnits: number; oldUnits: number; date: string },
  event?: EffectiveEvent
): Promise<void> {
  const ratio = newUnits / oldUnits
  if (!(ratio > 0) || !Number.isFinite(ratio) || ratio === 1) {
    throw new StrategyError('Enter how many new units replaced how many old ones, such as 2 for 1.')
  }
  checkDate(date)
  await inTransaction(db, async () => {
    await saveEntries(
      db,
      newGroup([
        { kind: 'split', date, asset, measure: 'units', quantity: 0, ratio },
        // The units the event added are covered by the split
        ...(event ? await undecidedParts(db, event) : []),
      ]),
      'assigning'
    )
  })
}

// ── Events ──────────────────────────────────────────────────────────────────

export interface EventAssignment {
  strategyId: string
  /** Part of the units, always positive. Everything that is left when absent. */
  units?: number
  /** Where the cash comes from or goes to. Null is unassigned cash. */
  cash: StrategyPlace | null
}

/**
 * Record that an event was for a strategy. If its cash comes from or goes to
 * another place, that is a separate transfer, so both strategies show it.
 */
export async function assignEvent(db: LokfiDatabase, event: EffectiveEvent, input: EventAssignment): Promise<void> {
  await inTransaction(db, async () => {
    const { holding, cash, postings, unitsLeft = 0 } = await openParts(db, event)
    const all = Math.abs(unitsLeft)
    if (input.units !== undefined && !(input.units > 0 && input.units <= all + UNIT_TOLERANCE)) {
      throw new StrategyError(`Enter a number of units up to ${all}.`)
    }
    const units = input.units === undefined ? unitsLeft : Math.sign(unitsLeft) * Math.min(input.units, all)
    const shareOf = (amount: number) => {
      if (units === unitsLeft) return amount
      const share = tidy((amount * units) / unitsLeft)
      return cash.kind === 'cash' ? Math.round(share * 100) / 100 : share
    }

    const link = { event: eventRef(event) }
    const own: StrategyPlace = { strategyId: input.strategyId }
    const place = input.cash
    const inside = place?.strategyId === input.strategyId
    const other = place ?? undefined

    const entries: NewEntry[] = []
    if (units !== 0 && holding) {
      entries.push({
        ...link,
        ...datesOf(event.occurredAt),
        kind: 'event',
        asset: holding,
        measure: 'units',
        currency: event.currency,
        quantity: tidy(units),
        to: own,
        value: inKindValue(event, units),
      })
    }
    // Cash counts from the day it was booked, which can differ from the trade and span several days
    for (const { at, amount: left } of postings) {
      const amount = shareOf(left)
      if (amount === 0) continue
      const cashEntry = {
        ...link,
        ...datesOf(at),
        asset: cash,
        measure: cash.kind === 'cash' ? ('amount' as const) : ('units' as const),
        currency: event.currency,
      }
      const transfer = { ...cashEntry, kind: 'move' as const, quantity: Math.abs(amount) }
      if (amount < 0 && !inside) entries.push({ ...transfer, from: other, to: own })
      entries.push({ ...cashEntry, kind: 'event', quantity: amount, to: inside ? (place as StrategyPlace) : own })
      if (amount > 0 && !inside) entries.push({ ...transfer, from: own, to: other })
    }
    if (entries.length === 0) {
      throw new StrategyError('Neither units nor an amount are known for this event. Add them in the Review tab first.')
    }
    await saveEntries(db, newGroup(entries), 'event')
  })
}

/** What units received or sent without cash were worth */
function inKindValue(event: EffectiveEvent, units: number): DbStrategyEntry['value'] {
  if (!event.inKindValue || !event.quantity) return undefined
  return { amount: tidy((event.inKindValue / Math.abs(event.quantity)) * units), currency: event.currency }
}

/** Record that the rest of an event was for no strategy. */
export async function leaveEventUnassigned(db: LokfiDatabase, event: EffectiveEvent): Promise<void> {
  await inTransaction(db, async () => saveEntries(db, newGroup(await undecidedParts(db, event)), 'event'))
}

async function openParts(db: LokfiDatabase, event: EffectiveEvent) {
  const [{ events }, entries, accounts] = await Promise.all([
    loadPortfolioEvents(db),
    db.strategyEntries.toArray(),
    db.brokerageAccounts.toArray(),
  ])
  const segmented = segmentedSources(snapshotNow([], accounts).cash.map(({ asset }) => asset))
  const holding = eventHolding(event)
  const used = entriesByEvent(events, entries).get(event.id) ?? []
  const remaining = remainingOf(event, used)
  const usedCash = used.filter(
    ({ kind, asset }) => kind === 'event' && !(holding && assetKey(asset) === assetKey(holding))
  )
  return {
    holding,
    cash: eventCash(event, segmented),
    postings: openPostings(event, usedCash, remaining.cashLeft ?? 0),
    ...remaining,
  }
}

/** What is left of the cash on each day the broker booked it */
function openPostings(event: EffectiveEvent, used: DbStrategyEntry[], cashLeft: number) {
  const left = new Map<string, number>()
  for (const { at, amount } of event.cashMoves ?? []) left.set(at, tidy((left.get(at) ?? 0) + amount))
  const days = [...left.keys()].sort()
  const lastDay = days.at(-1) ?? event.occurredAt
  for (const { at, date, quantity } of used) {
    const day = at ?? date
    // Assigned before the broker booked it like this, so its days cannot be matched any more
    if (!left.has(day)) return [{ at: lastDay, amount: cashLeft }]
    left.set(day, tidy((left.get(day) as number) - quantity))
  }
  const postings = days.map((at) => ({ at, amount: left.get(at) as number }))
  const total = postings.reduce((sum, { amount }) => sum + amount, 0)
  return Math.abs(total - cashLeft) <= AMOUNT_TOLERANCE ? postings : [{ at: lastDay, amount: cashLeft }]
}

async function undecidedParts(db: LokfiDatabase, event: EffectiveEvent): Promise<NewEntry[]> {
  const { holding, cash, postings, unitsLeft = 0, cashLeft = 0 } = await openParts(db, event)
  const base = {
    kind: 'event' as const,
    ...datesOf(event.occurredAt),
    currency: event.currency,
    event: eventRef(event),
  }
  const cashParts = (cashLeft === 0 ? [{ at: event.occurredAt, amount: 0 }] : postings).map(
    ({ at, amount }): NewEntry => ({
      kind: 'event',
      ...datesOf(at),
      asset: cash,
      measure: cash.kind === 'cash' ? 'amount' : 'units',
      currency: event.currency,
      quantity: amount,
      event: base.event,
    })
  )
  // Without known figures, the entry only remembers the decision
  if (!holding || unitsLeft === 0) return cashParts
  const unitPart: NewEntry = { ...base, asset: holding, measure: 'units', quantity: unitsLeft }
  return cashLeft === 0 ? [unitPart] : [unitPart, ...cashParts]
}

const datesOf = (at: string) => ({ date: newYorkDate(at), ...(at.length > 10 ? { at } : {}) })

// ── Undo ────────────────────────────────────────────────────────────────────

/** Undo one action. Its entries stay in the database, marked as undone. */
export async function undoEntries(db: LokfiDatabase, groupId: string): Promise<void> {
  await inTransaction(db, async () => {
    const before = await db.strategyEntries.toArray()
    const group = before.filter((entry) => entry.groupId === groupId && !entry.deletedAt)
    const after = before.filter((entry) => !group.includes(entry))
    const { problem, balances } = replayEntries(after)
    if (problem) throw new StrategyError('A later change builds on this one. Undo the later one first.')
    if (group.every(({ kind }) => kind !== 'event')) await checkHeld(db, before, after, group, await loadHistory(db))

    const now = new Date().toISOString()
    await db.strategyEntries.bulkPut(group.map((entry) => ({ ...entry, deletedAt: now, updatedAt: now })))
    const inUse = new Set(balances.map(({ place }) => place.strategyId))
    for (const { id, closedOn } of await db.strategies.toArray()) {
      if (closedOn && inUse.has(id)) await reopenStrategy(db, id)
    }
  })
}

// ── Saving and checking ─────────────────────────────────────────────────────

type NewEntry = Omit<DbStrategyEntry, 'id' | 'groupId' | 'seq' | 'createdAt' | 'updatedAt'>

function newGroup(entries: NewEntry[]): DbStrategyEntry[] {
  const groupId = crypto.randomUUID()
  const now = new Date().toISOString()
  return entries.map((entry, seq) => {
    const known = Object.entries(entry).filter(([, value]) => value !== undefined)
    return {
      id: crypto.randomUUID(),
      groupId,
      seq,
      ...(Object.fromEntries(known) as unknown as NewEntry),
      createdAt: now,
      updatedAt: now,
    }
  })
}

function checkDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new StrategyError('Choose a date.')
  if (date > today()) throw new StrategyError(`Choose a date up to today in New York (${today()}).`)
}

/**
 * `assigning` can use up more than is held, so it is compared with the
 * portfolio. `event` is not: the event itself shows that the units were there.
 */
async function saveEntries(
  db: LokfiDatabase,
  added: DbStrategyEntry[],
  effect: 'assigning' | 'reducing' | 'event',
  history?: History
): Promise<void> {
  const [strategies, before] = await Promise.all([db.strategies.toArray(), db.strategyEntries.toArray()])
  const byId = new Map(strategies.map((strategy) => [strategy.id, strategy]))
  for (const place of added.flatMap(({ from, to }) => [from, to])) {
    if (!place) continue
    const strategy = byId.get(place.strategyId)
    if (!strategy) throw new StrategyError('This strategy no longer exists.')
    if (strategy.closedOn) throw new StrategyError(`${strategy.name} is closed. Reopen it first.`)
  }

  const after = [...before, ...added]
  const { problem } = replayEntries(after)
  if (problem) {
    const { entry, place, held } = problem
    const name = byId.get(place.strategyId)?.name ?? 'The strategy'
    const what = describeAsset(entry.asset)
    throw new StrategyError(
      added.includes(entry)
        ? `${name} had ${held === 0 ? 'none' : `only ${Math.abs(held)}`} of ${what} in this place on ${entry.date}.`
        : `This would leave ${name} without enough ${what} for its change on ${entry.date}.`
    )
  }
  if (effect === 'assigning') await checkHeld(db, before, after, added, history ?? (await loadHistory(db)))
  await db.strategyEntries.bulkAdd(added)
}

export const describeAsset = (asset: AssetRef) =>
  asset.kind === 'cash'
    ? `${asset.currency} cash`
    : (asset.identifier ?? asset.securityKey.slice(asset.securityKey.indexOf(':') + 1))

interface History {
  now: PortfolioSnapshot
  /** Records from that date, or else the last before and the first after it */
  around(date: string): Promise<PortfolioSnapshot[]>
}

async function loadHistory(db: LokfiDatabase): Promise<History> {
  const [positions, accounts, observations] = await Promise.all([
    db.brokeragePositions.toArray(),
    db.brokerageAccounts.toArray(),
    db.portfolioObservations.where('status').equals('complete').toArray(),
  ])
  const now = snapshotNow(positions, accounts)
  const dated = observations
    .map(({ id, capturedAt, valuationDate }) => ({
      id,
      at: capturedAt ?? '',
      date: newYorkDate(capturedAt ?? valuationDate),
    }))
    .sort((a, b) => a.at.localeCompare(b.at))
  return {
    now,
    async around(date) {
      if (date >= today()) return [now]
      if (dated.length === 0 || date < dated[0].date) {
        throw new StrategyError(
          `Lokfi has no record of what you held on ${date}. The earliest date you can use is ${dated[0]?.date ?? today()}.`
        )
      }
      const same = dated.filter((observation) => observation.date === date)
      if (same.length > 0) return Promise.all(same.map(({ id }) => readSnapshot(db, id)))
      const previous = dated.filter((observation) => observation.date < date).at(-1)
      const next = dated.find((observation) => observation.date > date)
      return Promise.all([
        ...(previous ? [readSnapshot(db, previous.id)] : []),
        next ? readSnapshot(db, next.id) : Promise.resolve(now),
      ])
    },
  }
}

/**
 * Refuse a change that assigns more than was held, on its own date or on any
 * later date with changes, up to now. A sale the user has not assigned yet
 * explains a later shortage, so it does not count against the change.
 */
async function checkHeld(
  db: LokfiDatabase,
  before: DbStrategyEntry[],
  after: DbStrategyEntry[],
  changed: DbStrategyEntry[],
  history: History
): Promise<void> {
  if (changed.length === 0) return
  const { events } = await loadPortfolioEvents(db)
  const byEvent = entriesByEvent(events, after)
  const segmented = segmentedSources(history.now.cash.map(({ asset }) => asset))

  for (const change of new Map(changed.map((entry) => [assetKey(entry.asset), entry])).values()) {
    const { asset, date: start } = change
    const key = assetKey(asset)
    const later = after.filter((entry) => !entry.deletedAt && assetKey(entry.asset) === key && entry.date > start)
    // Around a split, the broker can show the new units a day earlier or later
    const dates = new Set([...(change.kind === 'split' ? [] : [start]), ...later.map(({ date }) => date), today()])
    for (const date of [...dates].sort()) {
      const upTo = (entries: DbStrategyEntry[]) =>
        entries.filter((entry) => entry.date <= date && assetKey(entry.asset) === key)
      const explained = events.reduce((sum, event) => {
        const on = newYorkDate(event.occurredAt)
        if (on < start || on > date || date === start) return sum
        const { unitsLeft = 0, cashLeft = 0 } = remainingOf(event, byEvent.get(event.id) ?? [])
        const holding = eventHolding(event)
        if (holding && assetKey(holding) === key) return sum + unitsLeft
        return assetKey(eventCash(event, segmented)) === key ? sum + cashLeft : sum
      }, 0)

      const snapshots = date === today() ? [history.now] : await history.around(date)
      const shortages = snapshots.map((snapshot) => {
        const now = shortageOf(snapshot, upTo(after), asset)
        const old = shortageOf(snapshot, upTo(before), asset)
        // Only what reduced the holding explains that more is assigned than is left
        const gone = Math.max(0, -explained * (Math.sign(now.assigned) || 1))
        return {
          units: now.units - old.units - gone,
          // The price can fall after a fixed amount was set aside, so that is only checked on its own date
          money: asset.kind === 'holding' && date !== start ? 0 : now.money - old.money - gone,
          unknown: now.unknown && date === start,
          now,
        }
      })
      const fits = shortages.some((s) => s.units <= UNIT_TOLERANCE && s.money <= AMOUNT_TOLERANCE && !s.unknown)
      if (fits) continue
      const what = describeAsset(asset)
      if (shortages.every(({ unknown }) => unknown)) {
        throw new StrategyError(
          `Your broker gave no ${asset.kind === 'cash' ? 'balance' : 'price'} for ${what} on ${date}.`
        )
      }
      if (asset.kind === 'holding' && shortages.some((s) => s.units <= UNIT_TOLERANCE)) {
        throw new StrategyError(
          `${what} was not worth enough on ${date} for this and the fixed amounts already set aside from it.`
        )
      }
      const most = Math.max(...shortages.map(({ now }) => now.held))
      throw new StrategyError(
        asset.kind === 'cash'
          ? `That is more ${what} than you had on ${date}. Together, your strategies can hold up to ${most.toFixed(2)}.`
          : `That is more ${what} than you held on ${date}, which was ${tidy(most)} units. Part of it may already belong to a strategy.`
      )
    }
  }
}

function shortageOf(snapshot: PortfolioSnapshot, entries: DbStrategyEntry[], asset: AssetRef) {
  const key = assetKey(asset)
  const { holdings, cash } = allocatePortfolio(snapshot, entries)
  const row = cash.find((item) => assetKey(item.asset) === key)
  if (row) {
    const held = Math.max(0, row.balance ?? 0)
    return {
      units: 0,
      money: Math.max(0, row.assigned - held),
      unknown: row.state === 'unknown',
      held,
      assigned: row.assigned,
    }
  }
  const holding = holdings.find((item) => assetKey(item.asset) === key)
  if (!holding) return { units: 0, money: 0, unknown: false, held: 0, assigned: 0 }
  const assigned = holding.quantity - holding.unassignedUnits
  const overlap = assigned * holding.quantity > 0 ? Math.abs(holding.quantity) : 0
  const hasAmounts = holding.parts.some(({ amount }) => amount !== 0)
  return {
    units: Math.max(0, Math.abs(assigned) - overlap),
    money: hasAmounts ? Math.max(0, -(holding.unassignedValue ?? 0)) : 0,
    unknown: holding.state === 'unknown',
    held: Math.abs(holding.quantity),
    assigned,
  }
}

// ── Money outside Lokfi ─────────────────────────────────────────────────────

/** Save the balance of an outside account as of a date. Earlier balances are kept. */
export async function saveOutsideBalance(
  db: LokfiDatabase,
  input: Pick<DbStrategyOutsideBalance, 'strategyId' | 'name' | 'currency' | 'amount' | 'asOf'> & { accountId?: string }
): Promise<void> {
  const name = input.name.trim()
  const currency = input.currency.trim().toUpperCase()
  if (!name) throw new StrategyError('Enter a name for the account.')
  if (!/^[A-Z]{3}$/.test(currency)) throw new StrategyError('Enter a currency code with three letters, such as SGD.')
  if (!Number.isFinite(input.amount) || input.amount < 0) throw new StrategyError('Enter a balance of zero or more.')
  checkDate(input.asOf)
  const now = new Date().toISOString()
  await db.strategyOutsideBalances.add({
    id: crypto.randomUUID(),
    accountId: input.accountId ?? crypto.randomUUID(),
    strategyId: input.strategyId,
    name,
    currency,
    amount: input.amount,
    asOf: input.asOf,
    createdAt: now,
    updatedAt: now,
  })
}

export async function removeOutsideAccount(db: LokfiDatabase, accountId: string): Promise<void> {
  const now = new Date().toISOString()
  await db.strategyOutsideBalances
    .filter((row) => row.accountId === accountId && !row.deletedAt)
    .modify({ deletedAt: now, updatedAt: now })
}

/** The latest balance of each outside account up to a date */
export function outsideBalancesAt(rows: DbStrategyOutsideBalance[], date: string): DbStrategyOutsideBalance[] {
  const latest = new Map<string, DbStrategyOutsideBalance>()
  for (const row of rows) {
    if (row.deletedAt || row.asOf > date) continue
    const other = latest.get(row.accountId)
    const newer = !other || row.asOf > other.asOf || (row.asOf === other.asOf && row.createdAt > other.createdAt)
    if (newer) latest.set(row.accountId, row)
  }
  return [...latest.values()].sort((a, b) => a.name.localeCompare(b.name))
}
