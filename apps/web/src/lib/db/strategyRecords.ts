/**
 * Records of the user's strategies (#44). All of it is entered by the user, so
 * no sync writes here. The rules are in docs/portfolio-strategies.md.
 *
 * What a strategy holds is never stored as a balance. It follows from the
 * entries up to a date, so any past day can be worked out again.
 *
 * Rows are never removed: `deletedAt` marks an entry that was undone.
 * An undone entry was a mistake and never counts; a real change is a new entry
 * with its own date.
 */
import type { PortfolioEventType, RecordRef } from './portfolioHistory'

export interface DbStrategy {
  id: string
  /** Free text */
  name: string
  /** Free text */
  note?: string
  createdAt: string // ISO 8601
  updatedAt: string // ISO 8601
  /** Last date it was in use. A closed strategy keeps its history. */
  closedOn?: string // YYYY-MM-DD
}

/** A holding or a cash balance, whatever row the broker reports it in */
export type AssetRef =
  | { kind: 'holding'; source: string; securityKey: string; identifier?: string }
  | { kind: 'cash'; source: string; segType?: string; currency: string }

/**
 * Why cash of a strategy cannot be spent. Without any, it is earmarked: set
 * aside for the strategy. One amount can have several reasons and still counts once.
 */
export type CashHold =
  /** Not to be spent, such as an emergency reserve */
  | 'protected'
  /** Committed to an open order or a payment on its way */
  | 'pending'
  /** Serves as collateral */
  | 'encumbered'

/** Where units or cash belong within the portfolio */
export interface StrategyPlace {
  strategyId: string
  /** Cash only */
  holds?: CashHold[]
  /** The broker's own locked amount already includes this cash */
  heldByBroker?: boolean
}

export interface DbStrategyEntry {
  id: string
  /** Entries of one action of the user; they are undone together */
  groupId: string
  /** Order within the group */
  seq: number
  /**
   * `move`: from one place to another inside the portfolio, so its total stays the same.
   * `event`: what one portfolio event did to a strategy, such as units sold and cash received.
   * `split`: multiplies all units of the asset by `ratio`.
   */
  kind: 'move' | 'event' | 'split'
  /** New York date from which it counts */
  date: string // YYYY-MM-DD
  /** Time of the linked event, when the broker gives one */
  at?: string // ISO 8601
  asset: AssetRef
  /** `amount` is money in `currency`: always for cash, and for a fixed value out of a holding */
  measure: 'units' | 'amount'
  currency?: string
  /** Signed like the holding. In a `move` it leaves `from` and arrives at `to`; in an `event` it is added to `to`. */
  quantity: number
  /** Absent means unassigned */
  from?: StrategyPlace
  /** Absent means unassigned; on an `event`, that the user chose to leave it unassigned */
  to?: StrategyPlace
  /** New units per old unit */
  ratio?: number
  /** What moved units were worth on `date`. Absent when no price was known. */
  value?: { amount: number; currency: string }
  event?: StrategyEventRef
  /** Free text */
  note?: string
  createdAt: string // ISO 8601
  updatedAt: string // ISO 8601
  deletedAt?: string // ISO 8601
}

export interface StrategyEventRef {
  id: string
  type: PortfolioEventType
  /** The broker records behind it, so the link survives if the broker renumbers them */
  records: Array<RecordRef & { key: string }>
}

/**
 * Money of a strategy that no connected broker reports, as stated by the user.
 * Shown beside the portfolio, and never part of a total or of available cash.
 * A new balance of the same account is a new row.
 */
export interface DbStrategyOutsideBalance {
  id: string
  /** Shared by all balances of one outside account */
  accountId: string
  strategyId: string
  /** Free text */
  name: string
  currency: string
  amount: number
  asOf: string // YYYY-MM-DD
  createdAt: string // ISO 8601
  updatedAt: string // ISO 8601
  deletedAt?: string // ISO 8601
}
