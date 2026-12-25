/**
 * Records of portfolio history: normalized broker events (#42) and
 * observations captured after a sync (#43).
 *
 * They sit beside the brokerage tables, which stay the record of what the
 * broker sent. Events are rebuilt from those records after every sync, see
 * `lib/investments/events`; only the overrides hold something the user entered.
 *
 * Only the keys and indexes in `db.ts` are fixed by the database version.
 * Other fields can be added here without a schema change, and backups carry
 * whole rows. In all of these records a missing amount means "unknown";
 * never store it as zero.
 */
import type {
  BrokerageCashDetails,
  FundDetailType,
  SecurityType,
  SyncCategory,
  TradeAction,
} from '@lokfi/brokerage-core'
import type { CurrencySubtotal, ValuationIssue } from '../investments/portfolioValuation'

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
  /**
   * When the cash moved, if any of it was booked on another day than the trade.
   * The amounts add up to `netAmount`. Absent means all of it at `occurredAt`.
   */
  cashMoves?: Array<{ at: string; amount: number }>
  fees?: number
  taxes?: number
  /** Symbol as the broker wrote it, also when the exact security is not known */
  symbol?: string
  /** Value in `currency` of units received or sent without cash, such as a staking reward */
  inKindValue?: number
  /** `estimate`: calculated from a fill, because no cash entry was found for it */
  amountSource?: 'broker' | 'estimate'
  /** Shared by separate events that belong together: both legs of a conversion, an option and its shares */
  groupId?: string
  /** Units of the other currency per unit of `currency`, for one leg of a conversion */
  fxRate?: number
  /** What the records could not settle; the user can */
  review?: EventReview[]
}

export type EventReviewKind =
  /** The broker's type is not known to Lokfi */
  | 'unclassified'
  /** A fill and cash entries that may be one trade, but whose amounts differ. One review per entry. */
  | 'possible_same_trade'
  /** A trade whose cash entry should have arrived by now */
  | 'no_cash_entry'
  /** A cash entry for a trade without a matching fill, so the units are not known */
  | 'no_fill'
  /** A conversion with only one clear leg */
  | 'unpaired_conversion'
  /** An assignment, exercise or expiry whose contract is not clear */
  | 'unclear_option'
  /** Identical entries, counted once */
  | 'repeated_entry'

export interface EventReview {
  kind: EventReviewKind
  /** The other record in question, for `possible_same_trade` */
  record?: RecordRef
  /**
   * For `possible_same_trade`: identical entries that complete the amount and
   * would join the trade as well. `added` is the part that is not counted yet.
   */
  repeats?: { amount: number; added: number }
}

export interface RecordRef {
  recordTable: BrokerRecordTable
  recordId: string
}

/** Tables that hold original broker records */
export type BrokerRecordTable = 'brokerageTransactions' | 'brokerageFundDetails'

/** Links an event to one original record that is evidence for it. */
export interface DbPortfolioEventLink {
  eventId: string
  recordTable: BrokerRecordTable
  recordId: string
  /** Set if the broker sent this entry more than once. All events of the entry have the same values. */
  repeats?: EntryRepeats
}

/** How often an entry was sent, how many of these count, and what shows that */
export interface EntryRepeats {
  sent: number
  counted: number
  /**
   * `amount`: a trade needs them to add up. `trades`: inferred from other trades.
   * `balance`: the whole ledger adds up to the broker's balance only this way.
   * `user`: decided in Review. `open`: not known, so they count once.
   */
  reason: 'amount' | 'trades' | 'balance' | 'user' | 'open'
}

/** A manual correction. Survives syncs, full syncs and restores. */
export interface DbPortfolioEventOverride {
  id: string
  eventId: string
  /** Fields that replace the normalized ones */
  changes: Partial<Omit<DbPortfolioEvent, 'id'>>
  /** Review questions this answers. A question of another kind may still come up later. */
  reviewed?: EventReviewKind[]
  /**
   * An answer that changes how records are combined: `same_trade` joins the
   * fill and the cash entry, `separate` keeps them apart, and `count_all` makes
   * every repeated entry an event of its own.
   */
  decision?: 'same_trade' | 'separate' | 'count_all'
  /** The records the user looked at, so the override follows them if their IDs or the event ID change */
  records?: Array<RecordRef & { key: string }>
  note?: string
  /** Shared by the answers given to a whole group at once, so they can be undone together */
  batchId?: string
  createdAt: string // ISO 8601
}

/** One broker's part in an observation */
export interface ObservationSource {
  source: string
  /** The source's latest sync run */
  syncRunId: string
  status: DbBrokerageSyncRun['status']
  /** When the holdings were requested. Earlier than the latest run if that run could not read them; absent if none could. */
  pricedAt?: string // ISO 8601
}

/** Why an observation is not complete */
export type ObservationIssue =
  | ValuationIssue
  | { kind: 'not_synced'; source: string }
  | { kind: 'sync_failed'; source: string; categories: SyncCategory[] }
  /** The source's prices belong to an earlier trading day than the others' */
  | { kind: 'older_prices'; source: string; pricedAt: string }
  | { kind: 'old_rates'; date: string }
  | { kind: 'no_broker_total'; source: string }

/** The portfolio as it was captured at one moment. Never changed once written. */
export interface DbPortfolioObservation {
  /** Derived from the sync runs, so capturing the same runs again yields the same ID */
  id: string
  /** When the last sync run it uses finished. Absent on `legacy` rows, which only have a date. */
  capturedAt?: string // ISO 8601
  /** New York trading date the prices belong to; `sources[].pricedAt` allows recalculating it */
  valuationDate: string // YYYY-MM-DD
  /** `legacy` marks a former daily total: no holdings, and left out of returns */
  status: 'complete' | 'partial' | 'legacy'
  /** Prices were read during US market hours, so not a closing value. Absent on `legacy` rows. */
  provisional?: boolean
  /** Sync runs the values came from */
  syncRunIds: string[]
  sources?: ObservationSource[]
  /** Net asset value by currency, e.g. USD and SGD. A currency without a rate is absent. */
  nav: Record<string, number>
  /** Unconverted holdings and cash in each currency */
  subtotals?: CurrencySubtotal[]
  /** Empty when `status` is `complete` */
  issues?: ObservationIssue[]
  /** The valuation rules used; absent on legacy rows from before docs/portfolio-valuation.md */
  valuationVersion?: 2
  /** A legacy total that was already known to leave something out */
  legacyIncomplete?: boolean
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
  /** As the broker reported it */
  marketValue?: number
  /** What the holding adds to `nav`, in `currency`: signed, and only the open profit or loss of a future */
  navValue?: number
  avgCost?: number
  bucketId?: string
}

export interface DbPortfolioObservationCash extends BrokerageCashDetails {
  observationId: string
  accountId: string
  source: string
  currency: string
  segType?: string
  balance?: number
  /** The broker's own total for this account or segment */
  netLiquidation?: number
  /** Details the broker did not supply */
  unknown?: (keyof BrokerageCashDetails)[]
}
