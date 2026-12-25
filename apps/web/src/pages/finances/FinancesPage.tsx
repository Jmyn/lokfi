import { useEffect } from 'react'
import { useAskLokfiWorkspace } from '../ask/AskLokfiContext'
import { defaultFilters } from '../transactions/filterTypes'
import { FinancesFilterProvider, useFinances } from './FinancesContext'
import { FinancesFilters } from './FinancesFilters'
import { dateFilterError, noTransactions } from './monthlyTotals'
import { AverageIncome } from './widgets/AverageIncome'
import { AverageSpending } from './widgets/AverageSpending'
import { CategoryBreakdown } from './widgets/CategoryBreakdown'
import { CategoryBudgetBars } from './widgets/CategoryBudgetBars'
import { KpiRow } from './widgets/KpiRow'
import { MonthlyTrendChart } from './widgets/MonthlyTrendChart'
import { SavingsRateGauge } from './widgets/SavingsRateGauge'
import { SpendingHeatmap } from './widgets/SpendingHeatmap'
import { TopMerchants } from './widgets/TopMerchants'

function FinancesContent() {
  const { isLoading, transactions, allTransactions, categories, filters } = useFinances()
  const { setFinancesFilters } = useAskLokfiWorkspace()

  useEffect(() => {
    if (isLoading) return
    const accountCount = new Set(allTransactions.map(({ accountNo }) => accountNo)).size
    setFinancesFilters({
      ...defaultFilters,
      sourceType: 'bank',
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
      accounts: filters.accounts.length === accountCount ? [] : filters.accounts,
      noAccounts: accountCount > 0 && filters.accounts.length === 0 ? true : undefined,
      categoryIds: filters.categoryIds.length === categories.length ? undefined : filters.categoryIds,
    })
  }, [isLoading, allTransactions, categories.length, filters, setFinancesFilters])

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-40 text-gray-400 dark:text-gray-500 text-sm">Loading...</div>
    )
  }

  const error = dateFilterError(filters.dateFrom, filters.dateTo)
  if (error || transactions.length === 0) {
    return (
      <div className="space-y-6 p-6 max-w-6xl">
        <FinancesFilters />
        <div className="flex flex-col items-center justify-center py-20">
          <p className="text-gray-500 dark:text-gray-400">{error ?? noTransactions}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6 p-6 max-w-6xl">
      <FinancesFilters />
      <KpiRow />
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <SavingsRateGauge />
        <AverageSpending />
        <AverageIncome />
      </div>
      <MonthlyTrendChart />
      <SpendingHeatmap />
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <CategoryBreakdown />
        <CategoryBudgetBars />
      </div>
      <TopMerchants />
    </div>
  )
}

export function FinancesPage() {
  return (
    <FinancesFilterProvider>
      <FinancesContent />
    </FinancesFilterProvider>
  )
}
