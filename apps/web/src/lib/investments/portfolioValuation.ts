/**
 * The single place that turns stored broker records into a portfolio value.
 * The overview, the daily history and every export must agree, so they all
 * read totals and data gaps from here. The rules are in
 * docs/portfolio-valuation.md.
 */

import type { BrokerageAccount, BrokeragePosition } from '@lokfi/brokerage-core'
import type { CurrencyOption } from '../../pages/investments/currencyPreference'
import { tryConvertAmount } from '../fx/convert'

/** Overall and segment cash are rounded separately by the broker. */
export const CASH_TOLERANCE = 0.05
/** Lokfi's daily FX rate differs slightly from the rate the broker used. */
export const BROKER_TOLERANCE_PCT = 0.005
export const BROKER_TOLERANCE_MIN = 1
/** Long enough that Friday's close is not reported as stale over a weekend. */
export const STALE_AFTER_MS = 72 * 60 * 60 * 1000

export type ValuationIssue =
  /** Left out of the total */
  | { kind: 'missing_mark'; source: string; symbols: string[] }
  | { kind: 'missing_cash'; source: string; currency?: string }
  | { kind: 'missing_fx'; currency: string }
  /** Included in the total, but worth checking */
  | { kind: 'stale'; source: string; since: string }
  | { kind: 'cash_mismatch'; source: string; currency: string; difference: number }
  | { kind: 'broker_mismatch'; source: string; currency: string; difference: number }

export interface CurrencySubtotal {
  currency: string
  positions: number
  cash: number
}

/** Money in one place: a broker, one of its segments if it has any, and a currency */
export interface CashPart {
  source: string
  segType?: string
  currency: string
  amount: number
  /** In the valuation's currency. Null without an exchange rate, and then it is not in the total. */
  converted: number | null
}

export interface PortfolioValuation {
  currency: CurrencyOption
  /** Null when "Original" is selected and several currencies are held: they cannot be added. */
  total: number | null
  /** The cash part of `total`; null in the same case. */
  cash: number | null
  /** Where `cash` is held. Zero and unknown balances are left out. */
  cashParts: CashPart[]
  /** Money invested in funds by broker and currency. Part of `total` as holdings, never of `cash`. */
  fundParts: CashPart[]
  /** Unconverted amounts for each currency */
  subtotals: CurrencySubtotal[]
  /** False when something held is missing from the total */
  complete: boolean
  issues: ValuationIssue[]
  /** Sources whose total was compared with the one the broker reports, whether or not it matched */
  comparedSources: string[]
}

const isNumber = (value: number | null | undefined): value is number => value != null && Number.isFinite(value)

/**
 * Signed value of a position in its own currency, or null when the broker gave
 * no mark. Broker market values already include the contract multiplier and
 * quantity. A future is worth its open profit or loss, not its notional value.
 */
export function valuePosition(position: BrokeragePosition): number | null {
  if (position.quantity === 0) return 0
  if (position.secType === 'FUT') return isNumber(position.unrealizedPnl) ? position.unrealizedPnl : null
  if (!isNumber(position.marketValue)) return null
  return position.quantity < 0 ? -Math.abs(position.marketValue) : position.marketValue
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const group = groups.get(key(item))
    if (group) group.push(item)
    else groups.set(key(item), [item])
  }
  return groups
}

/**
 * The cash rows of one source and currency that count: its segments, or its
 * overall balance when the segments are not complete enough to replace it.
 */
export function countedCashRows<T extends { segType?: string }>(
  rows: T[],
  balanceOf: (row: T) => number | null | undefined
): T[] {
  const segments = rows.filter((row) => row.segType)
  const overall = rows.filter((row) => !row.segType)
  // Without the securities segment the list is partial and cannot replace an overall balance.
  const segmentsComplete =
    segments.every((row) => isNumber(balanceOf(row))) && segments.some((row) => row.segType === 'SEC')
  if (overall.some((row) => isNumber(balanceOf(row))) && !segmentsComplete) return overall
  return segments.length > 0 ? segments : overall
}

/** Count one source's cash in one currency once, from its segments or its overall balance. */
function selectCash(rows: BrokerageAccount[]): {
  counted: BrokerageAccount[]
  amount: number
  missing: boolean
  difference: number
} {
  const counted = countedCashRows(rows, (row) => row.cashBalance)
  const known = counted.map((row) => row.cashBalance).filter(isNumber)
  const amount = known.reduce((sum, cash) => sum + cash, 0)
  const overall = rows.find((row) => !row.segType)?.cashBalance
  return {
    counted,
    amount,
    missing: known.length === 0 || known.length < counted.length,
    difference: isNumber(overall) ? amount - overall : 0,
  }
}

/** The broker's own total for a source, from its segments or its overall record. */
function brokerTotals(rows: BrokerageAccount[]): Array<{ currency: string; amount: number }> {
  const reported = rows.filter((row) => isNumber(row.netLiquidation))
  const segments = reported.filter((row) => row.segType)
  const chosen = segments.some((row) => row.segType === 'SEC') ? segments : reported.filter((row) => !row.segType)
  return chosen.map((row) => ({ currency: row.currency, amount: row.netLiquidation as number }))
}

/** Sum amounts in one currency, or null when a rate is missing. */
function sumIn(
  currency: string,
  amounts: Array<{ currency: string; amount: number }>,
  fxRates: Record<string, number> | null
): number | null {
  let sum = 0
  for (const item of amounts) {
    const converted = tryConvertAmount(item.amount, item.currency, currency, fxRates)
    if (converted === null) return null
    sum += converted
  }
  return sum
}

export function valuePortfolio({
  positions,
  accounts,
  currency,
  fxRates,
  asOf,
}: {
  positions: BrokeragePosition[]
  accounts: BrokerageAccount[]
  currency: CurrencyOption
  /** Rates relative to USD */
  fxRates: Record<string, number> | null
  asOf: Date
}): PortfolioValuation {
  const issues: ValuationIssue[] = []
  const comparedSources: string[] = []
  const cashParts: CashPart[] = []
  const fundParts: CashPart[] = []
  const partOf = (source: string, segType: string | undefined, code: string, amount: number): CashPart => ({
    source,
    segType,
    currency: code,
    amount,
    converted: currency === 'Original' ? amount : tryConvertAmount(amount, code, currency, fxRates),
  })
  const byCurrency = new Map<string, CurrencySubtotal>()
  const add = (code: string, part: 'positions' | 'cash', amount: number) => {
    if (amount === 0) return
    const subtotal = byCurrency.get(code) ?? { currency: code, positions: 0, cash: 0 }
    subtotal[part] += amount
    byCurrency.set(code, subtotal)
  }

  const positionsBySource = groupBy(positions, (position) => position.source)
  const accountsBySource = groupBy(accounts, (account) => account.source)

  for (const source of [...new Set([...positionsBySource.keys(), ...accountsBySource.keys()])].sort()) {
    const held = positionsBySource.get(source) ?? []
    const rows = accountsBySource.get(source) ?? []
    const amounts: Array<{ currency: string; amount: number }> = []
    const unmarked: string[] = []
    let missingCash = false

    for (const position of held) {
      const amount = valuePosition(position)
      if (amount === null) {
        unmarked.push(position.symbol)
        continue
      }
      amounts.push({ currency: position.currency, amount })
      add(position.currency, 'positions', amount)
    }
    const funds = held.filter((position) => position.secType === 'FUND')
    for (const [code, group] of groupBy(funds, (position) => position.currency)) {
      const amount = group.reduce((sum, position) => sum + (valuePosition(position) ?? 0), 0)
      if (amount !== 0) fundParts.push(partOf(source, undefined, code, amount))
    }
    if (unmarked.length > 0) issues.push({ kind: 'missing_mark', source, symbols: unmarked })

    if (rows.length === 0) {
      missingCash = true
      issues.push({ kind: 'missing_cash', source })
    }
    for (const [code, currencyRows] of groupBy(rows, (row) => row.currency)) {
      const { counted, amount, missing, difference } = selectCash(currencyRows)
      for (const { segType, cashBalance } of counted) {
        if (isNumber(cashBalance) && cashBalance !== 0) cashParts.push(partOf(source, segType, code, cashBalance))
      }
      amounts.push({ currency: code, amount })
      add(code, 'cash', amount)
      if (missing) {
        missingCash = true
        issues.push({ kind: 'missing_cash', source, currency: code })
      }
      if (Math.abs(difference) > CASH_TOLERANCE) {
        issues.push({ kind: 'cash_mismatch', source, currency: code, difference })
      }
    }

    // Only compare with the broker when nothing is known to be missing.
    const reported = brokerTotals(rows)
    if (reported.length > 0 && unmarked.length === 0 && !missingCash) {
      const base = reported[0].currency
      const brokerTotal = sumIn(base, reported, fxRates)
      const ownTotal = sumIn(base, amounts, fxRates)
      if (brokerTotal !== null && ownTotal !== null) {
        comparedSources.push(source)
        const tolerance = Math.max(BROKER_TOLERANCE_MIN, Math.abs(brokerTotal) * BROKER_TOLERANCE_PCT)
        const difference = ownTotal - brokerTotal
        if (Math.abs(difference) > tolerance) {
          issues.push({ kind: 'broker_mismatch', source, currency: base, difference })
        }
      }
    }

    const fetched = [...held, ...rows].map((row) => Date.parse(row.updatedAt)).filter(Number.isFinite)
    const oldest = fetched.reduce((min, time) => Math.min(min, time), Number.POSITIVE_INFINITY)
    if (Number.isFinite(oldest) && asOf.getTime() - oldest > STALE_AFTER_MS) {
      issues.push({ kind: 'stale', source, since: new Date(oldest).toISOString() })
    }
  }

  const subtotals = [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency))
  let total: number | null = 0
  let cash: number | null = 0
  if (currency === 'Original') {
    if (subtotals.length > 1) {
      total = null
      cash = null
    } else if (subtotals.length === 1) {
      total = subtotals[0].positions + subtotals[0].cash
      cash = subtotals[0].cash
    }
  } else {
    for (const subtotal of subtotals) {
      const convertedPositions = tryConvertAmount(subtotal.positions, subtotal.currency, currency, fxRates)
      const convertedCash = tryConvertAmount(subtotal.cash, subtotal.currency, currency, fxRates)
      if (convertedPositions === null || convertedCash === null) {
        issues.push({ kind: 'missing_fx', currency: subtotal.currency })
        continue
      }
      total += convertedPositions + convertedCash
      cash += convertedCash
    }
  }

  return {
    currency,
    total,
    cash,
    cashParts,
    fundParts,
    subtotals,
    complete: !issues.some(({ kind }) => kind === 'missing_mark' || kind === 'missing_cash' || kind === 'missing_fx'),
    issues,
    comparedSources,
  }
}

const SOURCE_NAMES: Record<string, string> = { tiger: 'Tiger', cdc: 'Crypto.com' }

/** Plain-language text for a valuation issue */
export function describeValuationIssue(issue: ValuationIssue): string {
  const source = 'source' in issue ? (SOURCE_NAMES[issue.source] ?? issue.source) : ''
  const money = (amount: number) =>
    Math.abs(amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  switch (issue.kind) {
    case 'missing_mark': {
      const names = [...new Set(issue.symbols)]
      const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '')
      return `Not included: ${shown} (no price from ${source})`
    }
    case 'missing_cash':
      return `Not included: ${source}${issue.currency ? ` ${issue.currency}` : ''} cash (balance not available)`
    case 'missing_fx':
      return `Not included: ${issue.currency} amounts (no exchange rate)`
    case 'stale':
      return `${source} data is from ${new Date(issue.since).toLocaleDateString()}. Sync to update it.`
    case 'cash_mismatch':
      return `${source} reports two different ${issue.currency} cash balances, ${money(issue.difference)} apart`
    case 'broker_mismatch':
      return `${issue.currency} ${money(issue.difference)} ${issue.difference > 0 ? 'above' : 'below'} the total ${source} reports`
  }
}
