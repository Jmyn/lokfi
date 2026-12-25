# How Lokfi records portfolio history

After each sync that brought new holdings or balances, Lokfi stores an observation: holdings, cash, exchange rates and totals as they were at that moment. `apps/web/src/lib/investments/observations.ts` writes them; `portfolioPerformance.ts` reads them for the chart. An observation is never changed. Later syncs, new rates and a different display currency do not affect it.

## What is stored

| Table | Contents |
|---|---|
| `brokerageSyncRuns` | Every sync of a broker, including failed ones: when, how, and which parts failed |
| `portfolioObservations` | Trading date, status and reasons, totals in USD, SGD and HKD, amounts per original currency, the rates used with their date and provider, and the sync runs behind it |
| `portfolioObservationPositions` | Each holding: quantity, price, market value, contribution to the total, average cost and bucket |
| `portfolioObservationCash` | Each cash balance, plus the details below |

An amount that is not known is absent, never zero. A total is absent when an exchange rate for it is missing. Strategies are not stored here: they are looked up by date, so a correction also applies to the past. See [portfolio-strategies.md](portfolio-strategies.md).

### Cash details

Available cash, withdrawable cash, cash in transit, locked cash (pending commitments) and margin requirements (collateral) are stored when the broker supplies them. Every row lists the others in `unknown`. Neither broker supplies settled cash separately. Tiger's fields follow the names in its SDK and have not been confirmed on a real account.

## Trading date

A value belongs to a New York trading date. Before the market opens at 9:30, prices still belong to the previous trading day, so a sync at 9 a.m. on Tuesday in Singapore counts for Monday. During market hours an observation is `provisional`. Weekends and exchange holidays belong to the trading day before. `tradingCalendar.ts` calculates holidays and 1 p.m. closes; it does not know exceptional closures.

The time that counts is when a broker's holdings were requested (`sources[].pricedAt`). Crypto trades all day, so its price is the one at that time, not at the close.

## Complete or partial

An observation is `complete` only when all of this holds. Otherwise it is `partial` and lists the reasons in `issues`.

- The last sync of every connected broker succeeded in all parts. An attempt that could not start, for example because the credentials must be saved again, counts as failed.
- All prices belong to the same trading date.
- Every holding has a price, every balance is known, and exchange rates exist and are at most 7 days older than the trading date.
- Every broker reported its own total (for Tiger, that includes the securities segment), and Lokfi's total matches it within the tolerance in [portfolio-valuation.md](portfolio-valuation.md).

A sync in which neither holdings nor balances arrived records only the run.

## Daily close

Every observation is kept. For each date the chart uses:

1. the first complete observation after the market closed, so that a close does not move when Lokfi syncs again
2. otherwise the last complete one from while the market was open
3. otherwise a legacy total

Trading days without a complete observation are gaps, for example because Lokfi was not open. A day counts once its market has closed. They are listed by `historyGaps` and never filled in.

## Repeated capture

The ID is made from the IDs of the sync runs. Capturing the same runs again adds nothing, while every new sync gives a new observation. All brokers synced together give one observation.

Syncs run one after the other, for all brokers and across tabs, until their observation is stored. Otherwise a second sync could replace the holdings before the first is recorded. A browser without the Web Locks API only keeps this order within a tab.

## Legacy totals

Earlier versions saved one total per day, in one currency, while the Overview was open. Each becomes a `legacy` observation with only that total. This happens when the app starts and when a backup is restored, and can run repeatedly. The old `portfolioSnapshots` rows stay but are no longer written. Legacy totals appear on the chart but are left out of returns. Shown in another currency than they were saved in, they use today's rate, because the original rate was not stored.
