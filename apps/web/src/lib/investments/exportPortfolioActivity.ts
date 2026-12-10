import type { BrokerageFundDetail, BrokeragePosition, BrokerageTransaction } from '@lokfi/brokerage-core'
import type { FxRateRecord } from '../db/db'

/**
 * Pipe-delimited activity sections for the portfolio text export:
 * TRANSACTIONS, DISTRIBUTIONS and OPEN OPTIONS.
 *
 * Every value is formatted explicitly from known fields; raw records, IDs and
 * free-text broker descriptions are never serialized.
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

function tradeDate(executedAt: string, currency: string, secType?: string): string {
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

/**
 * USD per one unit of `currency`, from locally cached daily rates: the nearest
 * cached date on or before `date`, otherwise the earliest later one.
 * Never fetches rates.
 */
export function createUsdRateLookup(fxRates: FxRateRecord[]) {
  const sorted = [...fxRates].sort((a, b) => a.date.localeCompare(b.date))
  return (currency: string, date: string): number | undefined => {
    if (currency === 'USD') return 1
    let before: number | undefined
    let after: number | undefined
    for (const record of sorted) {
      const from = unitsPerBase(record, currency)
      const usd = unitsPerBase(record, 'USD')
      if (from == null || usd == null) continue
      const rate = usd / from
      if (record.date <= date) before = rate
      else if (after == null) after = rate
    }
    return before ?? after
  }
}

function fxCell(rate: number | undefined, currency: string): string {
  if (currency === 'USD') return ''
  return rate == null ? UNKNOWN : amount(Number(rate.toPrecision(8)))
}

// ── Options ─────────────────────────────────────────────────────────────────

interface OccContract {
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

function isOptionPosition(position: BrokeragePosition): boolean {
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

/**
 * Label option fills as OPTION_OPEN / OPTION_CLOSE by replaying fills per contract.
 * The position before the first recorded fill is anchored to the current
 * position (current quantity minus all recorded fills). Contracts that are no
 * longer held and have passed expiry are assumed to have opened within the
 * recorded history, since expiry or assignment removed them without a fill.
 */
function classifyOptionFills(
  transactions: BrokerageTransaction[],
  positions: BrokeragePosition[],
  exportDate: string
): Map<string, ClassifiedFill> {
  const current = new Map<string, number>()
  for (const position of positions.filter(isOptionPosition)) {
    const keys = [contractKey(position.source, undefined, position.symbol)]
    if (position.identifier) keys.push(contractKey(position.source, position.identifier, position.symbol))
    for (const key of keys) current.set(key, (current.get(key) ?? 0) + position.quantity)
  }

  const byContract = new Map<string, BrokerageTransaction[]>()
  for (const transaction of transactions.filter(isOptionFill)) {
    const key = contractKey(transaction.source, transaction.identifier, transaction.symbol)
    byContract.set(key, [...(byContract.get(key) ?? []), transaction])
  }

  const result = new Map<string, ClassifiedFill>()
  for (const [key, fills] of byContract) {
    fills.sort((a, b) => a.executedAt.localeCompare(b.executedAt) || a.id.localeCompare(b.id))
    const signed = (t: BrokerageTransaction) => (t.action === 'BUY' ? t.quantity : -t.quantity)
    const total = fills.reduce((sum, t) => sum + signed(t), 0)
    const held = current.get(key)
    const contract = parseOcc(fills[0].identifier)
    const expiredAndGone = held == null && contract != null && contract.expiry < exportDate
    let running = expiredAndGone ? 0 : (held ?? 0) - total
    const baseNote = fills[0].identifier ? '' : 'open/close inferred per underlying'
    for (const fill of fills) {
      const change = signed(fill)
      const opens = running === 0 || Math.sign(running) === Math.sign(change)
      const crosses = !opens && Math.abs(change) > Math.abs(running)
      result.set(fill.id, {
        type: opens ? 'OPTION_OPEN' : 'OPTION_CLOSE',
        note: [baseNote, crosses ? `closes ${Math.abs(running)} and opens ${Math.abs(running + change)}` : '']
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
  'settle_date',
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

interface TransactionRow {
  sortKey: string
  cells: Array<string | number | undefined>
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

function formatTransactions(data: ActivityExportData, windows: ExportWindows, usdRate: UsdRateLookup): string[] {
  const rows: TransactionRow[] = []
  const inWindow = (date: string) => date >= windows.transactionsWindowStart && date <= windows.exportDate
  const optionTypes = classifyOptionFills(data.brokerageTransactions, data.positions, windows.exportDate)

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
      sortKey: `${date}|${fill.executedAt}`,
      cells: [
        date,
        UNKNOWN,
        fill.source,
        option?.type ?? fill.action,
        isOption ? (fill.identifier ?? fill.symbol) : fill.symbol,
        raw(signedQuantity),
        raw(fill.price),
        fill.currency,
        amount(gross),
        amount(fees),
        amount(gross == null ? undefined : gross - fees),
        fxCell(usdRate(fill.currency, date), fill.currency),
        [
          fill.secType && fill.secType !== 'STK' ? fill.secType : '',
          isOption && !fill.identifier ? `underlying ${fill.symbol}; OCC symbol not recorded` : '',
          option?.note,
          multiplierNote,
        ]
          .filter(Boolean)
          .join('; '),
      ],
    })
  }

  // Ledger trades are only a fallback when no fills are stored for that symbol (mirrors the unified view).
  const fillSymbols = new Set(data.brokerageTransactions.map((t) => `${t.source}|${t.symbol}`))
  for (const detail of data.fundDetails) {
    const date = detail.businessDate.slice(0, 10)
    if (!inWindow(date)) continue
    if (detail.classifiedType === 'TRADE') {
      if (fillSymbols.has(`${detail.source}|${detail.symbol ?? ''}`)) continue
      const action = detail.action ?? (detail.amount < 0 ? 'BUY' : 'SELL')
      const quantity = detail.quantity == null ? undefined : action === 'BUY' ? detail.quantity : -detail.quantity
      rows.push({
        sortKey: `${date}|${detail.businessDate}`,
        cells: [
          date,
          UNKNOWN,
          detail.source,
          action,
          detail.symbol ?? UNKNOWN,
          raw(quantity),
          raw(detail.price),
          detail.currency,
          amount(detail.amount),
          detail.commission == null ? UNKNOWN : amount(detail.commission),
          amount(detail.amount),
          fxCell(usdRate(detail.currency, date), detail.currency),
          'from cash ledger; no fill recorded',
        ],
      })
      continue
    }
    const kind = fundDetailType(detail)
    if (!kind) continue
    const isFee = kind.type === 'FEE' && detail.classifiedType === 'FEE'
    const net = isFee ? -Math.abs(detail.amount) : detail.amount
    rows.push({
      sortKey: `${date}|${detail.businessDate}`,
      cells: [
        date,
        UNKNOWN,
        detail.source,
        kind.type,
        detail.symbol ?? '',
        '',
        '',
        detail.currency,
        isFee ? '0' : amount(detail.amount),
        isFee ? amount(Math.abs(detail.amount)) : '0',
        amount(net),
        fxCell(usdRate(detail.currency, date), detail.currency),
        kind.note,
      ],
    })
  }

  rows.sort((a, b) => b.sortKey.localeCompare(a.sortKey))
  return [
    `TRANSACTIONS (${rows.length}; ${windows.transactionsWindowStart} to ${windows.exportDate}; newest first)`,
    row(TRANSACTION_HEADER),
    ...(rows.length === 0 ? [NONE] : rows.map((r) => row(r.cells))),
  ]
}

// ── DISTRIBUTIONS ───────────────────────────────────────────────────────────

interface Distribution {
  source: string
  symbol: string
  payDate: string
  currency: string
  gross: number
  tax: number
}

const TAX_MATCH_WINDOW_DAYS = 7

function daysBetween(a: string, b: string): number {
  return Math.abs(parseIsoDate(a).getTime() - parseIsoDate(b).getTime()) / 86_400_000
}

/** Pair dividend tax ledger entries with the dividend payment for the same symbol. */
function buildDistributions(fundDetails: BrokerageFundDetail[]): Distribution[] {
  const payments = new Map<string, Distribution>()
  const keyOf = (d: BrokerageFundDetail, date: string) => `${d.source}|${d.symbol ?? ''}|${d.currency}|${date}`
  const dividends = fundDetails.filter((d) => d.classifiedType === 'DIVIDEND')
  const taxes = fundDetails.filter((d) => d.classifiedType === 'DIVIDEND_TAX')
  for (const dividend of dividends) {
    const payDate = dividend.businessDate.slice(0, 10)
    const key = keyOf(dividend, payDate)
    const payment = payments.get(key) ?? {
      source: dividend.source,
      symbol: dividend.symbol ?? UNKNOWN,
      payDate,
      currency: dividend.currency,
      gross: 0,
      tax: 0,
    }
    payment.gross += dividend.amount
    payments.set(key, payment)
  }
  for (const tax of taxes) {
    const date = tax.businessDate.slice(0, 10)
    let payment = payments.get(keyOf(tax, date))
    if (!payment) {
      payment = [...payments.values()]
        .filter(
          (p) =>
            p.source === tax.source &&
            p.symbol === (tax.symbol ?? UNKNOWN) &&
            p.currency === tax.currency &&
            daysBetween(p.payDate, date) <= TAX_MATCH_WINDOW_DAYS
        )
        .sort((a, b) => daysBetween(a.payDate, date) - daysBetween(b.payDate, date))[0]
    }
    if (!payment) {
      payment = {
        source: tax.source,
        symbol: tax.symbol ?? UNKNOWN,
        payDate: date,
        currency: tax.currency,
        gross: 0,
        tax: 0,
      }
      payments.set(keyOf(tax, date), payment)
    }
    // Tax entries are negative when withheld and positive when refunded.
    payment.tax += -tax.amount
  }
  return [...payments.values()]
}

const DISTRIBUTION_HEADER = [
  'ex_date',
  'pay_date',
  'symbol',
  'shares_held',
  'per_share_amount',
  'gross_amount',
  'withholding_tax',
  'net_amount',
  'currency',
  'classification',
]

function formatDistributions(data: ActivityExportData, windows: ExportWindows, usdRate: UsdRateLookup): string[] {
  const distributions = buildDistributions(data.fundDetails)
    .filter((d) => d.payDate >= windows.distributionsWindowStart && d.payDate <= windows.exportDate)
    .sort((a, b) => b.payDate.localeCompare(a.payDate) || a.symbol.localeCompare(b.symbol))

  const lines = [
    `DISTRIBUTIONS (${distributions.length}; ${windows.distributionsWindowStart} to ${windows.exportDate}; newest first)`,
    row(DISTRIBUTION_HEADER),
  ]
  if (distributions.length === 0) lines.push(NONE)
  for (const d of distributions) {
    lines.push(
      row([
        UNKNOWN,
        d.payDate,
        d.symbol,
        UNKNOWN,
        UNKNOWN,
        amount(d.gross),
        amount(d.tax),
        amount(d.gross - d.tax),
        d.currency,
        UNKNOWN,
      ])
    )
  }

  const bySymbolMonth = new Map<string, { month: string; symbol: string; currency: string; net: number }>()
  const byMonth = new Map<string, { usd: number; unconverted: Set<string> }>()
  for (const d of distributions) {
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

  lines.push(
    '',
    'DISTRIBUTIONS MONTHLY NET BY SYMBOL (newest first)',
    row(['month', 'symbol', 'currency', 'net_amount'])
  )
  if (bySymbolMonth.size === 0) lines.push(NONE)
  for (const total of [...bySymbolMonth.values()].sort(
    (a, b) => b.month.localeCompare(a.month) || a.symbol.localeCompare(b.symbol) || a.currency.localeCompare(b.currency)
  )) {
    lines.push(row([total.month, total.symbol, total.currency, amount(total.net)]))
  }

  lines.push('', 'DISTRIBUTIONS MONTHLY PORTFOLIO TOTAL (USD, newest first)', row(['month', 'net_amount_usd', 'note']))
  if (byMonth.size === 0) lines.push(NONE)
  for (const [month, total] of [...byMonth.entries()].sort(([a], [b]) => b.localeCompare(a))) {
    const unconverted = [...total.unconverted].sort()
    lines.push(
      row([
        month,
        amount(total.usd),
        unconverted.length ? `excludes ${unconverted.join(', ')} (no cached FX rate)` : '',
      ])
    )
  }
  return lines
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

function formatOpenOptions(data: ActivityExportData, windows: ExportWindows): string[] {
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

  const lines = [`OPEN OPTIONS (${options.length}; as of ${windows.exportDate})`, row(OPEN_OPTIONS_HEADER)]
  if (options.length === 0) lines.push(NONE)
  for (const { position, contract } of options) {
    const contracts = Math.abs(position.quantity)
    const multiplier = position.multiplier ?? DEFAULT_OPTION_MULTIPLIER
    const short = position.quantity < 0
    const mark =
      position.marketValue == null || !Number.isFinite(position.marketValue)
        ? undefined
        : Math.abs(position.marketValue) / (contracts * multiplier)

    let cashRequired: string
    if (!short) cashRequired = 'n/a (long)'
    else if (!contract) cashRequired = UNKNOWN
    else if (contract.right === 'P') cashRequired = amount(contract.strike * contracts * multiplier)
    else {
      const underlying = contract.root || position.symbol
      const key = `${position.source}|${underlying}`
      const needed = contracts * multiplier
      const available = coverShares.get(key) ?? 0
      coverShares.set(key, Math.max(0, available - needed))
      cashRequired =
        available >= needed
          ? '0 (covered call; delivers shares)'
          : `${UNKNOWN} (call short ${needed - available} shares at assignment)`
    }

    lines.push(
      row([
        position.identifier ?? position.symbol,
        short ? 'short' : 'long',
        raw(contracts),
        contract ? raw(contract.strike) : UNKNOWN,
        contract?.expiry ?? UNKNOWN,
        amount(position.quantity * position.avgCost * multiplier),
        amount(mark),
        cashRequired,
      ])
    )
  }
  return lines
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
