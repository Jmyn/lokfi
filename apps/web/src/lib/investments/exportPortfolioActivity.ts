import type { BrokerageFundDetail, BrokeragePosition, BrokerageTransaction } from '@lokfi/brokerage-core'
import type { FxRateRecord } from '../db/db'

/**
 * Pipe-delimited activity sections for the portfolio text export:
 * TRANSACTIONS, DISTRIBUTIONS and OPEN OPTIONS.
 *
 * Every value is formatted explicitly from known fields; raw records, IDs and
 * free-text broker descriptions are never serialized.
 *
 * The `build...` functions work out the rows, which the JSON export uses too, so
 * that both formats always agree. The `format...` functions only print them.
 */

export const TRANSACTIONS_WINDOW_DAYS = 45
export const DISTRIBUTIONS_WINDOW_MONTHS = 13

export interface ActivityExportData {
  positions: BrokeragePosition[]
  brokerageTransactions: BrokerageTransaction[]
  fundDetails: BrokerageFundDetail[]
  fxRates: FxRateRecord[]
}

export interface ExportWindows {
  exportDate: string
  transactionsWindowStart: string
  distributionsWindowStart: string
}

const UNKNOWN = 'unknown'
const NONE = 'none'
const OPTION_TYPES = new Set(['OPT', 'FOP'])
const DEFAULT_OPTION_MULTIPLIER = 100

// ── Small formatting helpers ────────────────────────────────────────────────

function cell(input: string | number | null | undefined): string {
  if (input == null) return ''
  return String(input)
    .replace(/[\r\n\t|]+/g, ' ')
    .trim()
}

function row(cells: Array<string | number | null | undefined>): string {
  return cells.map(cell).join(' | ')
}

/** Round computed amounts to avoid floating point noise (e.g. 0.30000000000000004). */
function amount(input: number | null | undefined): string {
  if (input == null || !Number.isFinite(input)) return UNKNOWN
  const rounded = Number(input.toFixed(8))
  return String(Object.is(rounded, -0) ? 0 : rounded)
}

function raw(input: number | null | undefined): string {
  if (input == null || !Number.isFinite(input)) return UNKNOWN
  return String(input)
}

// ── Dates ───────────────────────────────────────────────────────────────────

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function parseIsoDate(date: string): Date {
  return new Date(`${date.slice(0, 10)}T00:00:00.000Z`)
}

function addDays(date: string, days: number): string {
  const d = parseIsoDate(date)
  d.setUTCDate(d.getUTCDate() + days)
  return isoDate(d)
}

function subtractMonths(date: string, months: number): string {
  const [year, month, day] = date.split('-').map(Number)
  const index = year * 12 + (month - 1) - months
  const targetYear = Math.floor(index / 12)
  const targetMonth = index % 12
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate()
  return isoDate(new Date(Date.UTC(targetYear, targetMonth, Math.min(day, lastDay))))
}

/** Windows are inclusive of both the start date and the export date (UTC calendar dates). */
export function getExportWindows(exportedAt: Date): ExportWindows {
  const exportDate = isoDate(exportedAt)
  return {
    exportDate,
    transactionsWindowStart: addDays(exportDate, -TRANSACTIONS_WINDOW_DAYS),
    distributionsWindowStart: subtractMonths(exportDate, DISTRIBUTIONS_WINDOW_MONTHS),
  }
}

/** Exchange time zone by trading currency, so evening UTC fills keep their exchange trade date. */
const EXCHANGE_TIME_ZONES: Record<string, string> = {
  USD: 'America/New_York',
  HKD: 'Asia/Hong_Kong',
  SGD: 'Asia/Singapore',
  CNH: 'Asia/Shanghai',
  CNY: 'Asia/Shanghai',
  AUD: 'Australia/Sydney',
}
const dateFormatters = new Map<string, Intl.DateTimeFormat>()

export function tradeDate(executedAt: string, currency: string, secType?: string): string {
  const date = new Date(executedAt)
  if (Number.isNaN(date.getTime())) return executedAt.slice(0, 10)
  const timeZone = secType === 'CRYPTO' ? undefined : EXCHANGE_TIME_ZONES[currency]
  if (!timeZone) return isoDate(date)
  let formatter = dateFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    dateFormatters.set(timeZone, formatter)
  }
  return formatter.format(date)
}

// ── FX ──────────────────────────────────────────────────────────────────────

function unitsPerBase(record: FxRateRecord, currency: string): number | undefined {
  if (currency === record.base) return 1
  const rate = record.rates[currency]
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : undefined
}

export interface UsdRate {
  /** USD per one unit of the currency */
  rate: number
  /** The day the rate is from; absent for USD itself */
  date?: string
}

/**
 * USD per one unit of `currency`, from locally cached daily rates: the nearest
 * cached date on or before `date`, otherwise the earliest later one.
 * Never fetches rates.
 */
export function createDatedUsdRateLookup(fxRates: FxRateRecord[]) {
  const sorted = [...fxRates].sort((a, b) => a.date.localeCompare(b.date))
  return (currency: string, date: string): UsdRate | undefined => {
    if (currency === 'USD') return { rate: 1 }
    let before: UsdRate | undefined
    let after: UsdRate | undefined
    for (const record of sorted) {
      const from = unitsPerBase(record, currency)
      const usd = unitsPerBase(record, 'USD')
      if (from == null || usd == null) continue
      const found = { rate: usd / from, date: record.date }
      if (record.date <= date) before = found
      else if (after == null) after = found
    }
    return before ?? after
  }
}

export function createUsdRateLookup(fxRates: FxRateRecord[]) {
  const lookup = createDatedUsdRateLookup(fxRates)
  return (currency: string, date: string): number | undefined => lookup(currency, date)?.rate
}

/** As printed in the text export */
export const roundRate = (rate: number) => Number(rate.toPrecision(8))

function fxCell(rate: number | undefined, currency: string): string {
  if (currency === 'USD') return ''
  return rate == null ? UNKNOWN : amount(roundRate(rate))
}

// ── Options ─────────────────────────────────────────────────────────────────

export interface OccContract {
  root: string
  expiry: string
  right: 'C' | 'P'
  strike: number
}

/** Parse an OCC option symbol such as "AAPL  261218C00200000". */
export function parseOcc(identifier: string | undefined): OccContract | undefined {
  const match = identifier?.trim().match(/^(.{1,6}?)\s*(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/)
  if (!match) return undefined
  const [, root, yy, mm, dd, right, strike] = match
  return {
    root: root.trim(),
    expiry: `20${yy}-${mm}-${dd}`,
    right: right as 'C' | 'P',
    strike: Number(strike) / 1000,
  }
}

function normalizeIdentifier(identifier: string): string {
  return identifier.replace(/\s+/g, ' ').trim()
}

export function isOptionPosition(position: BrokeragePosition): boolean {
  return OPTION_TYPES.has(position.secType ?? '') || (position.secType == null && parseOcc(position.identifier) != null)
}

function isOptionFill(transaction: BrokerageTransaction): boolean {
  return OPTION_TYPES.has(transaction.secType ?? '')
}

function contractKey(source: string, identifier: string | undefined, underlying: string): string {
  return identifier ? `${source}|occ|${normalizeIdentifier(identifier)}` : `${source}|underlying|${underlying}`
}

interface ClassifiedFill {
  type: string
  note: string
}

/** Option fill type when the records cannot tell an opening trade from a closing one. */
export const UNCERTAIN_OPTION_TYPE = 'OPTION_TRADE'

const LIFECYCLE_TYPES = new Set(['ASSIGNMENT', 'EXERCISE', 'EXPIRY'])

interface LifecycleEvent {
  source: string
  symbol: string
  date: string
  type: string
}

/**
 * Label option fills as OPTION_OPEN / OPTION_CLOSE by replaying fills per contract.
 *
 * The position before the first recorded fill is only known when:
 * - the contract is still held: start = current quantity - recorded fills; or
 * - it is no longer held and older fills from the same broker show the history
 *   reaches back before this contract was first traded, with any leftover position
 *   explained by an expiry (date passed) or an assignment/exercise/expiry ledger
 *   entry for the underlying: start = 0; or
 * - it is no longer held, its fills net to zero, and nothing (no passed expiry, no
 *   lifecycle entry) could have removed an earlier holding: start = 0.
 * Anything else (including fills with no recorded OCC contract) is labelled
 * OPTION_TRADE with the reason, rather than guessed.
 */
function classifyOptionFills(
  transactions: BrokerageTransaction[],
  positions: BrokeragePosition[],
  lifecycleEvents: LifecycleEvent[],
  exportDate: string
): Map<string, ClassifiedFill> {
  const current = new Map<string, number>()
  for (const position of positions.filter(isOptionPosition)) {
    if (!position.identifier) continue
    const key = contractKey(position.source, position.identifier, position.symbol)
    current.set(key, (current.get(key) ?? 0) + position.quantity)
  }

  const earliestFillBySource = new Map<string, string>()
  for (const t of transactions) {
    const earliest = earliestFillBySource.get(t.source)
    if (!earliest || t.executedAt < earliest) earliestFillBySource.set(t.source, t.executedAt)
  }

  const result = new Map<string, ClassifiedFill>()
  const byContract = new Map<string, BrokerageTransaction[]>()
  for (const transaction of transactions.filter(isOptionFill)) {
    if (!transaction.identifier) {
      result.set(transaction.id, {
        type: UNCERTAIN_OPTION_TYPE,
        note: 'open/close unknown: contract not recorded',
      })
      continue
    }
    const key = contractKey(transaction.source, transaction.identifier, transaction.symbol)
    byContract.set(key, [...(byContract.get(key) ?? []), transaction])
  }

  for (const [key, fills] of byContract) {
    fills.sort((a, b) => a.executedAt.localeCompare(b.executedAt) || a.id.localeCompare(b.id))
    const signed = (t: BrokerageTransaction) => (t.action === 'BUY' ? t.quantity : -t.quantity)
    const total = fills.reduce((sum, t) => sum + signed(t), 0)
    const held = current.get(key)
    const first = fills[0]
    const lastDate = fills[fills.length - 1].executedAt.slice(0, 10)
    const contract = parseOcc(first.identifier)

    let start: number | undefined
    let removal = ''
    if (held != null) start = held - total
    else {
      const event = lifecycleEvents.find(
        (e) =>
          e.source === first.source &&
          e.date >= lastDate &&
          (e.symbol === first.symbol || (contract != null && e.symbol === contract.root))
      )
      if (event) removal = `${event.type.toLowerCase()} recorded ${event.date}`
      else if (contract && contract.expiry < exportDate) removal = `expired ${contract.expiry}`
      // Older fills from the same broker mean every trade in this contract is recorded.
      const historyCoversContract = (earliestFillBySource.get(first.source) ?? first.executedAt) < first.executedAt
      if (historyCoversContract) {
        if (total === 0 || removal) start = 0
      } else if (total === 0 && !removal) {
        // Not held, nothing could have removed it, and the fills net out: there was no earlier holding.
        start = 0
      }
    }

    if (start == null) {
      const reason =
        'open/close unknown: contract no longer held and the records do not show its position before the first recorded fill'
      for (const fill of fills) result.set(fill.id, { type: UNCERTAIN_OPTION_TYPE, note: reason })
      continue
    }

    let running = start
    for (const fill of fills) {
      const change = signed(fill)
      const opens = running === 0 || Math.sign(running) === Math.sign(change)
      const crosses = !opens && Math.abs(change) > Math.abs(running)
      result.set(fill.id, {
        type: opens ? 'OPTION_OPEN' : 'OPTION_CLOSE',
        note: [
          crosses ? `closes ${Math.abs(running)} and opens ${Math.abs(running + change)}` : '',
          held == null && removal ? `remaining position removed: ${removal}` : '',
        ]
          .filter(Boolean)
          .join('; '),
      })
      running += change
    }
  }
  return result
}

function multiplierFor(
  transaction: BrokerageTransaction,
  positions: BrokeragePosition[]
): { multiplier?: number; note?: string } {
  const secType = transaction.secType ?? 'STK'
  if (!OPTION_TYPES.has(secType) && secType !== 'FUT') return { multiplier: 1 }
  const sameSource = positions.filter((p) => p.source === transaction.source && p.multiplier != null)
  const exact = transaction.identifier
    ? sameSource.find(
        (p) => p.identifier && normalizeIdentifier(p.identifier) === normalizeIdentifier(transaction.identifier ?? '')
      )
    : undefined
  const sibling = sameSource.find((p) => p.symbol === transaction.symbol && p.secType === secType)
  const found = exact?.multiplier ?? sibling?.multiplier
  if (found != null) return { multiplier: found }
  if (secType === 'OPT') return { multiplier: DEFAULT_OPTION_MULTIPLIER, note: 'multiplier assumed 100' }
  return { note: 'multiplier not recorded' }
}

// ── TRANSACTIONS ────────────────────────────────────────────────────────────

const TRANSACTION_HEADER = [
  'trade_date',
  'account/broker',
  'type',
  'symbol',
  'quantity',
  'price',
  'currency',
  'gross_amount',
  'fees',
  'net_amount',
  'fx_rate_to_usd',
  'note',
]

/** One line of TRANSACTIONS. `undefined` is unknown; `null` does not apply to this type. */
export interface TransactionRow {
  /** The stored fill or cash entry the line comes from */
  recordId: string
  kind: 'fill' | 'ledger'
  sortKey: string
  date: string
  source: string
  type: string
  symbol: string | null | undefined
  /** Signed: positive adds units */
  quantity: number | null | undefined
  price: number | null | undefined
  currency: string
  gross: number | undefined
  fees: number | undefined
  net: number | undefined
  note: string
}

function fundDetailType(detail: BrokerageFundDetail): { type: string; note: string } | undefined {
  const rawType = detail.rawType ?? ''
  if (/interest/i.test(rawType)) return { type: 'INTEREST', note: rawType }
  switch (detail.classifiedType) {
    case 'DIVIDEND':
    case 'DIVIDEND_TAX':
    case 'TRADE':
      return undefined
    case 'FEE':
      return { type: 'FEE', note: rawType }
    case 'REBATE':
      return { type: 'FEE', note: `rebate: ${rawType}` }
    case 'TRANSFER_IN':
    case 'TRANSFER_OUT':
      return { type: 'TRANSFER', note: rawType }
    case 'DEPOSIT_WITHDRAWAL':
      return { type: detail.amount < 0 ? 'WITHDRAWAL' : 'DEPOSIT', note: rawType }
    case 'CURRENCY_EXCHANGE':
      return { type: 'FX_CONVERSION', note: `${rawType} (one leg per currency)` }
    default:
      if (/assign/i.test(rawType)) return { type: 'ASSIGNMENT', note: rawType }
      if (/exercise/i.test(rawType)) return { type: 'EXERCISE', note: rawType }
      if (/expir|lapse/i.test(rawType)) return { type: 'EXPIRY', note: rawType }
      return { type: 'OTHER', note: `unclassified broker entry: ${rawType}` }
  }
}

const LEDGER_MATCH_DAYS = 1
const LEDGER_AMOUNT_TOLERANCE_MIN = 1
const LEDGER_AMOUNT_TOLERANCE_PCT = 0.01

/**
 * Match each ledger TRADE entry to at most one stored fill (same broker, symbol,
 * action and quantity where recorded, trade date within a day, amount agreeing
 * within commission plus 1% or 1 unit), so a ledger row
 * is dropped only when that specific trade is already exported as a fill.
 */
function matchLedgerTrades(fundDetails: BrokerageFundDetail[], fills: BrokerageTransaction[]): Set<string> {
  const pairs: Array<{ detailId: string; fillId: string; score: number }> = []
  for (const detail of fundDetails) {
    if (detail.classifiedType !== 'TRADE' || !detail.symbol) continue
    const date = detail.businessDate.slice(0, 10)
    const action = detail.action ?? (detail.amount < 0 ? 'BUY' : 'SELL')
    for (const fill of fills) {
      if (fill.source !== detail.source || fill.symbol !== detail.symbol || fill.action !== action) continue
      if (detail.quantity != null && detail.quantity !== fill.quantity) continue
      const dates = [fill.executedAt.slice(0, 10), tradeDate(fill.executedAt, fill.currency, fill.secType)]
      const dayGap = Math.min(...dates.map((d) => daysBetween(d, date)))
      if (dayGap > LEDGER_MATCH_DAYS) continue
      const { multiplier } = multiplierFor(fill, [])
      if (multiplier == null) continue
      const gross = fill.quantity * fill.price * multiplier
      const amountGap = Math.abs(Math.abs(detail.amount) - gross)
      // The ledger amount may include commission and small fees; anything further apart is a different trade.
      const tolerance =
        (fill.commission ?? 0) + Math.max(LEDGER_AMOUNT_TOLERANCE_MIN, gross * LEDGER_AMOUNT_TOLERANCE_PCT)
      if (amountGap > tolerance) continue
      pairs.push({ detailId: detail.id, fillId: fill.id, score: dayGap * 1e12 + amountGap })
    }
  }
  // Closest pairs first; each ledger entry and each fill is matched at most once.
  pairs.sort((a, b) => a.score - b.score || a.detailId.localeCompare(b.detailId) || a.fillId.localeCompare(b.fillId))
  const usedFills = new Set<string>()
  const matched = new Set<string>()
  for (const pair of pairs) {
    if (matched.has(pair.detailId) || usedFills.has(pair.fillId)) continue
    matched.add(pair.detailId)
    usedFills.add(pair.fillId)
  }
  return matched
}

/** Instrument symbols Lokfi has seen in positions or fills, per broker. */
function knownInstruments(data: ActivityExportData): Set<string> {
  const known = new Set<string>()
  for (const p of data.positions) known.add(`${p.source}|${p.symbol}`)
  for (const t of data.brokerageTransactions) known.add(`${t.source}|${t.symbol}`)
  return known
}

/**
 * The lines of TRANSACTIONS from `start` to `end`, newest first. `exportDate`
 * decides which options have expired, whatever period is asked for.
 */
export function buildTransactionRows(
  data: ActivityExportData,
  exportDate: string,
  start: string,
  end = exportDate
): TransactionRow[] {
  const rows: TransactionRow[] = []
  const inWindow = (date: string) => date >= start && date <= end
  const lifecycleEvents: LifecycleEvent[] = []
  for (const detail of data.fundDetails) {
    const kind = fundDetailType(detail)
    if (kind && LIFECYCLE_TYPES.has(kind.type) && detail.symbol) {
      lifecycleEvents.push({
        source: detail.source,
        symbol: detail.symbol,
        date: detail.businessDate.slice(0, 10),
        type: kind.type,
      })
    }
  }
  const optionTypes = classifyOptionFills(data.brokerageTransactions, data.positions, lifecycleEvents, exportDate)
  const matchedLedgerTrades = matchLedgerTrades(data.fundDetails, data.brokerageTransactions)
  const instruments = knownInstruments(data)

  for (const fill of data.brokerageTransactions) {
    const date = tradeDate(fill.executedAt, fill.currency, fill.secType)
    if (!inWindow(date)) continue
    const option = optionTypes.get(fill.id)
    const { multiplier, note: multiplierNote } = multiplierFor(fill, data.positions)
    const signedQuantity = fill.action === 'BUY' ? fill.quantity : -fill.quantity
    const gross = multiplier == null ? undefined : -signedQuantity * fill.price * multiplier
    const fees = fill.commission ?? 0
    const isOption = isOptionFill(fill)
    rows.push({
      recordId: fill.id,
      kind: 'fill',
      sortKey: `${date}|${fill.executedAt}`,
      date,
      source: fill.source,
      type: option?.type ?? fill.action,
      symbol: isOption ? (fill.identifier ?? fill.symbol) : fill.symbol,
      quantity: signedQuantity,
      price: fill.price,
      currency: fill.currency,
      gross,
      fees,
      net: gross == null ? undefined : gross - fees,
      note: [
        fill.secType && fill.secType !== 'STK' ? fill.secType : '',
        isOption && !fill.identifier ? `underlying ${fill.symbol}` : '',
        option?.note,
        multiplierNote,
      ]
        .filter(Boolean)
        .join('; '),
    })
  }

  // Ledger trades are a fallback: dropped only when matched to a specific stored fill.
  for (const detail of data.fundDetails) {
    const date = detail.businessDate.slice(0, 10)
    if (!inWindow(date)) continue
    if (detail.classifiedType === 'TRADE') {
      if (matchedLedgerTrades.has(detail.id)) continue
      const action = detail.action ?? (detail.amount < 0 ? 'BUY' : 'SELL')
      const quantity = detail.quantity == null ? undefined : action === 'BUY' ? detail.quantity : -detail.quantity
      rows.push({
        recordId: detail.id,
        kind: 'ledger',
        sortKey: `${date}|${detail.businessDate}`,
        date,
        source: detail.source,
        type: action,
        symbol: detail.symbol,
        quantity,
        price: detail.price,
        currency: detail.currency,
        gross: detail.amount,
        fees: detail.commission,
        net: detail.amount,
        note: 'from cash ledger; no fill recorded',
      })
      continue
    }
    const kind = fundDetailType(detail)
    if (!kind) continue
    const isFee = kind.type === 'FEE' && detail.classifiedType === 'FEE'
    const net = isFee ? -Math.abs(detail.amount) : detail.amount
    rows.push({
      recordId: detail.id,
      kind: 'ledger',
      sortKey: `${date}|${detail.businessDate}`,
      date,
      source: detail.source,
      type: kind.type,
      // Ledger symbols are parsed from free-text descriptions; keep only known instruments.
      symbol: detail.symbol && instruments.has(`${detail.source}|${detail.symbol}`) ? detail.symbol : null,
      quantity: null,
      price: null,
      currency: detail.currency,
      gross: isFee ? 0 : detail.amount,
      fees: isFee ? Math.abs(detail.amount) : 0,
      net,
      note: kind.note,
    })
  }

  return rows.sort((a, b) => b.sortKey.localeCompare(a.sortKey))
}

function formatTransactions(data: ActivityExportData, windows: ExportWindows, usdRate: UsdRateLookup): string[] {
  const rows = buildTransactionRows(data, windows.exportDate, windows.transactionsWindowStart)
  const known = (input: number | null | undefined) => (input === null ? '' : raw(input))
  return [
    `TRANSACTIONS (${rows.length}; ${windows.transactionsWindowStart} to ${windows.exportDate}; newest first)`,
    row(TRANSACTION_HEADER),
    ...(rows.length === 0
      ? [NONE]
      : rows.map((r) =>
          row([
            r.date,
            r.source,
            r.type,
            r.symbol === undefined ? UNKNOWN : r.symbol,
            known(r.quantity),
            known(r.price),
            r.currency,
            amount(r.gross),
            amount(r.fees),
            amount(r.net),
            fxCell(usdRate(r.currency, r.date), r.currency),
            r.note,
          ])
        )),
  ]
}

// ── DISTRIBUTIONS ───────────────────────────────────────────────────────────

export interface Distribution {
  source: string
  symbol: string
  payDate: string
  currency: string
  gross: number
  tax: number
  /** The dividend and the tax entries and refunds grouped with it, each with its own date */
  entries: Array<{ recordId: string; date: string; amount: number; kind: 'dividend' | 'withholding' | 'refund' }>
}

const TAX_MATCH_WINDOW_DAYS = 7

function daysBetween(a: string, b: string): number {
  return Math.abs(parseIsoDate(a).getTime() - parseIsoDate(b).getTime()) / 86_400_000
}

/**
 * One row per dividend ledger entry (same-day regular and special dividends stay
 * separate). Each tax entry or refund is paired with the dividend for the same
 * symbol nearest in date (an earlier one on a tie); among same-day dividends, an
 * untaxed one first, then the largest tax with the largest dividend.
 */
function buildDistributions(fundDetails: BrokerageFundDetail[]): Distribution[] {
  const groupOf = (d: { source: string; symbol?: string; currency: string }) =>
    `${d.source}|${d.symbol ?? UNKNOWN}|${d.currency}`
  const payments = fundDetails
    .filter((d) => d.classifiedType === 'DIVIDEND')
    .sort((a, b) => a.businessDate.localeCompare(b.businessDate) || a.id.localeCompare(b.id))
    .map((d) => ({
      group: groupOf(d),
      taxed: false,
      distribution: {
        source: d.source,
        symbol: d.symbol ?? UNKNOWN,
        payDate: d.businessDate.slice(0, 10),
        currency: d.currency,
        gross: d.amount,
        tax: 0,
        entries: [{ recordId: d.id, date: d.businessDate.slice(0, 10), amount: d.amount, kind: 'dividend' }],
      } as Distribution,
    }))
  const taxes = fundDetails
    .filter((d) => d.classifiedType === 'DIVIDEND_TAX')
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) || a.id.localeCompare(b.id))
  for (const tax of taxes) {
    const date = tax.businessDate.slice(0, 10)
    const candidates = payments
      .filter((p) => p.group === groupOf(tax) && daysBetween(p.distribution.payDate, date) <= TAX_MATCH_WINDOW_DAYS)
      .sort(
        (a, b) =>
          daysBetween(a.distribution.payDate, date) - daysBetween(b.distribution.payDate, date) ||
          // Tax entries follow the payment they correct, so prefer an earlier payment on a tie.
          Number(a.distribution.payDate > date) - Number(b.distribution.payDate > date) ||
          Number(a.taxed) - Number(b.taxed) ||
          Math.abs(b.distribution.gross) - Math.abs(a.distribution.gross)
      )
    let payment = candidates[0]
    if (!payment) {
      payment = {
        group: groupOf(tax),
        taxed: false,
        distribution: {
          source: tax.source,
          symbol: tax.symbol ?? UNKNOWN,
          payDate: date,
          currency: tax.currency,
          gross: 0,
          tax: 0,
          entries: [],
        },
      }
      payments.push(payment)
    }
    // Tax entries are negative when withheld and positive when refunded.
    payment.distribution.tax += -tax.amount
    payment.taxed = true
    payment.distribution.entries.push({
      recordId: tax.id,
      date,
      amount: tax.amount,
      kind: tax.amount > 0 ? 'refund' : 'withholding',
    })
  }
  return payments.map((p) => p.distribution)
}

const DISTRIBUTION_HEADER = ['pay_date', 'symbol', 'gross_amount', 'withholding_tax', 'net_amount', 'currency']

export interface DistributionSummary {
  /** Newest first */
  payments: Distribution[]
  bySymbol: Array<{ month: string; symbol: string; currency: string; net: number }>
  /** `unconverted` lists currencies left out of `usd` for want of a rate */
  byMonth: Array<{ month: string; usd: number; unconverted: string[] }>
}

export function buildDistributionSummary(
  data: ActivityExportData,
  windows: ExportWindows,
  usdRate: UsdRateLookup
): DistributionSummary {
  const payments = buildDistributions(data.fundDetails)
    .filter((d) => d.payDate >= windows.distributionsWindowStart && d.payDate <= windows.exportDate)
    .sort((a, b) => b.payDate.localeCompare(a.payDate) || a.symbol.localeCompare(b.symbol) || b.gross - a.gross)

  const bySymbolMonth = new Map<string, { month: string; symbol: string; currency: string; net: number }>()
  const byMonth = new Map<string, { usd: number; unconverted: Set<string> }>()
  for (const d of payments) {
    const month = d.payDate.slice(0, 7)
    const net = d.gross - d.tax
    const key = `${month}|${d.symbol}|${d.currency}`
    const symbolTotal = bySymbolMonth.get(key) ?? { month, symbol: d.symbol, currency: d.currency, net: 0 }
    symbolTotal.net += net
    bySymbolMonth.set(key, symbolTotal)

    const monthTotal = byMonth.get(month) ?? { usd: 0, unconverted: new Set<string>() }
    const rate = usdRate(d.currency, d.payDate)
    if (rate == null) monthTotal.unconverted.add(d.currency)
    else monthTotal.usd += net * rate
    byMonth.set(month, monthTotal)
  }

  return {
    payments,
    bySymbol: [...bySymbolMonth.values()].sort(
      (a, b) =>
        b.month.localeCompare(a.month) || a.symbol.localeCompare(b.symbol) || a.currency.localeCompare(b.currency)
    ),
    byMonth: [...byMonth.entries()]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([month, { usd, unconverted }]) => ({ month, usd, unconverted: [...unconverted].sort() })),
  }
}

function formatDistributions(data: ActivityExportData, windows: ExportWindows, usdRate: UsdRateLookup): string[] {
  const { payments, bySymbol, byMonth } = buildDistributionSummary(data, windows, usdRate)
  const orNone = (rows: string[]) => (rows.length === 0 ? [NONE] : rows)
  return [
    `DISTRIBUTIONS (${payments.length}; ${windows.distributionsWindowStart} to ${windows.exportDate}; newest first)`,
    row(DISTRIBUTION_HEADER),
    ...orNone(
      payments.map((d) =>
        row([d.payDate, d.symbol, amount(d.gross), amount(d.tax), amount(d.gross - d.tax), d.currency])
      )
    ),
    '',
    'DISTRIBUTIONS MONTHLY NET BY SYMBOL (newest first)',
    row(['month', 'symbol', 'currency', 'net_amount']),
    ...orNone(bySymbol.map((total) => row([total.month, total.symbol, total.currency, amount(total.net)]))),
    '',
    'DISTRIBUTIONS MONTHLY PORTFOLIO TOTAL (USD, newest first)',
    row(['month', 'net_amount_usd', 'note']),
    ...orNone(
      byMonth.map(({ month, usd, unconverted }) =>
        row([month, amount(usd), unconverted.length ? `excludes ${unconverted.join(', ')} (no cached FX rate)` : ''])
      )
    ),
  ]
}

// ── OPEN OPTIONS ────────────────────────────────────────────────────────────

const OPEN_OPTIONS_HEADER = [
  'symbol',
  'side',
  'contracts',
  'strike',
  'expiry',
  'cost_basis',
  'current_mark',
  'cash_required_if_assigned',
]

/** What happens to a short option when it is assigned */
export type AssignmentNeed =
  | { kind: 'long' }
  /** The contract is not recorded */
  | { kind: 'unknown' }
  | { kind: 'put'; cash: number }
  | { kind: 'covered_call' }
  | { kind: 'uncovered_call'; sharesMissing: number }

export interface OpenOption {
  position: BrokeragePosition
  contract?: OccContract
  side: 'long' | 'short'
  contracts: number
  /** Units per contract used for the amounts below */
  multiplier: number
  /** The broker did not give the multiplier, so the usual one is used */
  multiplierAssumed: boolean
  costBasis: number
  mark?: number
  assignment: AssignmentNeed
}

/** Open option positions, the first to expire first. */
export function buildOpenOptions(data: Pick<ActivityExportData, 'positions'>): OpenOption[] {
  const options = data.positions
    .filter((p) => isOptionPosition(p) && p.quantity !== 0)
    .map((position) => ({ position, contract: parseOcc(position.identifier) }))
    .sort(
      (a, b) =>
        (a.contract?.expiry ?? '9999').localeCompare(b.contract?.expiry ?? '9999') ||
        (a.position.identifier ?? a.position.symbol).localeCompare(b.position.identifier ?? b.position.symbol)
    )

  // Shares available to cover short calls, per source + underlying, used up in expiry order.
  const coverShares = new Map<string, number>()
  for (const p of data.positions) {
    if ((p.secType ?? 'STK') === 'STK' && p.quantity > 0) {
      const key = `${p.source}|${p.symbol}`
      coverShares.set(key, (coverShares.get(key) ?? 0) + p.quantity)
    }
  }

  return options.map(({ position, contract }): OpenOption => {
    const contracts = Math.abs(position.quantity)
    const multiplier = position.multiplier ?? DEFAULT_OPTION_MULTIPLIER
    const mark =
      position.marketValue == null || !Number.isFinite(position.marketValue)
        ? undefined
        : Math.abs(position.marketValue) / (contracts * multiplier)

    let assignment: AssignmentNeed
    if (position.quantity > 0) assignment = { kind: 'long' }
    else if (!contract) assignment = { kind: 'unknown' }
    else if (contract.right === 'P') assignment = { kind: 'put', cash: contract.strike * contracts * multiplier }
    else {
      const underlying = contract.root || position.symbol
      const key = `${position.source}|${underlying}`
      const needed = contracts * multiplier
      const available = coverShares.get(key) ?? 0
      coverShares.set(key, Math.max(0, available - needed))
      assignment =
        available >= needed ? { kind: 'covered_call' } : { kind: 'uncovered_call', sharesMissing: needed - available }
    }

    return {
      position,
      contract,
      side: position.quantity < 0 ? 'short' : 'long',
      contracts,
      multiplier,
      multiplierAssumed: position.multiplier == null,
      costBasis: position.quantity * position.avgCost * multiplier,
      mark,
      assignment,
    }
  })
}

function assignmentCell(need: AssignmentNeed): string {
  switch (need.kind) {
    case 'long':
      return 'n/a (long)'
    case 'unknown':
      return UNKNOWN
    case 'put':
      return amount(need.cash)
    case 'covered_call':
      return '0 (covered call; delivers shares)'
    case 'uncovered_call':
      return `${UNKNOWN} (call short ${need.sharesMissing} shares at assignment)`
  }
}

function formatOpenOptions(data: ActivityExportData, windows: ExportWindows): string[] {
  const options = buildOpenOptions(data)
  return [
    `OPEN OPTIONS (${options.length}; as of ${windows.exportDate})`,
    row(OPEN_OPTIONS_HEADER),
    ...(options.length === 0
      ? [NONE]
      : options.map(({ position, contract, side, contracts, costBasis, mark, assignment }) =>
          row([
            position.identifier ?? position.symbol,
            side,
            raw(contracts),
            contract ? raw(contract.strike) : UNKNOWN,
            contract?.expiry ?? UNKNOWN,
            amount(costBasis),
            amount(mark),
            assignmentCell(assignment),
          ])
        )),
  ]
}

// ── Public API ──────────────────────────────────────────────────────────────

type UsdRateLookup = ReturnType<typeof createUsdRateLookup>

export function formatSummaryLine(windows: ExportWindows): string {
  return row([
    `export_date=${windows.exportDate}`,
    `transactions_window_start=${windows.transactionsWindowStart}`,
    `distributions_window_start=${windows.distributionsWindowStart}`,
  ])
}

export function formatActivitySections(data: ActivityExportData, exportedAt: Date): string[] {
  const windows = getExportWindows(exportedAt)
  const usdRate = createUsdRateLookup(data.fxRates)
  return [
    ...formatTransactions(data, windows, usdRate),
    '',
    ...formatDistributions(data, windows, usdRate),
    '',
    ...formatOpenOptions(data, windows),
  ]
}
