/** Reading rules that travel inside the file, because another AI agent reads it. */
const NULLS =
  'null means unknown, never zero. An amount is in the currency named beside it, or in USD if its name ends in Usd.'
const EVENTS =
  'Add up events only. records show the broker entries behind an event, and distributions in the current file regroup dividend and tax events. Adding them to events counts money twice. A payment in distributions is grouped under the date of its dividend; its entries give the real date of each tax entry and refund. A refund is not new income. If a record has repeats, the broker sent it more than once: reason open means that one of them counts and the others may be missing.'
const MONTHS =
  'A month you receive replaces your copy of that month. If export.idSpace changes, discard everything you stored and start again from a history file.'

export const CURRENT_GUIDE = [
  NULLS,
  'totals.valued is the portfolio value, already added up. Do not add positions and cash yourself. If totals.complete is false, unresolved says what is missing.',
  EVENTS,
  'allocations split holdings and cash that are already in the totals, so they never add value. Holdings not listed there are wholly unassigned. If state is not ok, more was assigned than is held or something is unknown. protected, pending and encumbered can overlap, so do not add them. allocationHeadroom is only the cash that no strategy or broker hold has claimed. It is not cash that can be spent. Balances under outside are stated by the user and are in no total.',
  'Whether cash can be spent is never certain, because open orders are not known. spendable.atMost is an upper limit from what is known, and spendable.notKnown lists what is missing. Do not size an order from allocationHeadroom.',
  'reconciliation compares the two snapshots it names, which can be older than the holdings in this file (isCurrent is false). not_available means nothing was compared, which is not the same as a match. unknown and not_covered rows are not confirmed. A difference with timing.status timing is settled: its entries were booked on another day than the cash moved, and count once. possible_timing is not settled. differences lists what the events did not explain in any snapshot, also before opening. Treat results for a period with unexplained or possible_timing differences as provisional.',
  'Each option is described on its own. grossCashRequired is the cash one assigned leg needs for a time, before any other leg is used. Lokfi does not recognise spreads, so do not add these amounts up as a loss or a commitment without matching the legs yourself.',
  'months lists every month Lokfi knows. If included is false and you do not hold that month with the same contentHash, ask for a history file. Until then treat the month as a gap.',
  MONTHS,
  'A text export with the same exportedAt shows the same data. Use one of the two, never both.',
]

export const HISTORY_GUIDE = [NULLS, EVENTS, MONTHS]
