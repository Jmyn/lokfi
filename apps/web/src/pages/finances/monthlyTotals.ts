import type { DbTransaction } from '../../lib/db/db'

export const MAX_CHART_MONTHS = 120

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
  if (!validChartRange(cursor, end)) return []

  const data = []
  while (cursor <= end) {
    const month = cursor.toISOString().slice(0, 7)
    const { income = 0, expenses = 0, byCategory = new Map<string, number>() } = totals.get(month) ?? {}
    data.push({ month, byCategory, income: Math.round(income * 100) / 100, expenses: Math.round(expenses * 100) / 100 })
    cursor.setUTCMonth(cursor.getUTCMonth() + 1)
  }
  return data
}
