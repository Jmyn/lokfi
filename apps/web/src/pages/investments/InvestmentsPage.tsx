import { Link, useLocation, useNavigate } from '@tanstack/react-router'
import { useLiveQuery } from 'dexie-react-hooks'
import { RefreshCw, Settings } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { syncAllSources } from '../../lib/brokerage'
import { SyncProgressBar } from '../../lib/brokerage/SyncProgressBar'
import type { SyncProgress } from '../../lib/brokerage/sync-orchestrator'
import { db } from '../../lib/db/db'
import { useFxRates } from '../../lib/fx/useFxRates'
import { loadPortfolioEvents, refreshPortfolioEvents } from '../../lib/investments/events/portfolioEvents'
import { groupQuestions } from '../../lib/investments/events/questionGroups'
import { ClosedPositionsTab } from './ClosedPositionsTab'
import { CurrencySelector } from './CurrencySelector'
import { DividendsTab } from './DividendsTab'
import { ExportPortfolioButton } from './ExportPortfolioButton'
import { FolderExportPanel } from './FolderExportPanel'
import { HoldingsTab } from './HoldingsTab'
import { InvestmentsTabs } from './InvestmentsTabs'
import { InvestmentsTransactionsTab } from './InvestmentsTransactionsTab'
import { OverviewTab } from './OverviewTab'
import { ReviewTab } from './ReviewTab'
import { SignalTab } from './SignalTab'
import { StrategiesTab } from './StrategiesTab'
import { type CurrencyOption, getPreferredCurrency, setPreferredCurrency } from './currencyPreference'
import { useStrategies } from './useStrategies'

export function InvestmentsPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const searchParams = new URLSearchParams(location.search)
  const tab = searchParams.get('tab') || 'overview'
  const validTabs = ['overview', 'holdings', 'closed', 'transactions', 'dividends', 'signals', 'strategies', 'review']
  const activeTab = validTabs.includes(tab) ? tab : 'overview'

  const [preferredCurrency, setPreferredCurrencyState] = useState<CurrencyOption>('SGD')
  const [syncing, setSyncing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [syncProgress, setSyncProgress] = useState<SyncProgress[]>([])

  // Track whether auto-sync has been triggered since mount
  const autoSyncDone = useRef(false)

  const { rates: fxRates, lastUpdated: fxLastUpdated, error: fxError } = useFxRates('USD')

  const hasCredentials = useLiveQuery(() => db.brokerageCredentials.count(), []) ?? 0

  const lastSyncLog = useLiveQuery(async () => {
    const logs = await db.brokerageSyncLog.orderBy('lastSyncAt').reverse().limit(1).toArray()
    return logs[0] ?? null
  }, [])

  const portfolio = useLiveQuery(() => loadPortfolioEvents(db), [])
  const strategies = useStrategies(portfolio?.events)
  const reviewCount = portfolio ? groupQuestions(portfolio.events).length : 0

  useEffect(() => {
    // Records saved by an older Lokfi, or restored from its backup, have no events yet.
    refreshPortfolioEvents(db)
  }, [])

  useEffect(() => {
    getPreferredCurrency().then(setPreferredCurrencyState)
  }, [])

  function setTab(newTab: string) {
    navigate({ to: '/investments', search: { tab: newTab } })
  }

  async function handleCurrencyChange(currency: CurrencyOption) {
    setPreferredCurrencyState(currency)
    await setPreferredCurrency(currency)
  }

  useEffect(() => {
    if (error) {
      const t = setTimeout(() => setError(null), 5000)
      return () => clearTimeout(t)
    }
  }, [error])

  useEffect(() => {
    if (success) {
      const t = setTimeout(() => setSuccess(null), 5000)
      return () => clearTimeout(t)
    }
  }, [success])

  // ── Auto-sync on mount ──────────────────────────────────────────────
  // Only triggers once per mount (guarded by autoSyncDone ref). If credentials
  // are added later (e.g. user saves them in Settings and comes back), a manual
  // "Sync Now" click is needed — the auto-sync is intentionally one-shot.
  // If the component unmounts mid-sync, the aborted flag prevents stale state
  // updates, but the API calls still complete (data keeps syncing).
  useEffect(() => {
    let aborted = false
    ;(async () => {
      if (autoSyncDone.current) return
      if (!hasCredentials) return
      if (syncing) return
      if (aborted) return

      autoSyncDone.current = true
      setError(null)
      setSuccess(null)
      if (!aborted) await runSync()
    })()
    return () => {
      aborted = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasCredentials])

  async function handleSync() {
    setError(null)
    setSuccess(null)
    setSyncProgress([])
    await runSync()
  }

  async function runSync() {
    setSyncing(true)
    setSyncProgress([])
    try {
      const { anyCredentials, synced, errors } = await syncAllSources(db, (p) =>
        setSyncProgress((prev) => [...prev, p])
      )
      if (!anyCredentials) {
        setError('No credentials found — go to Brokerage Settings to set up')
      } else if (errors.length > 0) {
        const details = errors.join('; ')
        setError(synced.length > 0 ? `Partially synced (${synced.join(', ')}). Errors: ${details}` : details)
      } else if (synced.length > 0) {
        setSuccess(`Sync completed (${synced.join(', ')})`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sync failed')
    } finally {
      setSyncing(false)
    }
  }

  return (
    <div className="max-w-7xl mx-auto px-3 py-8">
      {/* Page header */}
      <div className="flex items-center justify-between mb-6">
        <h1 className="font-serif text-xl text-gray-900 dark:text-white">Investments</h1>
        <div className="flex items-center gap-3">
          {fxRates && preferredCurrency !== 'Original' && fxRates[preferredCurrency] && (
            <span className="text-xs text-gray-400 dark:text-gray-500" title={`Updated ${fxLastUpdated ?? 'unknown'}`}>
              1 USD = {fxRates[preferredCurrency].toFixed(4)} {preferredCurrency}
            </span>
          )}
          {fxLastUpdated && <span className="text-xs text-gray-400 dark:text-gray-500">{fxLastUpdated}</span>}
          <CurrencySelector value={preferredCurrency} onChange={handleCurrencyChange} />
          <Link
            to="/settings/brokerage"
            className="text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
            title="Brokerage Settings"
          >
            <Settings size={18} />
          </Link>
        </div>
      </div>

      {/* Sync status bar */}
      <div
        className="flex items-center justify-between px-4 py-3 rounded-xl border mb-6"
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
      >
        <div className="flex items-center gap-3">
          {lastSyncLog ? (
            <span className="text-sm text-gray-500 dark:text-gray-400">
              Last sync: {new Date(lastSyncLog.lastSyncAt).toLocaleString()}
            </span>
          ) : (
            <span className="text-sm text-gray-500 dark:text-gray-400">Never synced</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handleSync}
            disabled={syncing}
            className="flex items-center gap-1.5 text-sm font-medium px-3 py-1.5 rounded-full border transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ borderColor: 'var(--border)' }}
          >
            <RefreshCw size={14} className={syncing ? 'animate-spin' : ''} />
            {syncing ? 'Syncing...' : 'Sync Now'}
          </button>
        </div>
      </div>

      {/* Alerts */}
      {error && (
        <div className="mb-4 flex items-center gap-2 text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 px-4 py-3 rounded-lg border border-red-200 dark:border-red-800">
          {error}
        </div>
      )}
      {success && (
        <div className="mb-4 flex items-center gap-2 text-sm text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-900/20 px-4 py-3 rounded-lg border border-emerald-200 dark:border-emerald-800">
          {success}
        </div>
      )}

      {/* Sync progress */}
      <SyncProgressBar progress={syncProgress} syncing={syncing} />

      <ExportPortfolioButton syncing={syncing} />
      <FolderExportPanel syncing={syncing} />

      {/* No data CTA */}
      {hasCredentials === 0 && (
        <div
          className="text-center p-8 rounded-xl border mb-6"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
        >
          <p className="text-gray-600 dark:text-gray-400 mb-4">No portfolio data yet. Sync your brokerage account.</p>
          <Link
            to="/settings/brokerage"
            className="inline-flex items-center gap-2 text-sm font-medium px-4 py-2 rounded-full text-white transition-colors"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            <Settings size={14} />
            Brokerage Settings
          </Link>
        </div>
      )}

      {/* Tabs */}
      <InvestmentsTabs
        activeTab={activeTab}
        onTabChange={setTab}
        counts={{ review: reviewCount, strategies: strategies?.open.length ?? 0 }}
      />

      {/* Tab content */}
      <div className="mt-6">
        {activeTab === 'overview' && (
          <OverviewTab
            preferredCurrency={preferredCurrency}
            fxRates={fxRates}
            fxLastUpdated={fxLastUpdated}
            fxError={fxError}
          />
        )}
        {activeTab === 'holdings' && (
          <HoldingsTab
            preferredCurrency={preferredCurrency}
            fxRates={fxRates}
            fxLastUpdated={fxLastUpdated}
            fxError={fxError}
          />
        )}
        {activeTab === 'closed' && (
          <ClosedPositionsTab
            preferredCurrency={preferredCurrency}
            fxRates={fxRates}
            fxLastUpdated={fxLastUpdated}
            fxError={fxError}
          />
        )}
        {activeTab === 'transactions' && <InvestmentsTransactionsTab />}
        {activeTab === 'dividends' && (
          <DividendsTab
            preferredCurrency={preferredCurrency}
            fxRates={fxRates}
            fxLastUpdated={fxLastUpdated}
            fxError={fxError}
          />
        )}
        {activeTab === 'signals' && <SignalTab />}
        {activeTab === 'strategies' && (
          <StrategiesTab overview={strategies} preferredCurrency={preferredCurrency} fxRates={fxRates} />
        )}
        {activeTab === 'review' && <ReviewTab portfolio={portfolio} />}
      </div>
    </div>
  )
}
