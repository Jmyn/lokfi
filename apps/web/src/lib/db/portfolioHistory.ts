/**
 * Records of portfolio history: normalized broker events (#42) and
 * observations captured after a sync (#43).
 *
 * They sit beside the brokerage tables, which stay the record of what the
 * broker sent. Nothing writes these tables yet.
 *
 * Only the keys and indexes in `db.ts` are fixed by the database version.
 * Other fields can be added here without a schema change, and backups carry
 * whole rows. In all of these records a missing amount means "unknown";
 * never store it as zero.
 */
import type { FundDetailType, SecurityType, SyncCategory, TradeAction } from '@lokfi/brokerage-core'

/** One run of the sync runner for one source. */
export interface DbBrokerageSyncRun {
  id: string
  source: string
  mode: 'incremental' | 'full'
  startedAt: string // ISO 8601
  finishedAt: string // ISO 8601
  /** `complete` only when every category was fetched and saved */
  status: 'complete' | 'partial' | 'failed'
  failedCategories: SyncCategory[]
}

export type PortfolioEventType =
  | Exclude<FundDetailType, 'TRADE' | 'DEPOSIT_WITHDRAWAL'>
  | TradeAction
  | 'DEPOSIT'
  | 'WITHDRAWAL'
  | 'INTEREST'
  | 'CORPORATE_ACTION'
  | 'OPTION_ASSIGNMENT'
  | 'OPTION_EXERCISE'
  | 'OPTION_EXPIRY'

/** One economic event, however many broker records describe it. */
export interface DbPortfolioEvent {
  /** Derived from the source records, so replaying a sync yields the same ID */
  id: string
  source: string
  accountId?: string
  type: PortfolioEventType
  occurredAt: string // ISO 8601 trade time, or date when the broker gives no time
  settledOn?: string // YYYY-MM-DD
  securityKey?: string // e.g. 'STK:AAPL'
  secType?: SecurityType
  identifier?: string // OCC symbol of an option contract
  /** Signed: positive adds units */
  quantity?: number
  price?: number
  currency: string
  /** Signed cash effect in `currency`, after fees and taxes */
  netAmount?: number
  fees?: number
  taxes?: number
}

/** Tables that hold original broker records */
export type BrokerRecordTable = 'brokerageTransactions' | 'brokerageFundDetails'

/** Links an event to one original record that is evidence for it. */
export interface DbPortfolioEventLink {
  eventId: string
  recordTable: BrokerRecordTable
  recordId: string
}

/** A manual correction. Survives syncs, full syncs and restores. */
export interface DbPortfolioEventOverride {
  id: string
  eventId: string
  /** Fields that replace the normalized ones */
  changes: Partial<Omit<DbPortfolioEvent, 'id'>>
  note?: string
  createdAt: string // ISO 8601
}

/** The portfolio as it was captured at one moment. Never changed once written. */
export interface DbPortfolioObservation {
  id: string
  capturedAt: string // ISO 8601, exact time of capture
  /** New York trading date the values belong to; `capturedAt` allows recalculating it */
  valuationDate: string // YYYY-MM-DD
  /** `legacy` marks a former daily total: no holdings, and left out of returns */
  status: 'complete' | 'partial' | 'legacy'
  /** Captured during US market hours, so not a closing value */
  provisional: boolean
  /** Sync runs the values came from */
  syncRunIds: string[]
  /** Net asset value by currency, e.g. USD and SGD */
  nav: Record<string, number>
  /** The exact rates used. Backups leave out `fxRates`, so each observation carries its own. */
  fx?: { base: string; date: string; provider?: string; rates: Record<string, number> }
}

export interface DbPortfolioObservationPosition {
  observationId: string
  positionId: string
  source: string
  securityKey: string
  secType?: SecurityType
  identifier?: string
  currency: string
  quantity: number
  multiplier?: number
  price?: number
  marketValue?: number
  avgCost?: number
  bucketId?: string
}

export interface DbPortfolioObservationCash {
  observationId: string
  accountId: string
  source: string
  currency: string
  segType?: string
  balance?: number
}
