# How Lokfi values the portfolio

`apps/web/src/lib/investments/portfolioValuation.ts` is the only place that adds up a portfolio. The Overview and the recorded history call it, and so does the JSON export. The text export has no combined total, but its lines follow the same rules.

## Cash

- Cash is grouped by broker and currency. Lokfi stores one account per broker.
- Tiger Standard (Prime) and paper accounts are read from `prime_assets`, which gives the cash in each currency for each segment (securities, futures, funds). Segments hold separate money, so they are added together.
- Tiger Global accounts (IDs starting with `U` or `DU`) are read from `assets`, which gives an overall balance and the same money again by segment. Only one of the two is counted: the segments when the securities segment is present and every balance is known, otherwise the overall balance.
- The Overview lists where the cash is held (`cashParts`): broker, currency, and segment when a broker holds cash in several. The parts add up to the cash figure. Zero balances are not listed, and one without an exchange rate is marked as not included.
- Money invested in a fund, including a money market fund, is a holding and not cash. The Overview lists it apart from the cash (`fundParts`). Only money waiting in the broker's fund account is cash.
- Debits stay negative. A balance the broker did not report is missing, not zero.
- Each sync replaces all of a broker's stored balances, so one it no longer reports does not linger. An answer that may be incomplete fails instead, and the stored balances stay.

## Holdings

- The broker's market value already includes quantity and contract multiplier, so it is used as is. Shorts are always negative.
- A future counts as its unrealized profit or loss, not its notional value.
- Tiger lists funds only when asked, so Standard accounts are read with two requests: stocks and options, then funds. If either fails, the saved holdings are kept.
- A holding without a market value is left out and flagged. Its cost is never used instead.

## Currencies

- Rates are Lokfi's cached daily rates against USD. An amount without a rate is left out and flagged.
- With "Original" selected, each currency is listed separately and nothing is added across currencies. Bucket shares then use USD when several currencies are held.

## Flags

| Flag | Meaning | In the total? |
|---|---|---|
| No price, no cash balance, no exchange rate | The total is incomplete | No |
| Stale | Data was fetched more than 72 hours ago (fetch time, because Tiger's quote time is not stored) | Yes |
| Different cash balances | Overall and segment cash differ by more than 0.05 | Yes, the segments |
| Differs from the broker | Lokfi's total and the broker's net liquidation value differ by more than 0.5% (at least 1 unit) | Yes |

The broker comparison is skipped when the total is incomplete. Accrued interest and dividends are in the broker's figure but not in Lokfi's.

## Daily history

Totals over time come from observations recorded after each sync, see [portfolio-observations.md](portfolio-observations.md).

## Checking Tiger's response

`pnpm --filter @lokfi/web test-tiger --shape` prints field names and yes/no checks without any amounts, quantities, symbols or account numbers. The first run on a real Standard account confirmed the cash fields, and that `assets` repeats the securities cash from `prime_assets`.
