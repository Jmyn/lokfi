# Finances Dashboard

The Finances page gives you a visual overview of your spending, income, and financial trends — all computed locally from your transaction data.

## Dashboard Widgets

The dashboard is composed of modular widgets that can help you understand your money at a glance:

### Key Performance Indicators (KPI Row)

- **Total spent** — Sum of all expenses in the selected period
- **Savings rate** — Savings as a percentage of income
- **Monthly average** — Total spending divided by the number of months with expenses
- **Top category** — The category with the highest spending

### Savings Rate

The gauge shows your savings rate alongside total income and spending for the selected period. Net savings equal income minus spending.

### Monthly Spending

The default **Expenses** view shows one stacked bar per month. Each colour represents a category. Expenses without a category appear under **Uncategorised**.

Choose **YTD** to see spending from 1 January through today. In December, the chart shows all 12 months, including the current partial month. Months with no spending keep their place on the axis and show zero expenses.

#### Inspect a month

1. Hover over a month to see its total and a breakdown by category, largest amount first.
2. Click a bar to keep that month selected while you move the pointer away or scroll through the breakdown.
3. While the breakdown is pinned, hover over another month to see its total without changing the breakdown.
4. Click another bar or use the month dropdown to change the selection. To resume hover previews, click outside the bars and breakdown or press **Esc**.

Selecting a month here only changes the breakdown. Use the date filters at the top to change the period for the whole dashboard.

### Monthly Trend Chart

Select **Income & expenses** to switch to the **Monthly Trend** area chart. Hover over a month to see both totals. Select **Expenses** to return to the stacked bars.

### Category Breakdown

The **Spending by Category** doughnut chart shows each category’s share of categorised expenses. Quickly see which categories consume the largest share of your budget.

### Top Merchants

The top 10 merchants or payees by total spending, with the transaction count for each. Useful for spotting recurring expenses.

### Category Budget Bars

Compare spending against budget targets per category. Budgets help you stay on track.

### Spending Heatmap

A calendar heatmap showing spending intensity by day — similar to GitHub's contribution graph, but for your wallet.

### Average Income & Spending

Choose daily, weekly or monthly averages for income and spending over the span of filtered transactions.

## Period Selection

Use the period picker to change the view.

- **This month** — From the first day of the current month
- **Last 3m** — From three months ago
- **Last 6m** — From six months ago
- **YTD** (Year to Date) — From 1 January through today
- **All time** — Remove both date limits
- **Custom Range** — Pick any start and end date using **From** and **To**

The monthly chart and spending heatmap each support up to 120 calendar months. If a chart asks for a shorter range, adjust **From** or **To** to see it.

## Currency

The Finances dashboard displays amounts in Singapore dollars (SGD). The currency selector and exchange rates in [Investments](./investments) apply separately to your portfolio.

## Filtering

The dashboard filters apply to all widgets simultaneously.

- **Date Range** — As described above
- **Account** — Filter to specific bank accounts
- **Category** — Include or exclude categories. Categories are listed alphabetically. With all categories selected, the dashboard also includes uncategorised transactions.

**Clear filters** removes the date limits and selects all categories and accounts.

## Privacy Note

All charts, computations, and aggregations are generated locally in your browser. No financial data is ever sent to any server for processing or analytics.
