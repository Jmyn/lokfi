# Strategies

A strategy is a purpose the user gives to part of the portfolio. Code is in `apps/web/src/lib/investments/strategies`, and the record types in `apps/web/src/lib/db/strategyRecords.ts`. Buckets are separate and unchanged.

## Principles

- Only the user assigns. An event, symbol or bucket never decides a strategy.
- Strategies plus the unassigned rest always equal the portfolio total of [portfolio-valuation.md](portfolio-valuation.md). The rest is what is left over, so it goes negative when too much is assigned.
- Balances are not stored. They follow from dated entries, so any day can be worked out again.

## Entries

| Kind | Meaning |
|---|---|
| `move` | Units or cash go from one place to another. Without `from` or `to`, that side is unassigned. |
| `event` | What a portfolio event did to a strategy. Without `to`, the user left it unassigned. |
| `split` | All units of the asset are multiplied |

Entries of one action share a `groupId` and are undone together. Undo sets `deletedAt`: the entry was a mistake and never counts. A real change is a new entry with its own date. Nothing is removed.

Entries apply in order of New York date, then of saving. A holding assigned on a date is taken to include the events of that date up to the moment it was saved.

## Reading

- `allocatePortfolio(snapshot, entries)` splits the current portfolio, `allocateObservation(db, id)` a recorded one. Both return the parts, the rest and a `state` for each holding and cash balance, and the value of each strategy.
- `findOpenEvents` lists events the user still has to assign.
- `strategyFlows` gives money in and out of each strategy. A transfer is `internal` and adds up to zero; deposits and withdrawals are `external`. Trades and income inside a strategy are not flows.
- `strategyIncome` separates income that stayed from income that was paid out.

Cash of an event counts from the day the broker booked it, separately for each booking day.

## Checks

- A place cannot give more than it holds, at any date.
- An assignment must fit what was held on its date and on every later date with changes. Past dates use complete observations: those of that day, or else the nearest before and after. A sale that is not assigned yet explains a later shortage.
- Assigning an event is not compared with the holding, because the event shows that the units existed.
- A fixed amount is only checked on its own date, because the price can fall later. Then the holding is marked `too_much_money`.

## Cash

Cash of a strategy is earmarked, or has one or more reasons: protected, pending, encumbered. Each amount counts once, however many reasons it has.

Available is the smaller of these two, and never below zero:

- balance, less all strategy cash, less what only the broker holds
- the broker's own available cash, less strategy cash the broker does not already hold

The broker holds `lockedCash` plus `cashInTransit`. Strategy cash with `heldByBroker` is taken to be part of it. An unreported balance makes everything unknown, not zero.

A broker can switch between one overall balance and one for each segment. Lokfi does not guess which segment assigned cash is in. The old account is then `account_changed`, and nothing in that broker and currency is shown as available until the user moves the assigned cash.

Balances outside Lokfi are entered by the user. They are never part of a total or of available cash.

## Not verified on a real account

Tiger's locked, in-transit and available cash, see [portfolio-observations.md](portfolio-observations.md).
