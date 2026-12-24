import type Dexie from 'dexie'
import { convertDailyTotals } from '../investments/legacyTotals'
import { createDefaultPortfolioBuckets } from '../investments/portfolioBuckets'
import type { LokfiDatabase } from './db'
import type { DbStrategyEntry } from './strategyRecords'

/**
 * The tables each backup version added. Every version also contains all
 * tables of the versions before it.
 *
 * A new database table goes here under a new version, in the same change that
 * adds it to `db.ts`. Export, validation, restore and the older versions all
 * follow from this list. Never edit a version that has been released.
 */
const TABLES_ADDED_IN = {
  1: ['transactions', 'rules', 'categories', 'customParsers', 'budgets'],
  2: [
    'brokeragePositions',
    'brokeragePositionExtensions',
    'brokerageTransactions',
    'brokerageAccounts',
    'brokerageSyncLog',
    'brokerageCredentials',
  ],
  3: ['brokerageFundDetails'],
  4: ['portfolioBuckets', 'portfolioBucketAssignments'],
  5: ['portfolioSnapshots'],
  6: ['costBasisOverrides'],
  7: [
    'brokerageSyncRuns',
    'portfolioEvents',
    'portfolioEventLinks',
    'portfolioEventOverrides',
    'portfolioObservations',
    'portfolioObservationPositions',
    'portfolioObservationCash',
  ],
  8: ['strategies', 'strategyEntries', 'strategyOutsideBalances'],
  9: ['exportIdentity'],
} as const

export type BackupVersion = keyof typeof TABLES_ADDED_IN
type BackupTable = (typeof TABLES_ADDED_IN)[BackupVersion][number]

export const BACKUP_VERSION = 9 satisfies BackupVersion

/** Tables left out of backups on purpose: device settings, and rates that can be downloaded again */
export const NOT_BACKED_UP = ['settings', 'fxRates']

const VERSIONS = Object.keys(TABLES_ADDED_IN).map(Number) as BackupVersion[]
const ALL_TABLES = tablesOf(BACKUP_VERSION)

function tablesOf(version: BackupVersion): BackupTable[] {
  return VERSIONS.filter((added) => added <= version).flatMap((added) => [...TABLES_ADDED_IN[added]])
}

const restoreRevisionKey = 'backup-restore-revision'

export async function getBackupRestoreRevision(db: LokfiDatabase): Promise<string | null> {
  return (await db.settings.get(restoreRevisionKey))?.value ?? null
}

export type LokfiBackup = { version: BackupVersion; exportedAt?: string } & Record<BackupTable, unknown[]>

export function validateBackupShape(data: unknown): { valid: true } | { valid: false; message: string } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, message: 'Invalid backup file: expected an object.' }
  }
  const candidate = data as Record<string, unknown>
  const version = VERSIONS.find((known) => known === Number(candidate.version))
  if (!version) {
    return { valid: false, message: 'Invalid backup file: unsupported backup version.' }
  }
  const missing = tablesOf(version).find((table) => !Array.isArray(candidate[table]))
  if (missing) {
    return { valid: false, message: `Invalid v${version} backup file: missing ${missing} array.` }
  }
  return { valid: true }
}

/** Fill the tables that an older backup does not know with empty lists. */
export function normalizeBackupForImport(data: Record<string, unknown>): LokfiBackup {
  const version = Number(data.version) as BackupVersion
  const included = new Set(tablesOf(version))
  const tables = Object.fromEntries(
    ALL_TABLES.map((table) => [table, included.has(table) ? (data[table] as unknown[]) : []])
  ) as Record<BackupTable, unknown[]>
  return {
    version,
    exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt : undefined,
    ...tables,
  }
}

export function buildImportSummary(data: LokfiBackup): string {
  return (
    `This will replace all current data with the backup:\n` +
    `• ${data.transactions.length} transaction(s)\n` +
    `• ${data.rules.length} rule(s)\n` +
    `• ${data.categories.length} categor(ies)\n` +
    `• ${data.customParsers.length} parser profile(s)\n` +
    `• ${data.budgets.length} budget(s)\n` +
    `• ${data.brokeragePositions.length} brokerage position(s)\n` +
    `• ${data.brokerageTransactions.length} brokerage trade(s)\n` +
    `• ${data.brokerageFundDetails.length} fund detail(s)\n` +
    `• ${data.brokerageAccounts.length} brokerage account(s)\n` +
    `• ${data.brokerageCredentials.length} credential(s) (encrypted)\n` +
    `• ${data.portfolioBuckets.length} portfolio bucket(s)\n` +
    `• ${data.portfolioBucketAssignments.length} portfolio bucket assignment(s)\n` +
    `• ${data.portfolioSnapshots.length} portfolio snapshot(s)\n` +
    `• ${data.costBasisOverrides.length} cost-basis override(s)\n` +
    `• ${data.portfolioEvents.length} portfolio event(s)\n` +
    `• ${data.portfolioEventOverrides.length} event correction(s)\n` +
    `• ${data.portfolioObservations.length} portfolio observation(s)\n` +
    `• ${data.strategies.length} strateg(ies)\n` +
    `• ${data.strategyEntries.filter((entry) => !(entry as DbStrategyEntry).deletedAt).length} strategy entr(ies)\n` +
    `Current data will be overwritten. Are you sure?`
  )
}

/**
 * Read every backed-up table. A database that has not been upgraded yet gets
 * the newest backup version whose tables it has, so the Lokfi build that
 * created it can still read the file.
 */
export async function buildBackupPayload(db: Dexie): Promise<LokfiBackup & { exportedAt: string }> {
  const present = new Set(db.tables.map((table) => table.name))
  const version = [...VERSIONS].reverse().find((v) => tablesOf(v).every((table) => present.has(table)))
  if (!version) throw new Error('This database has no data that can be backed up.')

  const names = tablesOf(version)
  // One read transaction, so a sync that finishes meanwhile is in the file completely or not at all.
  const rows = await db.transaction('r', names, () => Promise.all(names.map((name) => db.table(name).toArray())))
  const tables = Object.fromEntries(names.map((name, i) => [name, rows[i]])) as Record<BackupTable, unknown[]>
  return { version, exportedAt: new Date().toISOString(), ...tables }
}

export async function importBackupPayload(db: LokfiDatabase, data: LokfiBackup): Promise<void> {
  await db.transaction('rw', ['settings', ...ALL_TABLES], async () => {
    for (const name of ALL_TABLES) {
      const rows = name === 'portfolioBuckets' && data[name].length === 0 ? createDefaultPortfolioBuckets() : data[name]
      await db.table(name).clear()
      if (rows.length) await db.table(name).bulkAdd(rows)
    }
    // Backups from before observations existed hold only daily totals
    await convertDailyTotals(db)
    await db.settings.put({ key: restoreRevisionKey, value: crypto.randomUUID() })
  })
}
