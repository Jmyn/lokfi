/**
 * Turns the stored records of one broker into economic events.
 *
 * A pure function of the records and the user's decisions, so the same input
 * always gives the same events with the same IDs. The matching rules are in
 * docs/portfolio-events.md.
 */
import type { BrokerageFundDetail, BrokerageTransaction, SecurityType } from '@lokfi/brokerage-core'
import type {
  DbPortfolioEvent,
  DbPortfolioEventLink,
  DbPortfolioEventOverride,
  EntryRepeats,
  EventReview,
  PortfolioEventType,
  RecordRef,
} from '../../db/portfolioHistory'
import { parseOcc, tradeDate } from '../exportPortfolioActivity'
import { recordFinder, refId } from './eventRecords'

/** Increase when the rules change, so stored events are rebuilt */
export const EVENT_RULES_VERSION = 7

export interface EventInput {
  transactions: BrokerageTransaction[]
  fundDetails: BrokerageFundDetail[]
  overrides: DbPortfolioEventOverride[]
  /** Cash the broker reported in complete snapshots, which can show how often a repeated entry counts */
  balances?: LedgerBalance[]
}

/** Cash of the segment that a broker's ledger covers */
export interface LedgerBalance {
  source: string
  currency: string
  /** Trading date of the snapshot */
  date: string
  amount: number
}

export interface NormalizedEvents {
  events: DbPortfolioEvent[]
  links: DbPortfolioEventLink[]
}

/** A fill and its cash entry can be booked a day apart */
const MATCH_DAYS = 1
/** Within this range an unmatched fill and cash entry may still be the same trade */
const POSSIBLE_MATCH_DAYS = 5
/** After this many days a missing cash entry is no longer just late */
const POSTING_DAYS = 3
/** Crypto.com stamps the entries of one trade or conversion at nearly the same time */
const SAME_MOMENT_MS = 5000
const CENT = 0.02
/** Only noise: the whole ledger has to agree with the balance to the cent */
const LEDGER_SUM_TOLERANCE = 0.005
const OPTION_MULTIPLIER = 100
const MAX_SPLIT_POSTINGS = 12
/** So many trades must agree before identical entries of a broker are no longer a question */
const MIN_REPEAT_EVIDENCE = 3

const OPTION_TYPES = new Set<SecurityType | undefined>(['OPT', 'FOP'])

const dayNumber = (date: string) => Date.parse(`${date.slice(0, 10)}T00:00:00Z`) / 86_400_000
const daysApart = (a: string, b: string) => Math.abs(dayNumber(a) - dayNumber(b))
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
/** Sums of cents pick up binary noise; far finer than any broker amount */
const tidy = (value: number) => Number(value.toFixed(10)) + 0

export const securityKeyOf = (symbol: string, secType: SecurityType = 'STK') =>
  `${secType}:${symbol.trim().toUpperCase()}`

/** Broker records that together form one event */
interface Draft {
  event: DbPortfolioEvent
  refs: Array<RecordRef & { repeats?: EntryRepeats }>
}

const fillRef = (t: BrokerageTransaction): RecordRef => ({ recordTable: 'brokerageTransactions', recordId: t.id })
const cashRef = (d: BrokerageFundDetail): RecordRef => ({ recordTable: 'brokerageFundDetails', recordId: d.id })

export function normalizeEvents({ transactions, fundDetails, overrides, balances = [] }: EventInput): NormalizedEvents {
  const fills = [...transactions].sort(byId)
  const details = [...fundDetails].sort(byId)
  const decisions = readDecisions(overrides, fills, details)
  const drafts = [...new Set([...fills, ...details].map((record) => record.source))].flatMap((source) => {
    const ofSource = <T extends { source: string }>(rows: T[]) => rows.filter((row) => row.source === source)
    return source === 'cdc'
      ? cryptoEvents(ofSource(fills), ofSource(details))
      : ledgerEvents(ofSource(fills), ofSource(details), decisions, ofSource(balances))
  })

  const events = drafts.map(({ event }) => withoutUndefined(event))
  const links = drafts.flatMap(({ event, refs }) =>
    [...new Map(refs.map((ref) => [refId(ref), ref])).values()].map((ref) => ({ eventId: event.id, ...ref }))
  )
  return { events, links }
}

function withoutUndefined<T extends object>(row: T): T {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)) as T
}

function flag(draft: Draft, review: EventReview): void {
  draft.event.review = [...(draft.event.review ?? []), review]
}

// ── The user's decisions ────────────────────────────────────────────────────

interface Decisions {
  sameTrade: Array<{ fillId: string; cashIds: string[] }>
  /** Pairs of fill and cash entry, `fillId|cashId` */
  separate: Set<string>
  /** Records in such a pair: asking next why they have no partner would repeat the question */
  settled: Set<string>
  countAll: Set<string>
  countOnce: Set<string>
  /** Events the user corrected or confirmed */
  answeredEvents: Set<string>
}

function readDecisions(
  overrides: DbPortfolioEventOverride[],
  fills: BrokerageTransaction[],
  details: BrokerageFundDetail[]
): Decisions {
  const find = recordFinder(fills, details)
  const decisions: Decisions = {
    sameTrade: [],
    separate: new Set(),
    settled: new Set(),
    countAll: new Set(),
    countOnce: new Set(),
    answeredEvents: new Set(overrides.map(({ eventId }) => eventId)),
  }
  for (const { decision, reviewed, records = [] } of overrides) {
    const countsOnce = !decision && reviewed?.includes('repeated_entry')
    if (!decision && !countsOnce) continue
    const found = records.map(find).filter((ref): ref is RecordRef => ref !== undefined)
    const fillId = found.find((ref) => ref.recordTable === 'brokerageTransactions')?.recordId
    const cashIds = found.filter((ref) => ref.recordTable === 'brokerageFundDetails').map((ref) => ref.recordId)
    if (countsOnce) for (const id of cashIds) decisions.countOnce.add(id)
    else if (decision === 'count_all') for (const id of cashIds) decisions.countAll.add(id)
    else if (fillId && cashIds.length > 0) {
      if (decision === 'same_trade') decisions.sameTrade.push({ fillId, cashIds })
      else {
        for (const cashId of cashIds) decisions.separate.add(`${fillId}|${cashId}`)
        for (const id of [fillId, ...cashIds]) decisions.settled.add(id)
      }
    }
  }
  return decisions
}

// ── Classification shared by all brokers ────────────────────────────────────

function eventType(detail: BrokerageFundDetail): PortfolioEventType {
  const { classifiedType, amount } = detail
  const rawType = detail.rawType.replaceAll('_', ' ')
  // Tiger also writes "Financing Tnterest"
  if (/[it]nterest/i.test(rawType)) return 'INTEREST'
  switch (classifiedType) {
    case 'TRADE':
      return detail.action ?? (amount < 0 ? 'BUY' : 'SELL')
    case 'DEPOSIT_WITHDRAWAL':
      return amount < 0 ? 'WITHDRAWAL' : 'DEPOSIT'
    case 'UNKNOWN':
      if (/assign/i.test(rawType)) return 'OPTION_ASSIGNMENT'
      if (/exercise/i.test(rawType)) return 'OPTION_EXERCISE'
      if (/expir|lapse/i.test(rawType)) return 'OPTION_EXPIRY'
      if (/split|merger|spin.?off|reorgani[sz]|rights|tender|delist/i.test(rawType)) return 'CORPORATE_ACTION'
      if (/rebate|subsidy/i.test(rawType)) return 'REBATE'
      if (/\b(fee|levy|duty|gst)\b/i.test(rawType)) return 'FEE'
      if (/\breward$/i.test(rawType)) return 'DIVIDEND'
      if (/^offchain (deposit|withdrawal)$/i.test(rawType)) return amount < 0 ? 'TRANSFER_OUT' : 'TRANSFER_IN'
      if (/^withdraw/i.test(rawType)) return amount < 0 ? 'WITHDRAWAL' : 'DEPOSIT'
      return 'UNKNOWN'
    default:
      return classifiedType
  }
}

const isOptionLifecycle = (type: PortfolioEventType) =>
  type === 'OPTION_ASSIGNMENT' || type === 'OPTION_EXERCISE' || type === 'OPTION_EXPIRY'

function feesAndTaxes(type: PortfolioEventType, amount: number): Pick<DbPortfolioEvent, 'fees' | 'taxes'> {
  if (type === 'FEE') return { fees: tidy(-amount) }
  if (type === 'DIVIDEND_TAX') return { taxes: tidy(-amount) }
  return {}
}

/**
 * Units per USD, only good enough to tell which legs of one day belong
 * together. Never used as a rate or shown.
 */
const ROUGH_USD_RATES: Record<string, number> = { USD: 1, SGD: 1.33, HKD: 7.8, CNH: 7, CNY: 7, AUD: 1.5, EUR: 0.92 }

interface Leg {
  draft: Draft
  unit: string
  /** Without sign */
  size: number
}

function isPlausible(from: Leg, to: Leg): boolean {
  const [a, b] = [ROUGH_USD_RATES[from.unit], ROUGH_USD_RATES[to.unit]]
  if (!a || !b) return true
  return Math.abs(to.size / from.size / (b / a) - 1) <= 0.2
}

/**
 * Received legs in the order of the paid ones, or undefined unless exactly one
 * way to pair them has plausible rates that agree for the same two currencies.
 */
function matchLegs(paid: Leg[], received: Leg[]): Leg[] | undefined {
  if (paid.length !== received.length || paid.length > 5) return undefined
  const found: Leg[][] = []
  const visit = (chosen: Leg[]) => {
    const from = paid[chosen.length]
    if (!from) {
      found.push(chosen)
      return
    }
    for (const to of received) {
      if (chosen.includes(to) || to.unit === from.unit || !isPlausible(from, to)) continue
      const agrees = chosen.every((other, i) => {
        if (other.unit !== to.unit || paid[i].unit !== from.unit) return true
        const [x, y] = [other.size / paid[i].size, to.size / from.size]
        return Math.max(x, y) <= Math.min(x, y) * 1.02
      })
      if (agrees) visit([...chosen, to])
    }
  }
  visit([])
  return found.length === 1 ? found[0] : undefined
}

/** Join the two sides of each conversion, or mark a side that has no clear partner. */
function pairConversions(drafts: Draft[], sameTime: (a: string, b: string) => boolean): void {
  const legs = drafts.filter(({ event }) => event.type === 'CURRENCY_EXCHANGE')
  const amountOf = ({ event }: Draft) => (event.securityKey ? event.quantity : event.netAmount) ?? 0
  const unitOf = ({ event }: Draft) => event.securityKey ?? event.currency
  const open = new Set(legs)

  for (const leg of legs) {
    if (!open.has(leg)) continue
    const together = [...open].filter((other) => sameTime(leg.event.occurredAt, other.event.occurredAt))
    const side = (sign: number) =>
      together
        .filter((d) => amountOf(d) * sign > 0)
        .map((draft): Leg => ({ draft, unit: unitOf(draft), size: Math.abs(amountOf(draft)) }))
        .sort((a, b) => b.size - a.size)
    const [paid, received] = [side(-1), side(1)]
    const rates = paid.map(({ size }, i) => (received[i]?.size ?? Number.NaN) / size)
    // Several conversions between the same currencies pair up by size, provided they agree on a rate.
    const sameCurrencies =
      new Set(paid.map(({ unit }) => unit)).size === 1 &&
      new Set(received.map(({ unit }) => unit)).size === 1 &&
      paid[0].unit !== received[0].unit &&
      paid.length === received.length &&
      Math.max(...rates) <= Math.min(...rates) * 1.02
    const partners =
      paid.length + received.length < together.length
        ? undefined
        : sameCurrencies
          ? received
          : matchLegs(paid, received)
    for (const draft of together) open.delete(draft)
    if (!partners || partners.length === 0) {
      for (const draft of together) flag(draft, { kind: 'unpaired_conversion' })
      continue
    }
    paid.forEach((from, i) => {
      const to = partners[i]
      const groupId = from.draft.event.id
      Object.assign(from.draft.event, { groupId, fxRate: to.size / from.size })
      Object.assign(to.draft.event, { groupId, fxRate: from.size / to.size })
    })
  }
}

// ── Brokers with a cash ledger (Tiger) ──────────────────────────────────────

/** Tiger's ledger covers the securities segment only */
export const LEDGER_SEGMENT = 'SEC'

export function segmentOf(secType: SecurityType | undefined): string {
  if (secType === 'FUT' || secType === 'FOP') return 'FUT'
  return secType === 'FUND' ? 'FUND' : LEDGER_SEGMENT
}

function multiplierOf(secType: SecurityType | undefined): number | undefined {
  if (secType === 'OPT' || secType === 'MLEG') return OPTION_MULTIPLIER
  // The contract size of a future is not in the record.
  return secType === 'FUT' || secType === 'FOP' ? undefined : 1
}

/** A trade entry of the ledger, or an identical one the broker returned as well */
interface Posting {
  detail: BrokerageFundDetail
  id: string
  action: 'BUY' | 'SELL'
  isRepeat: boolean
  day: number
  name?: string
}

/** What a fill should have moved in cash */
interface FillFacts {
  fill: BrokerageTransaction
  dates: string[]
  days: number[]
  names: Array<string | undefined>
  gross?: number
  /** Average fill prices are rounded, which matters more the more units there are */
  tolerance: number
}

/** Price of all units before fees, without sign. Missing if the contract size is not known. */
export function valueOfFill({ secType, quantity, price }: BrokerageTransaction): number | undefined {
  const multiplier = multiplierOf(secType)
  return multiplier === undefined ? undefined : quantity * multiplier * price
}

function fillFacts(fill: BrokerageTransaction): FillFacts {
  const multiplier = multiplierOf(fill.secType)
  const units = multiplier === undefined ? 0 : fill.quantity * multiplier
  const dates = [tradeDate(fill.executedAt, fill.currency, fill.secType), fill.executedAt.slice(0, 10)]
  return {
    fill,
    dates,
    days: dates.map(dayNumber),
    names: [compact(fill.symbol), compact(fill.identifier)],
    gross: valueOfFill(fill),
    tolerance: Math.max(CENT, units * 0.005),
  }
}

/**
 * The ledger says on which day cash was booked. An entry of the trade day has
 * no time of its own, so it takes the more exact time of the fill.
 */
function cashMoves({ fill, dates }: FillFacts, booked: Array<{ date: string; amount: number }>) {
  if (booked.every(({ date }) => dates.includes(date))) return undefined
  return booked.map(({ date, amount }) => ({ at: dates.includes(date) ? fill.executedAt : date, amount }))
}

const dayGap = ({ days }: FillFacts, { day }: Posting) => Math.min(...days.map((d) => Math.abs(d - day)))

/** Distance between a ledger amount and the fill, with or without the commission in it */
function amountGap({ fill, gross }: FillFacts, amount: number): number {
  if (gross === undefined) return Number.POSITIVE_INFINITY
  const withCommission = fill.action === 'BUY' ? gross + (fill.commission ?? 0) : gross - (fill.commission ?? 0)
  return Math.min(Math.abs(Math.abs(amount) - gross), Math.abs(Math.abs(amount) - withCommission))
}

function sameSide({ fill }: FillFacts, posting: Posting): boolean {
  return (
    fill.action === posting.action &&
    fill.currency === posting.detail.currency &&
    segmentOf(fill.secType) === LEDGER_SEGMENT
  )
}

const compact = (text: string | undefined) => text?.replace(/\s+/g, '').toUpperCase()

/** An option entry may name the underlying or the whole contract. */
const sameInstrument = ({ names }: FillFacts, { name }: Posting) => !!name && names.includes(name)

/** All rows if their amounts add up, or else the smallest group of at least two that does. */
function findSplit<T>(rows: T[], amountOf: (row: T) => number, target: number, tolerance: number): T[] | undefined {
  if (rows.length < 2) return undefined
  if (Math.abs(rows.reduce((sum, row) => sum + amountOf(row), 0) - target) <= tolerance) return rows
  if (rows.length > MAX_SPLIT_POSTINGS) return undefined
  let best: T[] | undefined
  for (let mask = 1; mask < 1 << rows.length; mask++) {
    const picked = rows.filter((_, i) => mask & (1 << i))
    if (picked.length < 2 || (best && picked.length >= best.length)) continue
    if (Math.abs(picked.reduce((sum, row) => sum + amountOf(row), 0) - target) <= tolerance) best = picked
  }
  return best
}

/** The repeats that fill the exact gap between a fill and the entries it already has */
function missingRepeats({ fill, gross, tolerance }: FillFacts, group: Posting[], repeats: Posting[]): Posting[] {
  if (gross === undefined || fill.secType === 'MLEG') return []
  const amountOf = (posting: Posting) => Math.abs(posting.detail.amount)
  const found = group.reduce((sum, posting) => sum + amountOf(posting), 0)
  const signedFee = (fill.action === 'BUY' ? 1 : -1) * (fill.commission ?? 0)
  for (const target of [gross, gross + signedFee]) {
    const gap = target - found
    if (gap <= tolerance) return []
    const one = repeats.find((posting) => Math.abs(amountOf(posting) - gap) <= tolerance)
    const picked = one ? [one] : findSplit(repeats, amountOf, gap, tolerance)
    if (picked) return picked
  }
  return []
}

/** Whether all repeats of an entry count or none, and what shows it */
interface RepeatVerdict {
  countAll: boolean
  reason: 'trades' | 'balance' | 'user'
}

/** What trading itself produces. Trades say nothing about how often a deposit or a dividend was paid. */
const FOLLOWS_TRADES = new Set<PortfolioEventType>(['BUY', 'SELL', 'FEE', 'REBATE', 'CURRENCY_EXCHANGE'])

/** With more combinations than this, some would fit a balance by chance */
const MAX_REPEAT_COMBINATIONS = 4096

/**
 * How often each repeat counts in every way to reach the target sum: true for
 * all of its repeats, false for none, and undefined if the ways differ.
 */
function certainRepeats(repeats: Array<{ amount: number; count: number }>, target: number): Array<boolean | undefined> {
  const none = repeats.map(() => undefined)
  if (repeats.reduce((total, { count }) => total * (count + 1), 1) > MAX_REPEAT_COMBINATIONS) return none
  const fitting: number[][] = []
  const visit = (chosen: number[], sum: number) => {
    const next = repeats[chosen.length]
    if (next) for (let n = 0; n <= next.count; n++) visit([...chosen, n], sum + n * next.amount)
    else if (Math.abs(sum - target) <= LEDGER_SUM_TOLERANCE) fitting.push(chosen)
  }
  visit([], 0)
  // The broker repeats entries for one reason, so a balance that only fits a mix shows that something else is off.
  const isAll = fitting.some((counts) => counts.every((n, i) => n === repeats[i].count))
  const isNone = fitting.some((counts) => counts.every((n) => n === 0))
  if (!isAll && !isNone) return none
  return repeats.map(({ count }, i) => {
    if (fitting.every((counts) => counts[i] === count)) return true
    return fitting.every((counts) => counts[i] === 0) ? false : undefined
  })
}

/**
 * If the whole ledger adds up to the broker's balance with all open repeats, they
 * are real, and if it does without them, they are copies. A sum says nothing about
 * an entry if other combinations reach it as well, so only entries that count the
 * same in all of them are settled. `openCount` is the number of repeats of an
 * entry that nothing has settled yet.
 */
function judgeByBalance(
  details: BrokerageFundDetail[],
  balances: LedgerBalance[],
  countOf: (detail: BrokerageFundDetail) => number,
  openCount: (detail: BrokerageFundDetail) => number
): Map<string, RepeatVerdict> {
  const found = new Map<string, Set<boolean>>()
  const ledger = details.filter(({ segType = LEDGER_SEGMENT }) => segType === LEDGER_SEGMENT)
  const inQuestion = new Set(ledger.filter((d) => openCount(d) > 0).map((d) => d.currency))
  /** Most snapshots ask the same */
  const checked = new Set<string>()
  for (const { currency, date, amount } of balances) {
    if (!inQuestion.has(currency)) continue
    const rows = ledger.filter((d) => d.currency === currency && d.businessDate.slice(0, 10) <= date)
    const open = rows.filter((d) => openCount(d) > 0)
    const missing = amount - rows.reduce((sum, d) => sum + d.amount * countOf(d), 0)
    const key = [missing.toFixed(4), ...open.map(({ id }) => id)].join('|')
    if (checked.has(key)) continue
    checked.add(key)
    const answers = certainRepeats(
      open.map((d) => ({ amount: d.amount, count: openCount(d) })),
      missing
    )
    open.forEach(({ id }, i) => {
      const answer = answers[i]
      if (answer !== undefined) found.set(id, (found.get(id) ?? new Set()).add(answer))
    })
  }
  return new Map(
    [...found].flatMap(([id, answers]) =>
      answers.size === 1 ? [[id, { countAll: answers.has(true), reason: 'balance' as const }] as const] : []
    )
  )
}

function ledgerEvents(
  fills: BrokerageTransaction[],
  details: BrokerageFundDetail[],
  decisions: Decisions,
  balances: LedgerBalance[]
): Draft[] {
  const facts = fills.map(fillFacts)
  /** Without the repeats of an entry that the user counts once: nothing may use those. */
  const repeatIdsOf = (detail: BrokerageFundDetail) =>
    decisions.countOnce.has(detail.id) ? [] : (detail.repeatIds ?? [])
  const postings = details
    .filter((detail) => detail.classifiedType === 'TRADE')
    .flatMap((detail) => {
      const action = detail.action ?? (detail.amount < 0 ? 'BUY' : 'SELL')
      const base = { detail, action, day: dayNumber(detail.businessDate), name: compact(detail.symbol) }
      const repeats = repeatIdsOf(detail).map((id): Posting => ({ ...base, id, isRepeat: true }))
      return [{ ...base, id: detail.id, isRepeat: false }, ...repeats]
    })

  // 1. Decide which ledger entries belong to which fill.
  const matched = new Map<string, Posting[]>()
  // Tiger closes an expired or assigned option with a trade at price 0, which moves no cash.
  const withoutCash = new Set(facts.filter(({ fill }) => fill.price === 0 && !fill.commission))
  const openFills = new Set(facts.filter((fact) => !withoutCash.has(fact)))
  const openPostings = new Set(postings)
  const match = (fact: FillFacts, group: Posting[]) => {
    matched.set(fact.fill.id, group)
    openFills.delete(fact)
    for (const posting of group) openPostings.delete(posting)
  }

  for (const { fillId, cashIds } of decisions.sameTrade) {
    const fact = facts.find((f) => f.fill.id === fillId)
    const group = postings.filter((p) => openPostings.has(p) && !p.isRepeat && cashIds.includes(p.id))
    if (fact && openFills.has(fact) && group.length > 0) match(fact, group)
  }

  const isSeparate = (fact: FillFacts, posting: Posting) =>
    decisions.separate.has(`${fact.fill.id}|${posting.detail.id}`)
  const mayMatch = (fact: FillFacts, posting: Posting, days: number) =>
    sameSide(fact, posting) &&
    sameInstrument(fact, posting) &&
    dayGap(fact, posting) <= days &&
    !isSeparate(fact, posting)

  // One entry per fill, closest first. Equal trades pair off one to one.
  const isCombination = ({ fill }: FillFacts) => fill.secType === 'MLEG'
  const pairs = [...openFills].flatMap((fact) =>
    postings
      .filter((posting) => !isCombination(fact) && mayMatch(fact, posting, MATCH_DAYS))
      .map((posting) => ({
        fact,
        posting,
        days: dayGap(fact, posting),
        gap: amountGap(fact, posting.detail.amount),
      }))
      .filter(({ gap }) => gap <= fact.tolerance)
  )
  pairs.sort(
    (a, b) =>
      a.days - b.days ||
      a.gap - b.gap ||
      Number(a.posting.isRepeat) - Number(b.posting.isRepeat) ||
      byId(a.fact.fill, b.fact.fill) ||
      byId(a.posting, b.posting)
  )
  for (const { fact, posting } of pairs) {
    if (openFills.has(fact) && openPostings.has(posting)) match(fact, [posting])
  }

  // Several entries for one fill.
  for (const fact of [...openFills]) {
    const { gross, tolerance, fill } = fact
    if (gross === undefined) continue
    if (isCombination(fact)) {
      // The ledger has one entry for each leg, bought or sold, which together make the net price.
      const legs = [...openPostings].filter(
        (p) =>
          sameInstrument(fact, p) &&
          p.detail.currency === fill.currency &&
          dayGap(fact, p) <= MATCH_DAYS &&
          !isSeparate(fact, p)
      )
      const split = findSplit(legs, (p) => p.detail.amount, fill.action === 'BUY' ? -gross : gross, tolerance)
      if (split) match(fact, split)
      continue
    }
    const candidates = [...openPostings].filter((p) => mayMatch(fact, p, MATCH_DAYS))
    const amountOf = (posting: Posting) => Math.abs(posting.detail.amount)
    const signedFee = (fill.action === 'BUY' ? 1 : -1) * (fill.commission ?? 0)
    const splitOf = (rows: Posting[]) =>
      findSplit(rows, amountOf, gross, tolerance) ?? findSplit(rows, amountOf, gross + signedFee, tolerance)
    // Repeats are used only if the amount needs them, which also shows that they are real.
    const split = splitOf(candidates.filter((p) => !p.isRepeat)) ?? splitOf(candidates)
    if (split) match(fact, split)
  }

  // One entry for several fills. Each fill keeps its own share of the amount.
  const shared = new Map<string, Posting>()
  for (const posting of [...openPostings].filter((p) => !p.isRepeat)) {
    const candidates = [...openFills].filter((fact) => fact.gross !== undefined && mayMatch(fact, posting, MATCH_DAYS))
    const tolerance = candidates.reduce((sum, fact) => sum + fact.tolerance, 0)
    const group = findSplit(candidates, (fact) => fact.gross ?? 0, Math.abs(posting.detail.amount), tolerance)
    if (!group) continue
    openPostings.delete(posting)
    for (const fact of group) {
      openFills.delete(fact)
      shared.set(fact.fill.id, posting)
    }
  }

  // An equal amount booked some days later or earlier, if it is clear which entry belongs to which fill.
  const fitsLate = (fact: FillFacts, posting: Posting) =>
    !isCombination(fact) &&
    !posting.isRepeat &&
    mayMatch(fact, posting, POSSIBLE_MATCH_DAYS) &&
    amountGap(fact, posting.detail.amount) <= fact.tolerance
  for (const fact of [...openFills]) {
    if (!openFills.has(fact)) continue
    const entries = [...openPostings].filter((p) => fitsLate(fact, p)).sort((a, b) => a.day - b.day || byId(a, b))
    const equal = [...openFills]
      .filter((other) => entries.some((p) => fitsLate(other, p)))
      .sort((a, b) => a.days[0] - b.days[0] || byId(a.fill, b.fill))
    if (entries.length === equal.length && equal.every((other) => entries.every((p) => fitsLate(other, p))))
      equal.forEach((other, i) => match(other, [entries[i]]))
  }

  // The user's answer says which entries belong to a trade. Repeats of them that nothing else
  // needed do too, if they complete the amount. The question previews this in the same way.
  const repeatsFor = (fact: FillFacts, group: Posting[]) => {
    const ids = new Set(group.map((p) => p.detail.id))
    const free = [...openPostings].filter((p) => p.isRepeat && ids.has(p.detail.id))
    return missingRepeats(fact, group, free)
  }
  const answered = new Set(decisions.sameTrade.map(({ fillId }) => fillId))
  for (const fact of facts) {
    const group = answered.has(fact.fill.id) ? matched.get(fact.fill.id) : undefined
    if (group?.every((p) => !p.isRepeat)) match(fact, [...group, ...repeatsFor(fact, group)])
  }

  // Trades tell whether identical entries are real: a fill needs them, or is complete without them.
  // Only independent trades count, however many repeats one of them has. Trades that the user
  // joined do not, so an answer never changes how other entries are counted.
  const evidence = (shows: (posting: Posting) => boolean) => {
    const found = [...matched].flatMap(([fillId, group]) =>
      answered.has(fillId) ? [] : group.filter((p) => shows(p)).map((p) => ({ fillId, entryId: p.detail.id }))
    )
    return Math.min(new Set(found.map((f) => f.fillId)).size, new Set(found.map((f) => f.entryId)).size)
  }
  const spareRepeats = new Set([...openPostings].filter((p) => p.isRepeat).map((p) => p.detail))
  const needed = evidence((p) => p.isRepeat)
  const spare = evidence((p) => spareRepeats.has(p.detail))
  const areReal = needed >= MIN_REPEAT_EVIDENCE && spare === 0
  const areCopies = spare >= MIN_REPEAT_EVIDENCE && needed === 0

  /** Repeats that a fill needed, by entry */
  const explained = new Map<string, { count: number; byUser: boolean }>()
  for (const [fillId, group] of matched) {
    for (const { detail, isRepeat } of group) {
      if (!isRepeat) continue
      const before = explained.get(detail.id)
      explained.set(detail.id, {
        count: (before?.count ?? 0) + 1,
        byUser: before?.byUser || answered.has(fillId),
      })
    }
  }
  const openRepeats = (detail: BrokerageFundDetail) =>
    repeatIdsOf(detail).length - (explained.get(detail.id)?.count ?? 0)
  const settledVerdict = (detail: BrokerageFundDetail): RepeatVerdict | undefined => {
    if (decisions.countAll.has(detail.id)) return { countAll: true, reason: 'user' }
    if ((areReal || areCopies) && FOLLOWS_TRADES.has(eventType(detail))) return { countAll: areReal, reason: 'trades' }
    // The user already treated a repeat as an event of its own.
    if (repeatIdsOf(detail).some((id) => decisions.answeredEvents.has(`cash:${id}`)))
      return { countAll: true, reason: 'user' }
    return undefined
  }
  const byBalance = judgeByBalance(
    details,
    balances,
    (d) => 1 + (explained.get(d.id)?.count ?? 0) + (settledVerdict(d)?.countAll ? openRepeats(d) : 0),
    (d) => (settledVerdict(d) ? 0 : openRepeats(d))
  )
  const verdictOf = (detail: BrokerageFundDetail) => settledVerdict(detail) ?? byBalance.get(detail.id)

  // 2. Build one event for each fill.
  const drafts: Draft[] = []
  const lastEntry = details.reduce((last, d) => (d.businessDate > last ? d.businessDate : last), '').slice(0, 10)
  const firstEntry = details.reduce((first, d) => (d.businessDate < first ? d.businessDate : first), '9').slice(0, 10)
  const possibleFill = new Set<Posting>()
  const tradedSymbols = new Set(fills.map((fill) => fill.symbol))
  /** The broker may write a symbol differently in its ledger, so an equal amount is worth a question. */
  const mayBeRenamed = (fact: FillFacts, posting: Posting) =>
    !tradedSymbols.has(posting.detail.symbol ?? '') &&
    sameSide(fact, posting) &&
    dayGap(fact, posting) <= MATCH_DAYS &&
    amountGap(fact, posting.detail.amount) <= fact.tolerance &&
    !isSeparate(fact, posting)

  /** More entries that only this fill can explain, as long as they do not exceed its amount */
  const otherParts = (fact: FillFacts, first: Posting): Posting[] => {
    if (fact.gross === undefined || isCombination(fact)) return []
    const limit = fact.gross + (fact.fill.commission ?? 0) + fact.tolerance
    let sum = Math.abs(first.detail.amount)
    return [...openPostings]
      .filter((p) => p !== first && !p.isRepeat && !possibleFill.has(p) && mayMatch(fact, p, MATCH_DAYS))
      .filter((p) => ![...openFills].some((other) => other !== fact && mayMatch(other, p, POSSIBLE_MATCH_DAYS)))
      .sort((a, b) => Math.abs(b.detail.amount) - Math.abs(a.detail.amount) || byId(a, b))
      .filter((p) => {
        const fits = sum + Math.abs(p.detail.amount) <= limit
        if (fits) sum += Math.abs(p.detail.amount)
        return fits
      })
  }

  for (const fact of facts) {
    const { fill, gross } = fact
    const commission = fill.commission
    const sign = fill.action === 'BUY' ? 1 : -1
    const own = matched.get(fill.id)
    const posting = shared.get(fill.id)
    const draft: Draft = {
      event: {
        id: `trade:${fill.id}`,
        source: fill.source,
        accountId: `${fill.source}:${segmentOf(fill.secType)}`,
        type: fill.action,
        occurredAt: fill.executedAt,
        securityKey: securityKeyOf(fill.symbol, fill.secType),
        secType: fill.secType ?? 'STK',
        identifier: fill.identifier,
        symbol: fill.symbol,
        quantity: sign * fill.quantity,
        price: fill.price,
        currency: fill.currency,
      },
      refs: [fillRef(fill)],
    }
    drafts.push(draft)

    if (own) {
      const amount = tidy(own.reduce((sum, p) => sum + p.detail.amount, 0))
      const feeInside = tidy(gross === undefined ? 0 : -sign * gross - amount)
      const hasFeeInside =
        !!commission && Math.abs(feeInside - commission) < Math.min(Math.abs(feeInside), commission * 0.5)
      Object.assign(draft.event, {
        settledOn: own
          .map((p) => p.detail.businessDate.slice(0, 10))
          .sort()
          .at(-1),
        netAmount: amount,
        cashMoves: cashMoves(
          fact,
          own.map((p) => ({ date: p.detail.businessDate.slice(0, 10), amount: p.detail.amount }))
        ),
        amountSource: 'broker',
        fees: hasFeeInside ? commission : undefined,
      })
      draft.refs.push(...own.map((p) => cashRef(p.detail)))
    } else if (posting && gross !== undefined) {
      // Fees of a combined entry are separate entries of the ledger.
      const date = posting.detail.businessDate.slice(0, 10)
      const amount = tidy(-sign * gross)
      Object.assign(draft.event, {
        settledOn: date,
        netAmount: amount,
        cashMoves: cashMoves(fact, [{ date, amount }]),
        amountSource: 'broker',
      })
      draft.refs.push(cashRef(posting.detail))
    } else if (withoutCash.has(fact)) {
      Object.assign(draft.event, { netAmount: 0, amountSource: 'broker' })
    } else {
      const rival = [...openPostings]
        .filter((p) => !p.isRepeat && !possibleFill.has(p))
        .filter((p) => mayMatch(fact, p, POSSIBLE_MATCH_DAYS) || mayBeRenamed(fact, p))
        .sort((a, b) => amountGap(fact, a.detail.amount) - amountGap(fact, b.detail.amount) || byId(a, b))[0]
      if (rival) {
        // Both would count the same cash, so only the ledger entry does until this is settled.
        const parts = [rival, ...otherParts(fact, rival)]
        const extra = repeatsFor(fact, parts)
        const sum = (rows: Posting[]) => tidy(rows.reduce((total, p) => total + p.detail.amount, 0))
        const isCounted = (p: Posting) => verdictOf(p.detail)?.countAll ?? false
        const repeats =
          extra.length > 0 ? { amount: sum(extra), added: sum(extra.filter((p) => !isCounted(p))) } : undefined
        parts.forEach((part, i) => {
          possibleFill.add(part)
          const review: EventReview = { kind: 'possible_same_trade', record: cashRef(part.detail) }
          flag(draft, i === 0 && repeats ? { ...review, repeats } : review)
        })
        continue
      }
      const canEstimate = gross !== undefined
      Object.assign(draft.event, {
        netAmount: canEstimate ? tidy(-sign * gross - (commission ?? 0)) : undefined,
        amountSource: canEstimate ? 'estimate' : undefined,
        fees: commission,
      })
      const covered =
        segmentOf(fill.secType) === LEDGER_SEGMENT &&
        !decisions.settled.has(fill.id) &&
        fact.dates[0] >= firstEntry &&
        dayNumber(lastEntry) - dayNumber(fact.dates[0]) >= POSTING_DAYS
      if (covered) flag(draft, { kind: 'no_cash_entry' })
    }
  }

  // 3. Ledger entries without a fill.
  const known = new Set(fills.map((fill) => fill.symbol))
  for (const d of details) {
    if (d.symbol && ['DIVIDEND', 'DIVIDEND_TAX', 'TRADE'].includes(d.classifiedType)) known.add(d.symbol)
  }
  const draftOf = (detail: BrokerageFundDetail, id: string): Draft => {
    const type = eventType(detail)
    // Tiger's symbols are cut from a description, so "Funds Transfer In" looks like one.
    const symbol = detail.symbol && known.has(detail.symbol) ? detail.symbol : undefined
    const isIncome = type === 'DIVIDEND' || type === 'DIVIDEND_TAX'
    return {
      event: {
        id: `cash:${id}`,
        source: detail.source,
        accountId: `${detail.source}:${detail.segType ?? LEDGER_SEGMENT}`,
        type,
        occurredAt: detail.businessDate,
        settledOn: detail.businessDate.slice(0, 10),
        securityKey: symbol && isIncome ? securityKeyOf(symbol) : undefined,
        symbol,
        currency: detail.currency,
        netAmount: tidy(detail.amount),
        amountSource: 'broker',
        ...feesAndTaxes(type, detail.amount),
      },
      refs: [cashRef(detail)],
    }
  }

  const feeRows = attributeFees(drafts, details, matched, (detail) => {
    const verdict = verdictOf(detail)
    // An entry the user answered about stays the event that the answer is for.
    return verdict?.countAll && (areReal || verdict.reason !== 'user') ? repeatIdsOf(detail) : []
  })
  for (const detail of details) {
    const isTrade = detail.classifiedType === 'TRADE'
    const open = postings.filter((p) => p.detail === detail && openPostings.has(p))
    if (feeRows.has(detail.id)) continue
    if (!isTrade || open.some((p) => !p.isRepeat)) {
      const draft = draftOf(detail, detail.id)
      drafts.push(draft)
      if (draft.event.type === 'UNKNOWN') flag(draft, { kind: 'unclassified' })
      // A possible match is one question, asked on the fill.
      const isAsked = decisions.settled.has(detail.id) || open.some((p) => possibleFill.has(p))
      if (isTrade && !isAsked) flag(draft, { kind: 'no_fill' })
    }

    // Repeats that a fill has already explained are not in question.
    const repeats = isTrade ? open.filter((p) => p.isRepeat).map((p) => p.id) : repeatIdsOf(detail)
    if (repeats.length === 0) continue
    const verdict = verdictOf(detail)
    if (verdict?.countAll) {
      const extra = repeats.map((id) => draftOf(detail, id))
      drafts.push(...extra)
      if (isTrade && verdict.reason !== 'user') for (const draft of extra) flag(draft, { kind: 'no_fill' })
    } else if (!verdict) {
      const holder = drafts.find(({ refs }) => refs.some((ref) => refId(ref) === refId(cashRef(detail))))
      if (holder) flag(holder, { kind: 'repeated_entry' })
    }
  }

  // Say on every link to a repeated entry how often it counts and why.
  const repeatsOf = new Map<string, EntryRepeats>()
  for (const detail of details) {
    if (!detail.repeatIds?.length) continue
    const byFill = explained.get(detail.id)
    const open = openRepeats(detail)
    const verdict = verdictOf(detail)
    let reason: EntryRepeats['reason']
    if (decisions.countOnce.has(detail.id)) reason = 'user'
    else if (open > 0) reason = verdict?.reason ?? 'open'
    else reason = byFill?.byUser ? 'user' : 'amount'
    repeatsOf.set(detail.id, {
      sent: detail.repeatIds.length + 1,
      counted: 1 + (byFill?.count ?? 0) + (verdict?.countAll ? open : 0),
      reason,
    })
  }
  for (const { refs } of drafts) {
    for (const ref of refs) {
      const repeats = ref.recordTable === 'brokerageFundDetails' ? repeatsOf.get(ref.recordId) : undefined
      if (repeats) ref.repeats = repeats
    }
  }

  const usedTrades = new Set<Draft>()
  nameZeroPriceCloses(drafts, usedTrades)
  pairOptionEvents(drafts, fills, usedTrades)
  pairConversions(drafts, (a, b) => a.slice(0, 10) === b.slice(0, 10))
  return drafts
}

/**
 * Add fee entries to the trade they belong to: same symbol and day, and only
 * when there is exactly one such trade. All others stay events of their own,
 * so the cash is right either way.
 */
function attributeFees(
  drafts: Draft[],
  details: BrokerageFundDetail[],
  matched: Map<string, Posting[]>,
  realRepeats: (detail: BrokerageFundDetail) => string[]
): Set<string> {
  const used = new Set<string>()
  const tradesOn = new Map<string, Draft[]>()
  for (const draft of drafts) {
    const { event } = draft
    if (!event.settledOn) continue
    const key = `${event.symbol}|${event.currency}|${event.settledOn}`
    tradesOn.set(key, [...(tradesOn.get(key) ?? []), draft])
  }
  for (const detail of details) {
    if (eventType(detail) !== 'FEE' || !detail.symbol) continue
    const extra = realRepeats(detail).length
    if (detail.repeatIds && extra === 0) continue
    if (/dividend|corporate|adr|custody/i.test(detail.rawType)) continue
    const trades = tradesOn.get(`${detail.symbol}|${detail.currency}|${detail.businessDate.slice(0, 10)}`) ?? []
    if (trades.length !== 1 || !matched.has(trades[0].refs[0].recordId)) continue
    const [{ event, refs }] = trades
    const amount = detail.amount * (1 + extra)
    event.fees = tidy((event.fees ?? 0) - amount)
    event.netAmount = tidy((event.netAmount ?? 0) + amount)
    const day = detail.businessDate.slice(0, 10)
    const at = event.cashMoves?.some((move) => move.at === day) ? day : event.occurredAt
    event.cashMoves?.push({ at, amount })
    refs.push(cashRef(detail))
    used.add(detail.id)
  }
  return used
}

/** Shares that a trade moved, if it can have been made at this strike price. A trade without a fill has only its amount. */
function sharesAt({ event }: Draft, strike: number): number {
  if (event.quantity === undefined) return Math.abs(event.netAmount ?? 0) / strike
  return Math.abs((event.price ?? 0) - strike) < 1e-6 ? Math.abs(event.quantity) : Number.NaN
}

/** Join an option to the shares it was exchanged for. */
function joinShares({ event }: Draft, trade: Draft, strike: number, count: number): void {
  event.groupId = event.id
  trade.event.groupId = event.id
  if (trade.event.quantity !== undefined) return
  // The contract says how many shares the cash entry paid for.
  Object.assign(trade.event, {
    quantity: (trade.event.type === 'BUY' ? 1 : -1) * count * OPTION_MULTIPLIER,
    price: strike,
    secType: 'STK',
    securityKey: securityKeyOf(event.symbol ?? ''),
    review: undefined,
  })
}

/**
 * An option closed at price 0 expired, or was exchanged for shares. It was
 * exchanged if a share trade in its currency fits its strike and size exactly,
 * and that trade fits no other option. Otherwise it is a question.
 */
function nameZeroPriceCloses(drafts: Draft[], usedTrades: Set<Draft>): void {
  const closes = drafts.flatMap((draft) => {
    const { secType, price, identifier, quantity, occurredAt } = draft.event
    const contract = secType === 'OPT' && price === 0 ? parseOcc(identifier ?? '') : undefined
    if (!contract || !quantity) return []
    const date = occurredAt.slice(0, 10)
    // Equal closes are interchangeable: it does not matter which one gets which shares.
    return [{ draft, contract, quantity, date, key: [identifier, quantity, date].join('|') }]
  })
  type Close = (typeof closes)[number]
  const fits = ({ draft: { event }, contract, quantity, date }: Close, trade: Draft) =>
    trade.event.type === ((contract.right === 'P') === quantity > 0 ? 'BUY' : 'SELL') &&
    trade.event.symbol === event.symbol &&
    trade.event.currency === event.currency &&
    !OPTION_TYPES.has(trade.event.secType) &&
    daysApart(trade.event.occurredAt, date) <= POSTING_DAYS &&
    Math.abs(sharesAt(trade, contract.strike) - Math.abs(quantity) * OPTION_MULTIPLIER) < 1e-6

  for (const key of new Set(closes.map((close) => close.key))) {
    const equal = closes.filter((close) => close.key === key)
    const candidates = drafts.filter((trade) => fits(equal[0], trade))
    const isClear =
      candidates.length <= equal.length &&
      !closes.some((other) => other.key !== key && candidates.some((trade) => fits(other, trade)))
    equal.forEach(({ draft, contract, quantity, date }, i) => {
      const shares = candidates[i]
      if (!isClear) flag(draft, { kind: 'unclear_option' })
      else if (shares) {
        draft.event.type = quantity > 0 ? 'OPTION_ASSIGNMENT' : 'OPTION_EXERCISE'
        usedTrades.add(shares)
        joinShares(draft, shares, contract.strike, Math.abs(quantity))
      } else if (dayNumber(date) >= dayNumber(contract.expiry) - 1) draft.event.type = 'OPTION_EXPIRY'
    })
  }
}

/** Find the contract behind each assignment, exercise and expiry, and the share trade that came with it. */
function pairOptionEvents(drafts: Draft[], fills: BrokerageTransaction[], usedTrades: Set<Draft>): void {
  /** Contracts already removed by an earlier event */
  const removed = new Map<string, number>()

  for (const draft of drafts.filter(({ event }) => isOptionLifecycle(event.type) && !event.quantity)) {
    const { event } = draft
    const date = event.occurredAt.slice(0, 10)
    const held = new Map<string, number>()
    for (const fill of fills) {
      if (!OPTION_TYPES.has(fill.secType) || !fill.identifier || fill.executedAt.slice(0, 10) > date) continue
      if (fill.symbol !== event.symbol) continue
      held.set(
        fill.identifier,
        (held.get(fill.identifier) ?? 0) + (fill.action === 'BUY' ? fill.quantity : -fill.quantity)
      )
    }
    const contracts = [...held].flatMap(([identifier, quantity]) => {
      const contract = parseOcc(identifier)
      const left = quantity + (removed.get(identifier) ?? 0)
      // Weekend and holiday processing can follow the expiry by a few days
      if (!contract || left === 0 || dayNumber(date) - dayNumber(contract.expiry) > 4) return []
      return [{ identifier, left, ...contract }]
    })
    const remove = (identifier: string, quantity: number) => {
      removed.set(identifier, (removed.get(identifier) ?? 0) + quantity)
      Object.assign(event, {
        identifier,
        secType: 'OPT',
        securityKey: securityKeyOf(event.symbol ?? '', 'OPT'),
        quantity,
      })
    }

    if (event.type === 'OPTION_EXPIRY') {
      const expired = contracts.filter((c) => c.expiry <= date)
      if (expired.length === 1) remove(expired[0].identifier, -expired[0].left)
      else flag(draft, { kind: 'unclear_option' })
      continue
    }

    const options = contracts
      .filter((c) => (event.type === 'OPTION_ASSIGNMENT' ? c.left < 0 : c.left > 0))
      .flatMap((contract) => {
        const buysShares = (contract.right === 'P') === contract.left < 0
        return drafts.flatMap((trade) => {
          const t = trade.event
          if (t.type !== (buysShares ? 'BUY' : 'SELL') || t.symbol !== event.symbol || usedTrades.has(trade)) return []
          if (OPTION_TYPES.has(t.secType) || daysApart(t.occurredAt, date) > POSTING_DAYS) return []
          const shares = sharesAt(trade, contract.strike)
          const count = Math.round(shares / OPTION_MULTIPLIER)
          const exact = Math.abs(shares - count * OPTION_MULTIPLIER) < 1e-6
          if (!exact || count < 1 || count > Math.abs(contract.left)) return []
          return [{ contract, trade, count }]
        })
      })
    if (options.length !== 1) {
      flag(draft, { kind: 'unclear_option' })
      continue
    }

    const [{ contract, trade, count }] = options
    remove(contract.identifier, -Math.sign(contract.left) * count)
    usedTrades.add(trade)
    joinShares(draft, trade, contract.strike, count)
  }
}

// ── Crypto.com ──────────────────────────────────────────────────────────────

const isToken = (symbol: string | undefined): symbol is string => !!symbol && /^[A-Z0-9]{1,12}$/.test(symbol)

/**
 * Crypto.com fills state price and fee, so they are the authority and journal
 * entries are evidence. Everything the wallet holds besides USD is units of a
 * token, not cash.
 */
function cryptoEvents(fills: BrokerageTransaction[], details: BrokerageFundDetail[]): Draft[] {
  const drafts: Draft[] = []
  const base = { source: 'cdc', accountId: 'cdc:SPOT' }
  const trades = fills.map((fill) => {
    const sign = fill.action === 'BUY' ? 1 : -1
    const token = fill.symbol.split('_')[0]
    const draft: Draft = {
      event: {
        ...base,
        id: `trade:${fill.id}`,
        type: fill.action,
        occurredAt: fill.executedAt,
        securityKey: securityKeyOf(token, 'CRYPTO'),
        secType: 'CRYPTO',
        symbol: token,
        quantity: sign * fill.quantity,
        price: fill.price,
        currency: fill.currency,
        netAmount: tidy(-sign * fill.quantity * fill.price - (fill.commission ?? 0)),
        amountSource: 'broker',
        fees: fill.commission,
      },
      refs: [fillRef(fill)],
    }
    drafts.push(draft)
    return { fill, draft, token, hasEntry: false }
  })
  const byFillId = new Map(trades.map((trade) => [trade.fill.id, trade]))

  /** Entries saved before Lokfi kept the trade ID are recognised by pair, side, size and moment. */
  const findTrade = (detail: BrokerageFundDetail) => {
    if (detail.tradeId) return byFillId.get(`cdc_${detail.tradeId}`)
    const near = trades.filter(
      ({ fill }) =>
        (fill.symbol === detail.contractName || fill.symbol.split('_').includes(detail.contractName ?? '')) &&
        Math.abs(Date.parse(fill.executedAt) - Date.parse(detail.businessDate)) <= SAME_MOMENT_MS
    )
    if (eventType(detail) === 'FEE') return near.length === 1 ? near[0] : undefined
    const match =
      near.find((t) => !t.hasEntry && t.fill.quantity === detail.quantity && t.fill.action === detail.action) ?? near[0]
    if (match) match.hasEntry = true
    return match
  }

  const isTransfer = ({ rawType }: BrokerageFundDetail) => /^offchain_(deposit|withdrawal)$/i.test(rawType)
  const walletRecords = new Set(details.filter((d) => d.classifiedType === 'DEPOSIT_WITHDRAWAL'))
  const sizeOf = (d: BrokerageFundDetail) => d.quantity ?? Math.abs(d.amount)

  // Wallet records first, so a journal entry of the same transfer finds its event.
  for (const detail of [...details].sort((a, b) => Number(walletRecords.has(b)) - Number(walletRecords.has(a)))) {
    const type = eventType(detail)
    if (isTransfer(detail)) {
      const same = [...walletRecords].find(
        (w) =>
          w.symbol === detail.symbol &&
          w.amount < 0 === (type === 'TRANSFER_OUT') &&
          w.businessDate.slice(0, 10) === detail.businessDate.slice(0, 10) &&
          Math.abs(sizeOf(w) - sizeOf(detail)) <= sizeOf(detail) * 0.001
      )
      const draft = same && drafts.find(({ event }) => event.id === `cash:${same.id}`)
      if (draft) {
        walletRecords.delete(same)
        draft.refs.push(cashRef(detail))
        continue
      }
    }
    const isPair = !!detail.contractName?.includes('_')
    const trade = type === 'BUY' || type === 'SELL' || type === 'FEE' ? findTrade(detail) : undefined
    if (trade) {
      const { draft, fill, token } = trade
      const paidInToken = type === 'FEE' && !isPair && !!detail.quantity
      if (!paidInToken || detail.symbol === fill.currency) {
        draft.refs.push(cashRef(detail))
        continue
      }
      if (detail.symbol === token) {
        // The fee came out of the units traded, not out of the cash.
        draft.refs.push(cashRef(detail))
        draft.event.quantity = tidy((draft.event.quantity ?? 0) - (detail.quantity ?? 0))
        draft.event.netAmount = tidy((draft.event.netAmount ?? 0) + (fill.commission ?? 0))
        continue
      }
    }

    const symbol = detail.symbol
    const holdsToken = isToken(symbol) && symbol !== 'USD' && !isPair
    const outgoing = detail.amount < 0 || type === 'TRANSFER_OUT' || type === 'WITHDRAWAL' || type === 'FEE'
    const units = detail.quantity === undefined ? undefined : (outgoing ? -1 : 1) * detail.quantity
    // Without a known price the amount is 0, or the number of units
    const value = Math.abs(detail.amount) === detail.quantity ? undefined : Math.abs(detail.amount) || undefined
    const draft: Draft = {
      event: {
        ...base,
        id: `cash:${detail.id}`,
        type,
        occurredAt: detail.businessDate,
        symbol: symbol,
        currency: 'USD',
        amountSource: 'broker',
        ...(holdsToken
          ? {
              securityKey: securityKeyOf(symbol, 'CRYPTO'),
              secType: 'CRYPTO' as const,
              quantity: units,
              netAmount: 0,
              // Wallet records state the amount in tokens
              inKindValue: detail.currency === 'USD' ? value : undefined,
            }
          : { netAmount: tidy(symbol === 'USD' && units !== undefined ? units : detail.amount) }),
        ...(holdsToken ? {} : feesAndTaxes(type, detail.amount)),
      },
      refs: [cashRef(detail)],
    }
    if (detail.classifiedType === 'TRADE') {
      // Without the fill, neither the units nor the cash of the other side are known.
      draft.event = { ...draft.event, quantity: undefined, netAmount: undefined, amountSource: undefined }
      flag(draft, { kind: 'no_fill' })
    }
    if (type === 'UNKNOWN') flag(draft, { kind: 'unclassified' })
    drafts.push(draft)
  }

  pairConversions(drafts, (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) <= SAME_MOMENT_MS)
  return drafts
}
