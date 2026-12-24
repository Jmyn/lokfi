/** Wording, number formats and styles shared by the Review and Strategies tabs */
import type { PortfolioEventType } from '../../lib/db/portfolioHistory'

export const TYPE_LABELS: Record<PortfolioEventType, string> = {
  BUY: 'Buy',
  SELL: 'Sell',
  DIVIDEND: 'Dividend',
  DIVIDEND_TAX: 'Dividend tax',
  INTEREST: 'Interest',
  FEE: 'Fee',
  REBATE: 'Rebate',
  DEPOSIT: 'Deposit',
  WITHDRAWAL: 'Withdrawal',
  TRANSFER_IN: 'Transfer in',
  TRANSFER_OUT: 'Transfer out',
  CURRENCY_EXCHANGE: 'Currency exchange',
  CORPORATE_ACTION: 'Corporate action',
  OPTION_ASSIGNMENT: 'Option assignment',
  OPTION_EXERCISE: 'Option exercise',
  OPTION_EXPIRY: 'Option expiry',
  UNKNOWN: 'Not classified',
}

export const SOURCE_NAMES: Record<string, string> = { tiger: 'Tiger', cdc: 'Crypto.com' }

export const number = (value: number, digits = 8) => value.toLocaleString('en-US', { maximumFractionDigits: digits })
export const money = (value: number | undefined, currency: string) =>
  value === undefined
    ? 'Unknown'
    : `${value < 0 ? '−' : ''}${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`

export const buttonClass =
  'text-sm px-3 py-1.5 rounded-full border transition-colors hover:border-amber-500 disabled:opacity-50 disabled:cursor-not-allowed'
export const inputClass = 'text-sm px-2 py-1.5 rounded border bg-transparent w-full'
export const border = { borderColor: 'var(--border)' }
export const muted = 'text-gray-500 dark:text-gray-400'
