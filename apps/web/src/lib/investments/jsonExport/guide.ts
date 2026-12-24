/** Reading rules that travel inside the file, because another AI agent reads it. */
const NULLS =
  'null means unknown, never zero. An amount is in the currency named beside it, or in USD if its name ends in Usd.'
const EVENTS =
  'Add up events only. records show the broker entries behind an event, and distributions in the current file regroup dividend and tax events. Adding them to events counts money twice.'
const MONTHS =
  'A month you receive replaces your copy of that month. If export.idSpace changes, discard everything you stored and start again from a history file.'

export const CURRENT_GUIDE = [
  NULLS,
  'totals.valued is the portfolio value, already added up. Do not add positions and cash yourself. If totals.complete is false, unresolved says what is missing.',
  EVENTS,
  'allocations split holdings and cash that are already in the totals, so they never add value. Holdings not listed there are wholly unassigned. If state is not ok, more was assigned than is held or something is unknown. protected, pending and encumbered can overlap, so do not add them; use available. Balances under outside are stated by the user and are in no total.',
  'months lists every month Lokfi knows. If included is false and you do not hold that month with the same contentHash, ask for a history file. Until then treat the month as a gap.',
  MONTHS,
  'A text export with the same exportedAt shows the same data. Use one of the two, never both.',
]

export const HISTORY_GUIDE = [NULLS, EVENTS, MONTHS]
