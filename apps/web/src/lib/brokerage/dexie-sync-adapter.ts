/**
 * Dexie-backed SyncDatabase adapter.
 *
 * Implements the SyncDatabase interface used by SyncOrchestrator,
 * translating calls into Dexie table operations on the brokerage_* stores.
 */

import type {
  BrokerageAccount,
  BrokerageFundDetail,
  BrokeragePosition,
  BrokeragePositionExtension,
  BrokerageSyncLog,
  BrokerageTransaction,
} from '@lokfi/brokerage-core'
import type { Table } from 'dexie'
import type { LokfiDatabase } from '../db/db'
import type { SyncDatabase } from './sync-orchestrator'

/**
 * What a full sync does with stored records the broker did not return again.
 *
 * - `replace-days`: a day the broker returned records for is replaced as a
 *   whole; days it returned nothing for are kept.
 * - `keep-all`: nothing stored is removed.
 */
export type RefreshPolicy = 'replace-days' | 'keep-all'

// Content-based dedup: defend against the provider returning the same order
// with different IDs across sync runs (e.g. from API pagination changes or
// chunk-boundary straddling). Uses symbol + action + qty + price + date as
// the natural business key for a trade fill.
const transactionKey = (t: BrokerageTransaction) =>
  `${t.source}|${t.symbol}|${t.secType ?? 'STK'}|${t.action}|${t.quantity}|${t.price}|${t.executedAt}`

const fundDetailKey = (fd: BrokerageFundDetail) =>
  `${fd.source}|${fd.symbol ?? ''}|${fd.businessDate}|${fd.amount}|${fd.classifiedType}`

function dedupeBy<T>(rows: T[], keyOf: (row: T) => string): T[] {
  const seen = new Set<string>()
  return rows.filter((row) => {
    const key = keyOf(row)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Reads and writes the records of one source; never touches another source's. */
export class DexieSyncAdapter implements SyncDatabase {
  private db: LokfiDatabase
  private source: string

  constructor(db: LokfiDatabase, source: string) {
    this.db = db
    this.source = source
  }

  /** Replace the source's holdings. An empty list means everything was sold. */
  async upsertPositions(positions: BrokeragePosition[]): Promise<void> {
    // Note: source is not indexed on brokeragePositions, so use filter() instead of where()
    const stored = await this.db.brokeragePositions.filter((p) => p.source === this.source).primaryKeys()
    const held = new Set(positions.map((p) => p.id))
    const gone = stored.filter((id) => !held.has(id))
    await this.db.brokeragePositions.bulkDelete(gone)
    await this.db.brokeragePositionExtensions.where('positionId').anyOf(gone).delete()
    await this.db.brokeragePositions.bulkPut(positions)
  }

  async upsertPositionExtensions(extensions: BrokeragePositionExtension[]): Promise<void> {
    if (extensions.length === 0) return
    // Use composite key (positionId + key) for upsert
    const tx = this.db.brokeragePositionExtensions
    for (const ext of extensions) {
      await tx.put(ext)
    }
  }

  async appendTransactions(transactions: BrokerageTransaction[]): Promise<void> {
    if (transactions.length === 0) return

    const deduped = dedupeBy(transactions, transactionKey)

    // Cross-check against existing records in the DB (streamed to avoid
    // loading the entire table into memory for large histories).
    const existingKeys = new Set<string>()
    await this.db.brokerageTransactions.each((t) => {
      existingKeys.add(transactionKey(t))
    })
    const toInsert = deduped.filter((t) => !existingKeys.has(transactionKey(t)))

    if (toInsert.length > 0) {
      await this.db.brokerageTransactions.bulkPut(toInsert)
    }
  }

  async appendFundDetails(actions: BrokerageFundDetail[]): Promise<void> {
    if (actions.length === 0) return

    // Tiger returns the same trade once per linked account
    const deduped = dedupeBy(actions, fundDetailKey)

    // Load existing records in the covered date range to detect cross-sync duplicates
    const dates = deduped.map((fd) => fd.businessDate).filter(Boolean) as string[]
    if (dates.length === 0) {
      await this.db.brokerageFundDetails.bulkPut(deduped)
      return
    }

    const minDate = dates.reduce((a, b) => (a < b ? a : b))
    const maxDate = dates.reduce((a, b) => (a > b ? a : b))
    const sourceSet = new Set(deduped.map((fd) => fd.source))

    const existing = await this.db.brokerageFundDetails
      .where('businessDate')
      .between(minDate, maxDate, true, true)
      .filter((fd) => sourceSet.has(fd.source))
      .toArray()

    const existingKeys = new Set(existing.map(fundDetailKey))
    const toInsert = deduped.filter((fd) => !existingKeys.has(fundDetailKey(fd)))

    if (toInsert.length > 0) {
      await this.db.brokerageFundDetails.bulkPut(toInsert)
    }
  }

  /** Store trades from a full sync, overwriting older versions of the same records. */
  async refreshTransactions(transactions: BrokerageTransaction[], policy: RefreshPolicy): Promise<void> {
    await this.refresh(this.db.brokerageTransactions, transactions, transactionKey, (t) => t.executedAt, policy)
  }

  /** Store fund details from a full sync, overwriting older versions of the same records. */
  async refreshFundDetails(fundDetails: BrokerageFundDetail[], policy: RefreshPolicy): Promise<void> {
    await this.refresh(this.db.brokerageFundDetails, fundDetails, fundDetailKey, (fd) => fd.businessDate, policy)
  }

  private async refresh<T extends { id: string }>(
    table: Table<T>,
    fetched: T[],
    keyOf: (row: T) => string,
    dateOf: (row: T) => string,
    policy: RefreshPolicy
  ): Promise<void> {
    const fresh = dedupeBy(fetched, keyOf)
    const stored = await table.where('source').equals(this.source).toArray()

    if (policy === 'replace-days') {
      const days = new Set(fresh.map((row) => dateOf(row).slice(0, 10)))
      await table.bulkDelete(stored.filter((row) => days.has(dateOf(row).slice(0, 10))).map((row) => row.id))
      await table.bulkPut(fresh)
      return
    }

    const storedIdByKey = new Map(stored.map((row) => [keyOf(row), row.id]))
    await table.bulkPut(fresh.filter((row) => (storedIdByKey.get(keyOf(row)) ?? row.id) === row.id))
  }

  /**
   * Replace the source's cash balances with the fetched ones, so a balance the
   * broker no longer reports does not linger. Providers must throw rather than
   * return an incomplete list; an empty list changes nothing.
   */
  async upsertAccounts(accounts: BrokerageAccount[]): Promise<void> {
    if (accounts.length === 0) return
    await this.db.brokerageAccounts.where('source').equals(accounts[0].source).delete()
    await this.db.brokerageAccounts.bulkPut(accounts)
  }

  async insertSyncLog(log: BrokerageSyncLog): Promise<void> {
    await this.db.brokerageSyncLog.add(log)
  }

  async getSyncLogs(source: string): Promise<BrokerageSyncLog[]> {
    return this.db.brokerageSyncLog.where('source').equals(source).toArray()
  }
}
