/**
 * Sync runner — the only path that writes broker data to the database.
 *
 *   1. Fetch every category of a source over the network, holding the results
 *      in memory. The stored data is not touched.
 *   2. Save everything that was fetched in one short database transaction.
 *   3. Run follow-up steps that need the saved records, and last of all record
 *      an observation of the whole portfolio.
 *   4. Start the automatic export, if the user turned it on. The sync does not
 *      wait for it. After a sync that reported any error, nothing is exported.
 *
 * Every failed attempt is recorded as a run, also one that never reached the
 * broker, so that the next observation does not count as complete.
 *
 * IndexedDB commits a transaction as soon as it sits idle, so a transaction
 * must never wait on the network. A category that could not be fetched keeps
 * the data already stored for it.
 */

import type {
  BrokerageAccount,
  BrokerageFundDetail,
  BrokeragePosition,
  BrokeragePositionExtension,
  BrokerageProvider,
  BrokerageSyncLog,
  BrokerageTransaction,
  SyncCategory,
} from '@lokfi/brokerage-core'
import { getBackupRestoreRevision } from '../db/backup'
import type { LokfiDatabase } from '../db/db'
import type { DbBrokerageSyncRun } from '../db/portfolioHistory'
import { markEventsOutdated, refreshPortfolioEvents } from '../investments/events/portfolioEvents'
import { exportAfterSync } from '../investments/folderExport/folderExport'
import { captureObservation } from '../investments/observations'
import { enrichCdcPositions } from './cdc/cdc-basis-enrichment'
import { CdcProvider } from './cdc/cdc-provider'
import { CredentialManager } from './credential-manager'
import { DexieCredentialStore } from './dexie-credential-store'
import { DexieSyncAdapter } from './dexie-sync-adapter'
import { CONFIGURED_SOURCES, createBrokerageProvider } from './provider-registry'
import {
  type SyncCategoryOverrides,
  type SyncDatabase,
  SyncOrchestrator,
  type SyncProgress,
  computeIncrementalSince,
} from './sync-orchestrator'

/**
 * `incremental` fetches what is new since the last successful sync.
 * `full` re-reads everything the broker still has and refreshes stored records.
 */
export type SyncMode = 'incremental' | 'full'

export interface SyncSourceOptions {
  db: LokfiDatabase
  provider: BrokerageProvider
  mode: SyncMode
  onProgress?: (progress: SyncProgress) => void
}

export interface SourceSyncResult {
  source: string
  displayName: string
  /** Categories that could not be updated; their stored data was kept */
  failures: { category: SyncCategory; message: string }[]
}

/**
 * Dividends and rewards can post days or weeks after their business date. The
 * 14-day incremental overlap covers moderately late postings; re-reading 180
 * days of fund details every 7 days catches the rest. (For Crypto.com, 180
 * days is also the API's full retention.)
 */
const DEEP_SYNC_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000
const DEEP_SYNC_LOOKBACK_DAYS = 180

const ALL_CATEGORIES: SyncCategory[] = ['positions', 'transactions', 'fund_details', 'account']

const RESTORED_MEANWHILE = 'A backup was restored while this sync was running, so the sync was discarded. Sync again.'

/** Per-source deep-sync timestamp setting key (legacy global key: brokerage_deepSyncAt) */
function deepSyncKey(source: string): string {
  return source === 'tiger' ? 'brokerage_deepSyncAt' : `brokerage_deepSyncAt:${source}`
}

/** Holds everything one sync fetched until it can be saved in one go. */
class StagedSync implements SyncDatabase {
  positions?: BrokeragePosition[]
  accounts?: BrokerageAccount[]
  extensions: BrokeragePositionExtension[] = []
  transactions: BrokerageTransaction[] = []
  fundDetails: BrokerageFundDetail[] = []
  /** Final success/failure entry of each category */
  outcomes: BrokerageSyncLog[] = []

  private stored: DexieSyncAdapter

  constructor(stored: DexieSyncAdapter) {
    this.stored = stored
  }

  async upsertPositions(positions: BrokeragePosition[]) {
    this.positions = positions
  }
  async upsertPositionExtensions(extensions: BrokeragePositionExtension[]) {
    this.extensions = extensions
  }
  async appendTransactions(transactions: BrokerageTransaction[]) {
    this.transactions = transactions
  }
  async appendFundDetails(fundDetails: BrokerageFundDetail[]) {
    this.fundDetails = fundDetails
  }
  async upsertAccounts(accounts: BrokerageAccount[]) {
    this.accounts = accounts
  }
  async insertSyncLog(log: BrokerageSyncLog) {
    // "Success" may only be recorded together with the data it describes.
    if (log.status === 'in_progress') await this.stored.insertSyncLog(log)
    else this.outcomes.push(log)
  }
  getSyncLogs(source: string) {
    return this.stored.getSyncLogs(source)
  }

  succeeded(category: SyncCategory): boolean {
    return this.outcomes.some((log) => log.category === category && log.status === 'success')
  }

  failedCategories(): SyncCategory[] {
    return ALL_CATEGORIES.filter((category) => !this.succeeded(category))
  }
}

/** Fetch one source, save the result and record an observation of the portfolio. */
export async function syncSource(options: SyncSourceOptions): Promise<SourceSyncResult> {
  const sync = oneAtATime(async () => {
    const restoreRevision = await getBackupRestoreRevision(options.db)
    const result = await fetchAndSave(options)
    if (hasNewValues(result)) await recordObservation(options.db, restoreRevision)
    return result
  })
  return thenExport(options.db, sync, ({ failures }) => failures.length === 0)
}

/** Start the automatic export with the outcome of a sync, without waiting for it. */
async function thenExport<T>(db: LokfiDatabase, sync: Promise<T>, succeeded: (result: T) => boolean): Promise<T> {
  try {
    const result = await sync
    exportAfterSync(db, succeeded(result))
    return result
  } catch (error) {
    exportAfterSync(db, false)
    throw error
  }
}

let lastSync: Promise<unknown> = Promise.resolve()

/**
 * Run syncs one after the other, whatever their source and across tabs. An
 * observation covers every source and is read back from the database, so no
 * other sync may replace the data between saving and recording it.
 */
function oneAtATime<T>(sync: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request('lokfi-sync', sync) as Promise<T>
  // Without the Web Locks API, at least syncs in this tab take turns
  const next = lastSync.then(sync)
  lastSync = next.catch(() => {})
  return next
}

/** Without new holdings or balances there is nothing new to record. */
function hasNewValues({ failures }: SourceSyncResult): boolean {
  const failed = failures.map(({ category }) => category)
  return !failed.includes('positions') || !failed.includes('account')
}

/** The synced data is already saved, so a failure here must not make the sync look failed. */
async function recordObservation(db: LokfiDatabase, restoreRevision: string | null): Promise<void> {
  try {
    await captureObservation(db, CONFIGURED_SOURCES, restoreRevision)
    // The new balances can settle what the entries alone could not.
    await refreshPortfolioEvents(db)
  } catch (error) {
    console.error('[sync-runner] Could not record a portfolio observation', error)
  }
}

async function fetchAndSave(options: SyncSourceOptions): Promise<SourceSyncResult> {
  const { db, provider, mode } = options
  const startedAt = new Date().toISOString()
  const restoreRevision = await getBackupRestoreRevision(db)
  try {
    return await fetchAndSaveOnce(options, startedAt, restoreRevision)
  } catch (error) {
    await recordFailedRun(db, provider.source, mode, startedAt, restoreRevision)
    throw error
  }
}

/** Remember an attempt that threw or could not start, unless it belongs to a profile that was replaced. */
async function recordFailedRun(
  db: LokfiDatabase,
  source: string,
  mode: SyncMode,
  startedAt: string,
  restoreRevision: string | null
): Promise<void> {
  await db
    .transaction('rw', db.brokerageSyncRuns, db.settings, async () => {
      if ((await getBackupRestoreRevision(db)) === restoreRevision) {
        await db.brokerageSyncRuns.add(finishRun({ id: crypto.randomUUID(), source, mode, startedAt }, ALL_CATEGORIES))
      }
    })
    .catch((error) => console.error('[sync-runner] Could not record the failed sync', error))
}

async function fetchAndSaveOnce(
  { db, provider, mode, onProgress }: SyncSourceOptions,
  startedAt: string,
  restoreRevision: string | null
): Promise<SourceSyncResult> {
  const { source } = provider
  const run = { id: crypto.randomUUID(), source, mode, startedAt }
  const adapter = new DexieSyncAdapter(db, source)
  const staged = new StagedSync(adapter)

  // A full sync leaves `since` open: the orchestrator then goes back as far as the provider allows.
  let since: Date | undefined
  let overrides: SyncCategoryOverrides | undefined
  if (mode === 'incremental') {
    since = await computeIncrementalSince(adapter, source, provider.maxLookbackDays)
    if (since && (await isDeepSyncDue(db, source))) {
      const deepSince = new Date()
      deepSince.setDate(deepSince.getDate() - DEEP_SYNC_LOOKBACK_DAYS)
      overrides = { fund_details: deepSince }
    }
  }

  await new SyncOrchestrator({ provider, database: staged, onProgress }).sync(undefined, since, overrides)

  await db.transaction(
    'rw',
    [
      db.brokeragePositions,
      db.brokeragePositionExtensions,
      db.brokerageTransactions,
      db.brokerageFundDetails,
      db.brokerageAccounts,
      db.brokerageSyncLog,
      db.brokerageSyncRuns,
      db.settings,
    ],
    async () => {
      await markEventsOutdated(db, source)
      if ((await getBackupRestoreRevision(db)) !== restoreRevision) throw new Error(RESTORED_MEANWHILE)
      await saveStaged(adapter, staged, provider, mode)
      await db.brokerageSyncRuns.add(finishRun(run, staged.failedCategories()))
      if ((overrides || mode === 'full') && staged.succeeded('fund_details')) {
        await db.settings.put({ key: deepSyncKey(source), value: String(Date.now()) })
      }
    }
  )
  await refreshPortfolioEvents(db)

  // Crypto.com reports no cost basis: recompute it from the saved ledger. Idempotent.
  if (provider instanceof CdcProvider) {
    const priceLookup = (token: string, date: string) => provider.getDailyClose(token, date)
    if (!(await enrichCdcPositions(db, priceLookup, restoreRevision))) throw new Error(RESTORED_MEANWHILE)
  }

  return {
    source,
    displayName: provider.displayName,
    failures: staged.outcomes
      .filter((log) => log.status === 'failure')
      .map((log) => ({ category: log.category, message: log.errorMessage ?? 'unknown error' })),
  }
}

function finishRun(
  run: Pick<DbBrokerageSyncRun, 'id' | 'source' | 'mode' | 'startedAt'>,
  failedCategories: SyncCategory[]
): DbBrokerageSyncRun {
  const status =
    failedCategories.length === 0 ? 'complete' : failedCategories.length < ALL_CATEGORIES.length ? 'partial' : 'failed'
  return { ...run, finishedAt: new Date().toISOString(), status, failedCategories }
}

/** Runs inside the save transaction: database calls only. */
async function saveStaged(
  adapter: DexieSyncAdapter,
  staged: StagedSync,
  provider: BrokerageProvider,
  mode: SyncMode
): Promise<void> {
  if (staged.positions) await adapter.upsertPositions(staged.positions)
  await adapter.upsertPositionExtensions(staged.extensions)
  if (staged.accounts) await adapter.upsertAccounts(staged.accounts)

  if (mode === 'full') {
    // A provider with limited history cannot return older records again, so
    // its stored records are refreshed but never removed.
    const policy = provider.maxLookbackDays === undefined ? 'replace-days' : 'keep-all'
    await adapter.refreshTransactions(staged.transactions, policy)
    // Fund details take quantity and price from the trades fetched alongside
    // them. Without those trades, stored rows are the more complete ones.
    if (staged.succeeded('transactions')) await adapter.refreshFundDetails(staged.fundDetails, policy)
    else await adapter.appendFundDetails(staged.fundDetails)
  } else {
    await adapter.appendTransactions(staged.transactions)
    await adapter.appendFundDetails(staged.fundDetails)
  }

  for (const log of staged.outcomes) await adapter.insertSyncLog(log)
}

async function isDeepSyncDue(db: LokfiDatabase, source: string): Promise<boolean> {
  const last = await db.settings.get(deepSyncKey(source))
  return !last || Date.now() - Number(last.value) > DEEP_SYNC_INTERVAL_MS
}

const CATEGORY_NAMES: Record<SyncCategory, string> = {
  positions: 'holdings',
  transactions: 'trades',
  fund_details: 'cash entries',
  account: 'cash balances',
}

/** One sentence for the user about what a sync could not update, or null when it updated everything. */
export function describeSyncFailures({ displayName, failures }: SourceSyncResult): string | null {
  if (failures.length === 0) return null
  const parts = failures.map((f) => `${CATEGORY_NAMES[f.category]} (${f.message})`)
  return `${displayName}: could not update ${parts.join(', ')}. Your saved data was kept.`
}

export interface AllSourcesSyncResult {
  /** False when no brokerage has been set up */
  anyCredentials: boolean
  /** Display names of the sources that updated completely */
  synced: string[]
  errors: string[]
}

/** Incremental sync of every source with stored credentials. Sources fail independently. */
export async function syncAllSources(
  db: LokfiDatabase,
  onProgress?: (progress: SyncProgress) => void,
  createProvider: typeof createBrokerageProvider = createBrokerageProvider
): Promise<AllSourcesSyncResult> {
  const sync = oneAtATime(() => fetchAndSaveAll(db, onProgress, createProvider))
  return thenExport(db, sync, ({ errors }) => errors.length === 0)
}

async function fetchAndSaveAll(
  db: LokfiDatabase,
  onProgress: ((progress: SyncProgress) => void) | undefined,
  createProvider: typeof createBrokerageProvider
): Promise<AllSourcesSyncResult> {
  const credentials = new CredentialManager(new DexieCredentialStore(db))
  const result: AllSourcesSyncResult = { anyCredentials: false, synced: [], errors: [] }
  const restoreRevision = await getBackupRestoreRevision(db)
  let newValues = false

  // Without it, the stored data of this broker would still seem to come from a complete last sync
  const recordSkipped = (source: string) =>
    recordFailedRun(db, source, 'incremental', new Date().toISOString(), restoreRevision)

  for (const source of CONFIGURED_SOURCES) {
    const stored = await credentials.retrieve(source)
    if (!stored) {
      // Distinguish legacy (undecryptable) credentials from absent ones
      if (await credentials.hasCredentials(source)) {
        result.anyCredentials = true
        result.errors.push(`${source}: credentials need to be re-saved (legacy format) — go to Brokerage Settings`)
        await recordSkipped(source)
      }
      continue
    }
    result.anyCredentials = true

    const provider = createProvider(source, stored)
    if (!provider) {
      result.errors.push(`${source}: stored credentials are incomplete — re-save in Brokerage Settings`)
      await recordSkipped(source)
      continue
    }

    try {
      const outcome = await fetchAndSave({ db, provider, mode: 'incremental', onProgress })
      newValues ||= hasNewValues(outcome)
      const failure = describeSyncFailures(outcome)
      if (failure) result.errors.push(failure)
      else result.synced.push(outcome.displayName)
    } catch (err) {
      result.errors.push(`${source}: ${err instanceof Error ? err.message : 'sync failed'}`)
    }
  }

  // One observation of all sources together, not one after each
  if (newValues) await recordObservation(db, restoreRevision)
  return result
}
