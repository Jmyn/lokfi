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
import { fundDetailKey, transactionKey } from './record-keys'
import type { SyncDatabase } from './sync-orchestrator'

/**
 * What a full sync does with stored records the broker did not return again.
 *
 * - `replace-days`: a day the broker returned records for is replaced as a
 *   whole; days it returned nothing for are kept.
 * - `keep-all`: nothing stored is removed.
 */
export type RefreshPolicy = 'replace-days' | 'keep-all'

interface Reconciled<T> {
  /** Fetched rows that describe an entry not stored yet */
  added: T[]
  /** Fetched rows stored under the same ID, with the stored version */
  known: Array<{ fetched: T; stored: T }>
}

/**
 * Tell new rows from ones already stored, without losing genuine repeats.
 *
 * A broker may return a stored entry under a new ID, so a row with an unknown
 * ID is compared by content. It is new only if the answer holds more rows with
 * that content than the database does: two equal fees are two fees. This needs
 * a complete answer for the days it covers, which providers guarantee.
 */
export function reconcileRows<T extends { id: string }>(
  fetched: T[],
  stored: T[],
  keyOf: (row: T) => string
): Reconciled<T> {
  const storedById = new Map(stored.map((row) => [row.id, row]))
  const unmatched = new Map(stored.map((row) => [row.id, keyOf(row)]))
  const known: Reconciled<T>['known'] = []
  const candidates: T[] = []
  for (const row of new Map(fetched.map((row) => [row.id, row])).values()) {
    const match = storedById.get(row.id)
    if (match) {
      known.push({ fetched: row, stored: match })
      unmatched.delete(row.id)
    } else candidates.push(row)
  }

  const renumbered = new Map<string, number>()
  for (const key of unmatched.values()) renumbered.set(key, (renumbered.get(key) ?? 0) + 1)
  const added = candidates.filter((row) => {
    const left = renumbered.get(keyOf(row)) ?? 0
    if (left > 0) renumbered.set(keyOf(row), left - 1)
    return left === 0
  })
  return { added, known }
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
    await this.append(this.db.brokerageTransactions, transactions, transactionKey)
  }

  async appendFundDetails(fundDetails: BrokerageFundDetail[]): Promise<void> {
    if (fundDetails.length === 0) return
    await this.append(this.db.brokerageFundDetails, fundDetails, fundDetailKey, (stored, { repeatIds, tradeId }) => {
      const same = tradeId === stored.tradeId && String(repeatIds ?? '') === String(stored.repeatIds ?? '')
      return same ? stored : { ...stored, repeatIds, tradeId }
    })
  }

  /**
   * Add new rows and corrected ones. A stored row whose content is unchanged
   * stays as it is, because it may carry details the fetched one lacks.
   */
  private async append<T extends { id: string }>(
    table: Table<T>,
    fetched: T[],
    keyOf: (row: T) => string,
    merge: (stored: T, fetched: T) => T = (stored) => stored
  ): Promise<void> {
    const stored = await table.where('source').equals(this.source).toArray()
    const { added, known } = reconcileRows(fetched, stored, keyOf)
    const changed = known
      .map((row) => (keyOf(row.fetched) === keyOf(row.stored) ? merge(row.stored, row.fetched) : row.fetched))
      .filter((row, i) => row !== known[i].stored)
    await table.bulkPut([...added, ...changed])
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
    const fresh = [...new Map(fetched.map((row) => [row.id, row])).values()]
    const stored = await table.where('source').equals(this.source).toArray()

    if (policy === 'replace-days') {
      const days = new Set(fresh.map((row) => dateOf(row).slice(0, 10)))
      await table.bulkDelete(stored.filter((row) => days.has(dateOf(row).slice(0, 10))).map((row) => row.id))
      await table.bulkPut(fresh)
      return
    }

    const { added, known } = reconcileRows(fresh, stored, keyOf)
    await table.bulkPut([...added, ...known.map((row) => row.fetched)])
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
