import { useEffect, useMemo, useRef, useState } from 'react'
import { Area, Bar, CartesianGrid, ComposedChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { CATEGORY_PALETTE } from '../../../lib/charts/chartPalette'
import { AXIS_TICK, CURSOR_STYLE, TOOLTIP_STYLE } from '../../../lib/charts/chartTheme'
import { fmt, formatMonth } from '../../../lib/format'
import { useFinances } from '../FinancesContext'
import { inputCls, inputStyle } from '../financesStyles'
import { MAX_CHART_MONTHS, monthlyTotals } from '../monthlyTotals'

export function MonthlyTrendChart() {
  const {
    transactions,
    categories,
    filters: { dateFrom, dateTo },
  } = useFinances()
  const [showTrend, setShowTrend] = useState(false)
  const [hoveredMonth, setHoveredMonth] = useState('')
  const [pinnedMonth, setPinnedMonth] = useState('')
  const breakdownPanel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!pinnedMonth) return
    function unpin() {
      setHoveredMonth(pinnedMonth)
      setPinnedMonth('')
    }
    // Capture first so a bar click can select its own month afterwards.
    function handleClick(event: MouseEvent) {
      if (event.target instanceof Node && breakdownPanel.current?.contains(event.target)) return
      unpin()
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') unpin()
    }
    document.addEventListener('click', handleClick, true)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('click', handleClick, true)
      document.removeEventListener('keydown', handleKey)
    }
  }, [pinnedMonth])
  const data = useMemo(() => monthlyTotals(transactions, dateFrom, dateTo), [transactions, dateFrom, dateTo])
  const singleYear = data[0]?.month.slice(0, 4) === data.at(-1)?.month.slice(0, 4)
  const series = useMemo(() => {
    const ids = new Set(data.flatMap(({ byCategory }) => [...byCategory.keys()]))
    return [...ids].sort().map((id, index) => {
      const category = categories.find((item) => item.id === id)
      return {
        id,
        name: category?.name ?? (id === '__uncategorized__' ? 'Uncategorised' : id),
        color: category?.color ?? CATEGORY_PALETTE[index % CATEGORY_PALETTE.length],
        value: (row: (typeof data)[number]) => row.byCategory.get(id) ?? 0,
      }
    })
  }, [data, categories])
  const pinned = data.find(({ month }) => month === pinnedMonth)
  const selected = pinned ?? data.find(({ month }) => month === hoveredMonth) ?? data.at(-1)
  const breakdown = selected
    ? series.filter((item) => item.value(selected) > 0).sort((a, b) => b.value(selected) - a.value(selected))
    : []

  if (!data.length) {
    return (
      <section className="space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-gray-500 dark:text-gray-400">
          {showTrend ? 'Monthly Trend' : 'Monthly Spending'}
        </h2>
        <p className="text-sm text-gray-500 dark:text-gray-400">
          Choose a valid date range of up to {MAX_CHART_MONTHS} months.
        </p>
      </section>
    )
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-gray-500 dark:text-gray-400">
          {showTrend ? 'Monthly Trend' : 'Monthly Spending'}
        </h2>
        <div className="flex gap-1">
          {['Expenses', 'Income & expenses'].map((label, index) => (
            <button
              key={label}
              type="button"
              aria-pressed={showTrend === (index === 1)}
              onClick={() => setShowTrend(index === 1)}
              className="text-xs rounded-full px-3 py-1 border font-medium transition-colors bg-[var(--bg)] border-[var(--border)] aria-pressed:bg-[var(--accent)] aria-pressed:border-[var(--accent)] aria-pressed:text-white"
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div
        className={`rounded-xl border p-5 ${showTrend ? '' : 'grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_17rem]'}`}
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
      >
        <ResponsiveContainer width="100%" height={280}>
          <ComposedChart
            data={data}
            onMouseMove={(state) => {
              if (!showTrend && !pinned && typeof state?.activeLabel === 'string') setHoveredMonth(state.activeLabel)
            }}
            margin={{ top: 5, right: 10, left: 10, bottom: 5 }}
          >
            <defs>
              <linearGradient id="gradIncome" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#16a34a" stopOpacity={0.3} />
                <stop offset="100%" stopColor="#16a34a" stopOpacity={0.02} />
              </linearGradient>
              <linearGradient id="gradExpenses" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#d97706" stopOpacity={0.3} />
                <stop offset="100%" stopColor="#d97706" stopOpacity={0.02} />
              </linearGradient>
            </defs>
            <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 3" />
            <XAxis
              dataKey="month"
              tickFormatter={(month: string) => (singleYear ? formatMonth(month).slice(0, 3) : formatMonth(month))}
              tick={AXIS_TICK}
              axisLine={false}
              tickLine={false}
            />
            <YAxis tick={AXIS_TICK} tickFormatter={(v) => `$${v}`} axisLine={false} tickLine={false} />
            <Tooltip
              content={
                showTrend
                  ? undefined
                  : ({ active, label }) => {
                      const row = active && data.find(({ month }) => month === label)
                      if (!row) return null
                      return (
                        <div className="px-3 py-2 text-xs text-gray-900 dark:text-white" style={TOOLTIP_STYLE}>
                          {formatMonth(row.month)} · {fmt.format(row.expenses)}
                        </div>
                      )
                    }
              }
              labelFormatter={(month) => formatMonth(String(month))}
              formatter={(v: number, name: string) => [fmt.format(v), name === 'income' ? 'Income' : 'Expenses']}
              contentStyle={TOOLTIP_STYLE}
              cursor={CURSOR_STYLE}
            />
            {showTrend && (
              <Area type="monotone" dataKey="income" stroke="#16a34a" strokeWidth={2} fill="url(#gradIncome)" />
            )}
            {showTrend ? (
              <Area type="monotone" dataKey="expenses" stroke="#d97706" strokeWidth={2} fill="url(#gradExpenses)" />
            ) : series.length === 0 ? (
              // Recharts needs a series to show the tooltip even when every expense total is zero.
              <Bar dataKey="expenses" isAnimationActive={false} />
            ) : (
              series.map(({ id, name, color, value }) => (
                <Bar
                  key={id}
                  stackId="expenses"
                  cursor="pointer"
                  onClick={(_, index) => setPinnedMonth(data[index]!.month)}
                  name={name}
                  dataKey={value}
                  fill={color}
                  maxBarSize={56}
                  isAnimationActive={false}
                />
              ))
            )}
          </ComposedChart>
        </ResponsiveContainer>
        {!showTrend && selected && (
          <div ref={breakdownPanel} className="min-w-0 space-y-3 text-sm text-gray-900 dark:text-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2">
              <select
                aria-label="Spending month"
                className={inputCls}
                style={inputStyle}
                value={selected.month}
                onChange={(event) => setPinnedMonth(event.target.value)}
              >
                {data.map(({ month }) => (
                  <option key={month} value={month}>
                    {formatMonth(month)}
                  </option>
                ))}
              </select>
              {pinned && (
                <span
                  className="text-xs font-medium"
                  title="Click outside the bars and breakdown or press Esc to unpin"
                  style={{ color: 'var(--accent-text)' }}
                >
                  Pinned
                </span>
              )}
              <strong className="font-mono font-medium">{fmt.format(selected.expenses)}</strong>
            </div>
            <ul key={selected.month} className="max-h-52 overflow-y-auto overscroll-contain space-y-2 pr-2 font-medium">
              {breakdown.map(({ id, name, color, value }) => (
                <li key={id} className="flex items-center gap-2">
                  <span className="size-2.5 shrink-0 rounded-sm" style={{ backgroundColor: color }} />
                  <span className="min-w-0 flex-1 break-words">{name}</span>
                  <span className="font-mono">{fmt.format(value(selected))}</span>
                </li>
              ))}
            </ul>
            {!breakdown.length && <p className="text-sm text-gray-400 dark:text-gray-500">No expenses this month.</p>}
          </div>
        )}
        {showTrend && (
          <div className="flex items-center justify-center gap-6 mt-2 text-xs text-gray-500">
            <span className="flex items-center gap-1.5">
              <span className="inline-block w-3 h-0.5 rounded" style={{ backgroundColor: '#16a34a' }} />
              Income
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block w-3 h-0.5 rounded" style={{ backgroundColor: '#d97706' }} />
              Expenses
            </span>
          </div>
        )}
      </div>
    </section>
  )
}
