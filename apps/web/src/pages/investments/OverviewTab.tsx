import { useLiveQuery } from 'dexie-react-hooks'
import { AlertCircle, Minus, TrendingDown, TrendingUp } from 'lucide-react'
import { Fragment, type ReactNode, useState } from 'react'
import { Area, AreaChart, Cell, Legend, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis } from 'recharts'
import { AXIS_TICK, TOOLTIP_STYLE } from '../../lib/charts/chartTheme'
import { db } from '../../lib/db/db'
import type { DbPortfolioObservation } from '../../lib/db/portfolioHistory'
import { convertAmount, tryConvertAmount } from '../../lib/fx/convert'
import { describeObservationIssue } from '../../lib/investments/observations'
import {
  type DbPortfolioBucket,
  type DbPortfolioBucketAssignment,
  buildAssignmentLookup,
  getPortfolioBucketAggregation,
  getSecurityKey,
  isStockLikePosition,
} from '../../lib/investments/portfolioBuckets'
import {
  type DailyClose,
  type RangeKey,
  type SnapshotPoint,
  closeIn,
  comparableCloses,
  computeReturn,
  dailyCloses,
  filterSnapshotsByRange,
  historyGaps,
} from '../../lib/investments/portfolioPerformance'
import {
  type CashPart,
  type CurrencySubtotal,
  describeValuationIssue,
  valuePortfolio,
  valuePosition,
} from '../../lib/investments/portfolioValuation'
import type { CurrencyOption } from './currencyPreference'
import { SOURCE_NAMES } from './investmentUi'

export interface OverviewTabProps {
  /** User's preferred display currency */
  preferredCurrency: CurrencyOption
  /** Cached FX rates map (base currency rates) */
  fxRates: Record<string, number> | null
  /** ISO timestamp of when FX rates were last fetched */
  fxLastUpdated: string | null
  /** Error message if FX rates failed to load */
  fxError: string | null
}

interface KpiCardProps {
  title: string
  value: string
  secondary?: string
  warnings?: string[]
  trend?: 'positive' | 'negative' | 'neutral'
  loading?: boolean
  /** Details shown below the secondary line */
  children?: ReactNode
}

function KpiCard({ title, value, secondary, warnings = [], trend, loading, children }: KpiCardProps) {
  if (loading) {
    return (
      <div
        className="animate-pulse rounded-xl border p-5"
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
      >
        <div className="mb-3 h-3 w-20 rounded bg-gray-200 dark:bg-gray-700" />
        <div className="h-8 w-32 rounded bg-gray-200 dark:bg-gray-700" />
      </div>
    )
  }

  const valueColor =
    trend === 'positive'
      ? 'text-emerald-600 dark:text-emerald-400'
      : trend === 'negative'
        ? 'text-red-600 dark:text-red-400'
        : 'text-gray-900 dark:text-white'

  const TrendIcon = trend === 'positive' ? TrendingUp : trend === 'negative' ? TrendingDown : Minus

  return (
    <div
      className="rounded-xl border p-5"
      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
    >
      <div className="mb-1 text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">{title}</div>
      <div className="flex items-center gap-2">
        {trend && <TrendIcon size={18} className={valueColor} />}
        <span className={`font-mono text-2xl font-semibold tabular-nums ${valueColor}`}>{value}</span>
      </div>
      {secondary && <div className="mt-1 text-xs text-gray-400">{secondary}</div>}
      {children}
      {warnings.map((warning) => (
        <div key={warning} className="mt-1 flex items-start gap-1 text-xs text-amber-500">
          <AlertCircle size={12} className="mt-0.5 shrink-0" />
          <span>{warning}</span>
        </div>
      ))}
    </div>
  )
}

// Only the Exchange account is synced, not the Crypto.com app or card
const CASH_PLACES: Record<string, string> = { ...SOURCE_NAMES, cdc: 'Crypto.com Exchange' }
const SEGMENT_NAMES: Record<string, string> = {
  SEC: 'securities account',
  FUT: 'futures account',
  FUND: 'fund account',
}

function MoneyRows({ parts, currency, label }: { parts: CashPart[]; currency: CurrencyOption; label: string }) {
  const money = (code: string, amount: number) =>
    `${code} ${amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  const placeOf = ({ source, segType }: CashPart) => {
    const name = CASH_PLACES[source] ?? source
    // Naming the account only helps when the broker holds cash in more than one
    const segments = new Set(parts.filter((part) => part.source === source).map((part) => part.segType))
    return segType && segments.size > 1 ? `${name} ${SEGMENT_NAMES[segType] ?? segType}` : name
  }
  const rows = parts
    .map((part) => ({ ...part, place: placeOf(part) }))
    .sort((a, b) => a.place.localeCompare(b.place) || a.currency.localeCompare(b.currency))
  return (
    <dl aria-label={label} className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
      {rows.map((row) => (
        <Fragment key={`${row.place}:${row.currency}`}>
          <dt>{row.place}</dt>
          <dd className="text-right font-mono tabular-nums">
            {money(row.currency, row.amount)}
            {currency !== 'Original' && currency !== row.currency && (
              <div className="text-gray-400">
                {row.converted === null ? 'not included' : `= ${money(currency, row.converted)}`}
              </div>
            )}
          </dd>
        </Fragment>
      ))}
    </dl>
  )
}

/** Where the cash in the total is held, and the money in funds that is not part of it */
function CashBreakdown({ cash, funds, currency }: { cash: CashPart[]; funds: CashPart[]; currency: CurrencyOption }) {
  if (cash.length === 0 && funds.length === 0) return null
  return (
    <div
      className="mt-2 space-y-2 border-t pt-2 text-xs text-gray-500 dark:text-gray-400"
      style={{ borderColor: 'var(--border)' }}
    >
      {cash.length > 0 && <MoneyRows parts={cash} currency={currency} label="Where the cash is held" />}
      {funds.length > 0 && (
        <div>
          <p className="mb-1 text-gray-400">Invested in funds (in the total, not in cash)</p>
          <MoneyRows parts={funds} currency={currency} label="Invested in funds" />
        </div>
      )}
    </div>
  )
}

function PortfolioBucketBreakdown({
  positions,
  buckets,
  assignments,
  preferredCurrency,
  fxRates,
}: {
  positions: import('@lokfi/brokerage-core').BrokeragePosition[]
  buckets: DbPortfolioBucket[]
  assignments: DbPortfolioBucketAssignment[]
  preferredCurrency: CurrencyOption
  fxRates: Record<string, number> | null
}) {
  // Shares of a whole need one currency, so mixed original currencies are compared in USD
  const currencies = new Set(positions.map((position) => position.currency))
  const chartCurrency =
    preferredCurrency !== 'Original' ? preferredCurrency : currencies.size > 1 ? 'USD' : ([...currencies][0] ?? 'USD')

  // Bucket-level aggregation drives the legend + bottom list
  const rows = getPortfolioBucketAggregation({
    positions,
    buckets,
    assignments,
    convertValue: (value, position) => tryConvertAmount(value, position.currency, chartCurrency, fxRates),
  })

  const [expandedBuckets, setExpandedBuckets] = useState<Set<string>>(new Set())
  function toggleBucket(id: string) {
    setExpandedBuckets((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  if (rows.length === 0) return null

  // Per-position slices: each stock-like holding is its own slice, colored by its bucket
  const bucketColorById = new Map(rows.map((r) => [r.bucketId, r.color]))
  const bucketOrderById = new Map(rows.map((r, i) => [r.bucketId, i]))
  const assignmentBySecurity = buildAssignmentLookup(assignments)
  const slices = positions
    .filter(isStockLikePosition)
    .map((pos) => {
      const raw = valuePosition(pos)
      if (raw === null || raw <= 0) return null
      const value = tryConvertAmount(raw, pos.currency, chartCurrency, fxRates)
      if (value === null) return null
      const bucketId = assignmentBySecurity.get(getSecurityKey(pos)) ?? 'unassigned'
      return { name: pos.symbol, value, color: bucketColorById.get(bucketId) ?? '#94a3b8', bucketId }
    })
    .filter((s): s is { name: string; value: number; color: string; bucketId: string } => s !== null)
    .sort((a, b) => {
      const orderDiff = (bucketOrderById.get(a.bucketId) ?? 999) - (bucketOrderById.get(b.bucketId) ?? 999)
      return orderDiff !== 0 ? orderDiff : b.value - a.value
    })

  // Target % lookup from the buckets prop (includes Unassigned which has no target)
  const targetPctById = new Map(buckets.map((b) => [b.id, b.targetPct ?? null]))

  // Sort buckets by value desc — used for legend and bucket rows
  const rowsByValue = [...rows].sort((a, b) => b.value - a.value)
  const legendPayload = rowsByValue.map((r) => ({ value: r.name, color: r.color, type: 'circle' as const }))

  // Group slices by bucket for the expanded holding rows
  const slicesByBucket = new Map<string, typeof slices>()
  for (const slice of slices) {
    const group = slicesByBucket.get(slice.bucketId) ?? []
    group.push(slice)
    slicesByBucket.set(slice.bucketId, group)
  }

  return (
    <div
      className="rounded-xl border p-5"
      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
    >
      <h3 className="mb-4 font-serif text-sm font-medium text-gray-900 dark:text-white">
        Portfolio by bucket{preferredCurrency === 'Original' && currencies.size > 1 ? ' (in USD)' : ''}
      </h3>
      <ResponsiveContainer width="100%" height={260}>
        <PieChart>
          <Pie data={slices} cx="50%" cy="50%" innerRadius={55} outerRadius={75} dataKey="value">
            {slices.map((slice, i) => (
              <Cell key={`${slice.name}-${i}`} fill={slice.color} />
            ))}
          </Pie>
          <Tooltip
            contentStyle={TOOLTIP_STYLE}
            formatter={(value: number, _name: string, props: { payload?: { name: string } }) => [
              value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
              props.payload?.name ?? '',
            ]}
          />
          <Legend payload={legendPayload} wrapperStyle={{ fontSize: '12px' }} />
        </PieChart>
      </ResponsiveContainer>

      <div className="mt-3 space-y-1">
        {rowsByValue.map((row) => {
          const holdings = slicesByBucket.get(row.bucketId) ?? []
          const isExpanded = expandedBuckets.has(row.bucketId)
          const targetPct = targetPctById.get(row.bucketId) ?? null
          const delta = targetPct !== null ? row.pct - targetPct : null
          const deltaColor =
            delta === null
              ? ''
              : Math.abs(delta) <= 2
                ? 'text-emerald-600 dark:text-emerald-400'
                : Math.abs(delta) <= 8
                  ? 'text-amber-500 dark:text-amber-400'
                  : 'text-red-500 dark:text-red-400'
          return (
            <div key={row.bucketId}>
              {/* Bucket header row */}
              <button
                type="button"
                onClick={() => toggleBucket(row.bucketId)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-black/5 dark:hover:bg-white/5"
              >
                <span className="text-gray-400 dark:text-gray-500">{isExpanded ? '▾' : '▸'}</span>
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: row.color }} />
                <span className="font-medium text-gray-700 dark:text-gray-300">{row.name}</span>
                <span className="ml-auto font-mono text-gray-500 dark:text-gray-400">
                  {row.value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
                <span className="font-mono text-gray-400 dark:text-gray-500">
                  {row.pct.toFixed(1)}%
                  {targetPct !== null && <span className="text-gray-300 dark:text-gray-600"> / {targetPct}%</span>}
                </span>
                {delta !== null && (
                  <span className={`w-12 shrink-0 text-right font-mono font-medium ${deltaColor}`}>
                    {delta >= 0 ? '+' : ''}
                    {delta.toFixed(1)}%
                  </span>
                )}
              </button>

              {/* Expanded holdings */}
              {isExpanded && (
                <div className="mb-1 ml-6 space-y-1.5 pt-1">
                  {holdings.map((holding) => {
                    const withinBucketPct = row.value > 0 ? (holding.value / row.value) * 100 : 0
                    return (
                      <div key={holding.name} className="flex items-center gap-2 text-xs">
                        <span className="w-12 shrink-0 font-mono font-medium text-gray-700 dark:text-gray-300">
                          {holding.name}
                        </span>
                        <div
                          className="min-w-0 flex-1 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-800"
                          style={{ height: 6 }}
                        >
                          <div
                            className="h-full rounded-full transition-all"
                            style={{ width: `${withinBucketPct}%`, backgroundColor: row.color }}
                          />
                        </div>
                        <span className="w-10 shrink-0 text-right font-mono text-gray-500 dark:text-gray-400">
                          {withinBucketPct.toFixed(1)}%
                        </span>
                        <span className="w-28 shrink-0 text-right font-mono text-gray-400 dark:text-gray-500">
                          {holding.value.toLocaleString(undefined, {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

const PERFORMANCE_RANGES: RangeKey[] = ['1M', '3M', '6M', '1Y', 'YTD', 'All']

function PerformanceCard({
  observations,
  preferredCurrency,
  fxRates,
}: {
  observations: DbPortfolioObservation[]
  preferredCurrency: CurrencyOption
  fxRates: Record<string, number> | null
}) {
  const [range, setRange] = useState<RangeKey>('1Y')
  const now = new Date()

  const currency = preferredCurrency === 'Original' ? 'USD' : preferredCurrency
  const toPoints = (closes: DailyClose[], amountOf: (close: DailyClose) => number | null): SnapshotPoint[] =>
    filterSnapshotsByRange(
      closes.flatMap((close) => {
        const value = amountOf(close)
        return value === null ? [] : [{ date: close.date, value }]
      }),
      range,
      now
    )

  const closes = dailyCloses(observations)
  // An older total exists in one currency only, so another one has to use today's rate
  const legacyValue = ({ observation }: DailyClose) => {
    const [[savedIn, total]] = Object.entries(observation.nav)
    return tryConvertAmount(total, savedIn, currency, fxRates)
  }
  const filtered = toPoints(closes, (close) =>
    close.observation.status === 'legacy' ? legacyValue(close) : closeIn(close, currency)
  )
  const ret = computeReturn(toPoints(comparableCloses(closes), (close) => closeIn(close, currency)))
  const legacyShown = closes.filter(
    ({ date, observation }) => observation.status === 'legacy' && filtered.some((point) => point.date === date)
  )
  const legacyConverted = legacyShown.some(({ observation }) => observation.nav[currency] === undefined)

  const gapDates = filterSnapshotsByRange(
    historyGaps(observations, now).map(({ date }) => ({ date, value: 0 })),
    range,
    now
  )
  const latest = observations
    .filter(({ status }) => status !== 'legacy')
    .reduce<DbPortfolioObservation | null>((a, b) => (a && (a.capturedAt ?? '') > (b.capturedAt ?? '') ? a : b), null)

  const fmt = (v: number) => v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const currencyLabel = `${currency} `

  const returnColor =
    ret === null || ret.pct === 0
      ? 'text-gray-900 dark:text-white'
      : ret.pct > 0
        ? 'text-emerald-600 dark:text-emerald-400'
        : 'text-red-600 dark:text-red-400'

  return (
    <div
      className="rounded-xl border p-5"
      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
    >
      <div className="mb-4 flex items-center justify-between">
        <h3 className="font-serif text-sm font-medium text-gray-900 dark:text-white">Performance</h3>
        <div className="flex gap-1">
          {PERFORMANCE_RANGES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRange(r)}
              className={`rounded px-2 py-0.5 text-xs transition-colors ${
                r === range
                  ? 'bg-gray-200 text-gray-800 dark:bg-gray-700 dark:text-gray-100'
                  : 'text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800'
              }`}
            >
              {r}
            </button>
          ))}
        </div>
      </div>

      {ret !== null && (
        <div className="mb-4">
          <div className={`font-mono text-2xl font-semibold tabular-nums ${returnColor}`}>
            {ret.pct >= 0 ? '+' : ''}
            {ret.pct.toFixed(2)}%
          </div>
          <div className="text-xs text-gray-400">
            {ret.abs >= 0 ? '+' : ''}
            {currencyLabel}
            {fmt(ret.abs)}
          </div>
        </div>
      )}

      {filtered.length < 2 ? (
        <div className="flex h-40 items-center justify-center text-sm text-gray-400">
          Sync again to start building history
        </div>
      ) : (
        <ResponsiveContainer width="100%" height={160}>
          <AreaChart data={filtered} margin={{ top: 4, right: 0, left: 0, bottom: 0 }}>
            <defs>
              <linearGradient id="perfGradient" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="var(--accent)" stopOpacity={0.3} />
                <stop offset="95%" stopColor="var(--accent)" stopOpacity={0} />
              </linearGradient>
            </defs>
            <XAxis dataKey="date" tick={AXIS_TICK} tickLine={false} axisLine={false} minTickGap={40} />
            <Tooltip
              contentStyle={TOOLTIP_STYLE}
              formatter={(value: number) => [`${currencyLabel}${fmt(value)}`, 'Value']}
            />
            <Area
              type="monotone"
              dataKey="value"
              stroke="var(--accent)"
              strokeWidth={2}
              fill="url(#perfGradient)"
              dot={gapDates.length > 0 ? { r: 2 } : false}
              activeDot={{ r: 4 }}
            />
          </AreaChart>
        </ResponsiveContainer>
      )}
      <div className="mt-2 space-y-1 text-xs text-gray-400">
        {latest && (
          <p>
            Latest snapshot: {new Date(latest.capturedAt ?? '').toLocaleString()}, for the {latest.valuationDate} New
            York trading day{latest.provisional ? ' (market still open)' : ''}.
          </p>
        )}
        {latest?.status === 'partial' && (
          <p className="flex items-start gap-1 text-amber-500">
            <AlertCircle size={12} className="mt-0.5 shrink-0" />
            <span>
              It is incomplete and not on the chart: {(latest.issues ?? []).map(describeObservationIssue).join('; ')}.
            </span>
          </p>
        )}
        {gapDates.length > 0 && (
          <p>
            {gapDates.length === 1
              ? `No complete snapshot for 1 trading day (${gapDates[0].date}).`
              : `No complete snapshot for ${gapDates.length} trading days, most recently ${gapDates[gapDates.length - 1].date}.`}{' '}
            The line runs straight across missing days.
          </p>
        )}
        {legacyShown.length > 0 && (
          <p>
            Points up to {legacyShown[legacyShown.length - 1].date} are daily totals from an older version. They stay on
            the chart but are left out of the return.
            {legacyConverted && ` Some were not saved in ${currency}, so they are shown at today's exchange rate.`}
          </p>
        )}
      </div>
    </div>
  )
}

function EmptyState() {
  return (
    <div
      className="col-span-full rounded-xl border p-8 text-center"
      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
    >
      <p className="mb-4 text-gray-500 dark:text-gray-400">No portfolio data yet. Sync your brokerage account.</p>
      <a
        href="/settings/brokerage"
        className="inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-white transition-colors"
        style={{ backgroundColor: 'var(--accent)' }}
      >
        Brokerage Settings
      </a>
    </div>
  )
}

export function OverviewTab({
  preferredCurrency = 'SGD',
  fxRates = null,
  fxLastUpdated = null,
  fxError = null,
}: Partial<OverviewTabProps> & { preferredCurrency: CurrencyOption }) {
  const positions = useLiveQuery(() => db.brokeragePositions.toArray(), [])
  const accounts = useLiveQuery(() => db.brokerageAccounts.toArray(), [])
  const fundDetails = useLiveQuery(() => db.brokerageFundDetails.toArray(), [])
  const buckets = useLiveQuery(() => db.portfolioBuckets.orderBy('sortOrder').toArray(), [])
  const assignments = useLiveQuery(() => db.portfolioBucketAssignments.toArray(), [])
  const observations = useLiveQuery(() => db.portfolioObservations.toArray(), [])

  const isLoading =
    positions === undefined ||
    accounts === undefined ||
    fundDetails === undefined ||
    buckets === undefined ||
    assignments === undefined ||
    observations === undefined

  // ── Derived values ─────────────────────────────────────────────────────────

  const shouldConvert = preferredCurrency !== 'Original' && fxRates != null

  const valuation =
    positions && accounts
      ? valuePortfolio({ positions, accounts, currency: preferredCurrency, fxRates, asOf: new Date() })
      : null
  const ratesLoading = preferredCurrency !== 'Original' && fxRates === null && fxError === null

  // Dividends TTM (trailing 12 months)
  const dividendsTtm = (() => {
    if (!fundDetails) return null
    const cutoff = new Date()
    cutoff.setFullYear(cutoff.getFullYear() - 1)
    const cutoffStr = cutoff.toISOString().slice(0, 10)
    let sum = 0
    for (const fd of fundDetails) {
      if (fd.classifiedType !== 'DIVIDEND' && fd.classifiedType !== 'DIVIDEND_TAX') continue
      if (!fd.businessDate || fd.businessDate < cutoffStr) continue
      const v = shouldConvert ? convertAmount(fd.amount, fd.currency, preferredCurrency, fxRates) : fd.amount
      sum += v
    }
    return sum
  })()

  // FX warning
  const fxWarning = fxError ?? (shouldConvert && !fxRates ? 'FX rate unavailable' : null)

  // Determine if we have any data
  const hasData = !isLoading && (positions?.length ?? 0) > 0

  // Format helpers
  const fmt = (v: number) => v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })

  const fmtWithSymbol = (v: number) => `${preferredCurrency === 'Original' ? '' : preferredCurrency} ${fmt(v)}`

  // Original amounts in several currencies are listed side by side, never added
  const listByCurrency = (amount: (subtotal: CurrencySubtotal) => number) =>
    valuation?.subtotals.map((subtotal) => `${subtotal.currency} ${fmt(amount(subtotal))}`).join(' · ') || fmt(0)
  const totalText =
    preferredCurrency === 'Original'
      ? listByCurrency((subtotal) => subtotal.positions + subtotal.cash)
      : fmtWithSymbol(valuation?.total ?? 0)
  const cashText = `Cash: ${
    preferredCurrency === 'Original' ? listByCurrency((subtotal) => subtotal.cash) : fmtWithSymbol(valuation?.cash ?? 0)
  }`

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
      {/* KPI Row */}
      <KpiCard
        title={valuation?.complete === false ? 'Total Portfolio Value (incomplete)' : 'Total Portfolio Value'}
        value={totalText}
        secondary={cashText}
        warnings={valuation?.issues.map(describeValuationIssue)}
        loading={isLoading || ratesLoading}
      >
        {valuation && (
          <CashBreakdown cash={valuation.cashParts} funds={valuation.fundParts} currency={preferredCurrency} />
        )}
      </KpiCard>
      <KpiCard
        title="Dividends (TTM)"
        value={dividendsTtm !== null ? fmtWithSymbol(dividendsTtm) : '—'}
        secondary={fxLastUpdated ? `Rates updated ${new Date(fxLastUpdated).toLocaleDateString()}` : undefined}
        warnings={fxWarning ? [fxWarning] : undefined}
        loading={isLoading}
      />

      {/* Empty state */}
      {!isLoading && !hasData && <EmptyState />}

      {/* Portfolio by bucket */}
      {!isLoading && hasData && (
        <PortfolioBucketBreakdown
          positions={positions!}
          buckets={buckets!}
          assignments={assignments!}
          preferredCurrency={preferredCurrency}
          fxRates={fxRates}
        />
      )}

      {/* Performance card */}
      {!isLoading && (
        <div className="md:col-span-2 lg:col-span-3">
          <PerformanceCard observations={observations!} preferredCurrency={preferredCurrency} fxRates={fxRates} />
        </div>
      )}
    </div>
  )
}
