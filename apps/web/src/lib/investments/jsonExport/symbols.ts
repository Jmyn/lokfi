/**
 * Tiger's ledger has no symbol field: Lokfi cuts the symbol from a description,
 * which can also be other text, such as "TRANSFER FROM ACCOUNT ...". Only symbols
 * that are certain to name an instrument may reach the file.
 */
import type { PortfolioExportData } from '../exportPortfolio'

/** The start of a "Buy-AVGO" entry. The adapter sets an action for any text that begins with Buy or Sell. */
const TRADED_TICKER = /^(?!BUY|SELL)[A-Z0-9]{1,6}(\.[A-Z]{1,2})?$/
/** Crypto.com sends tokens and pairs in fields of their own. */
const TOKEN = /^[A-Z0-9]{1,12}(_[A-Z0-9]{1,12})?$/

/** Returns the symbol, or null if it may be other text. */
export type SafeSymbol = (source: string, symbol: string | null | undefined) => string | null

export function createSafeSymbol({ positions, brokerageTransactions, fundDetails }: PortfolioExportData): SafeSymbol {
  const known = new Set([...positions, ...brokerageTransactions].map(({ source, symbol }) => `${source}|${symbol}`))
  for (const { source, symbol, classifiedType, action } of fundDetails) {
    if (symbol && classifiedType === 'TRADE' && action && TRADED_TICKER.test(symbol)) known.add(`${source}|${symbol}`)
  }
  return (source, symbol) => {
    if (!symbol) return null
    return known.has(`${source}|${symbol}`) || (source === 'cdc' && TOKEN.test(symbol)) ? symbol : null
  }
}

/** The same for a security key such as `STK:AVGO` */
export const safeSecurityKey = (safeSymbol: SafeSymbol, source: string, key: string | null | undefined) =>
  key && safeSymbol(source, key.slice(key.indexOf(':') + 1)) ? key : null
