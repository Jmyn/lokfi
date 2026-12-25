import type { DbTransaction } from '../../lib/db/db'

export const MAX_CHART_MONTHS = 120
const rangeLimit = `Choose a valid date range of up to ${MAX_CHART_MONTHS} months.`
export const noTransactions = 'No transactions match your filters. Try adjusting or clearing them.'

export function dateFilterError(from: string, to: string) {
  for (const value of [from, to]) {
    if (!value) continue
    const date = new Date(value)
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return 'Enter a valid date.'
  }
  if (from && to && from > to) return 'Choose a start date on or before the end date.'
}

export function validChartRange(start: Date, end: Date) {
  const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth() + 1
  return start <= end && months <= MAX_CHART_MONTHS
}

// Transactions are already filtered. Use the selected dates to retain empty months at either end.
export function monthlyTotals(
  transactions: Pick<DbTransaction, 'date' | 'transactionValue' | 'category' | 'manualCategory'>[],
  dateFrom: string,
  dateTo: string
) {
  const error = dateFilterError(dateFrom, dateTo)
  if (error) return { data: [], message: error }
  if (!transactions.length && (!dateFrom || !dateTo)) return { data: [], message: noTransactions }

  const totals = new Map<string, { income: number; expenses: number; byCategory: Map<string, number> }>()
  let first = dateFrom.slice(0, 7)
  let last = dateTo.slice(0, 7)
  for (const { date, transactionValue, category, manualCategory } of transactions) {
    const month = date.slice(0, 7)
    if (!dateFrom && (!first || month < first)) first = month
    if (!dateTo && month > last) last = month
    const entry = totals.get(month) ?? { income: 0, expenses: 0, byCategory: new Map<string, number>() }
    if (transactionValue < 0) {
      const id = (manualCategory ?? category) || '__uncategorized__'
      entry.byCategory.set(id, (entry.byCategory.get(id) ?? 0) - transactionValue)
      entry.expenses -= transactionValue
    } else entry.income += transactionValue
    totals.set(month, entry)
  }

  const cursor = new Date(`${first}-01T00:00:00Z`)
  const end = new Date(`${last}-01T00:00:00Z`)
  if (!validChartRange(cursor, end)) return { data: [], message: rangeLimit }

  const data = []
  while (cursor <= end) {
    const month = cursor.toISOString().slice(0, 7)
    const { income = 0, expenses = 0, byCategory = new Map<string, number>() } = totals.get(month) ?? {}
    data.push({ month, byCategory, income: Math.round(income * 100) / 100, expenses: Math.round(expenses * 100) / 100 })
    cursor.setUTCMonth(cursor.getUTCMonth() + 1)
  }
  return { data, message: null }
}
