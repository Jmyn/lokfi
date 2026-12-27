# Portfolio events

An event is one thing that happened: a trade, dividend, fee, transfer, conversion or option assignment. Brokers spread one event over several records, so adding the records up counts money twice. `normalizeEvents` in `apps/web/src/lib/investments/events` combines them.

Read events with `loadPortfolioEvents`, which applies the user's corrections. Do not read `portfolioEvents` directly.

## Storage

- `brokerageTransactions` and `brokerageFundDetails` hold what the broker sent. Events never change them.
- `portfolioEvents` and `portfolioEventLinks` are derived. They are rebuilt after every sync, when `EVENT_RULES_VERSION` changes and after a restore. The save transaction of a sync marks them outdated, so an interrupted rebuild is repeated on the next visit.
- `portfolioEventOverrides` holds the user's answers. Only the user changes these. An answer remembers the ID and content of its records, so it still applies if the broker renumbers them.

An event ID comes from its main record: `trade:<record ID>` for a fill, `cash:<record ID>` for anything else. It contains broker record IDs, so the JSON export replaces it with a code (`portfolio-json-export.md`).

## Fields

- `quantity` is signed: positive adds units. `netAmount` is the signed effect on cash after fees and taxes. Missing means unknown, never zero.
- `cashMoves` lists the parts of `netAmount` with their dates, when any of it was booked on another day than the trade.
- `amountSource: 'estimate'` means the amount was calculated from a fill because no cash entry exists yet.
- `accountId` is the source and segment, such as `tiger:SEC`. It is not the broker's account number.
- `groupId` joins events that belong together but stay separate: both legs of a conversion, or an assignment and its shares.

## Tiger

The cash ledger is the authority on cash, and the filled orders on units.

1. A fill matches a ledger trade with the same symbol, side and currency, at most one day apart, whose amount agrees with quantity x price x multiplier, with or without the commission. Amount and date alone never match.
2. Several entries can add up to one fill, and one entry to several fills. An option combination is matched with the entries of its legs, bought and sold, which add up to its net price. Its units are left out of the balance check, because the record does not name the legs.
3. The commission in a fill is never added to a ledger amount. If the ledger amount already contains it, it is reported as `fees`. Fee entries of the same symbol and day join the trade when only one trade fits; otherwise they stay separate events.
4. An entry with the right amount that is two to five days apart matches too, if no other fill or entry could take its place. Otherwise, a fill and an entry that are up to five days apart are a question for the user. Until it is answered, only the ledger entry counts as cash. If several entries within a day can belong to this fill only, and together do not exceed its amount, they are part of the same question. Once the user joins them, repeats of these entries that nothing else needs and that fill the exact gap belong to the trade too. The question stores this as `repeats`, so the card can say how the answer changes the totals. Trades joined by the user are no evidence for rule 9.
5. A fill without an entry gets an estimated amount. It becomes a question once the ledger covers three more days.
6. An assignment or exercise is paired with a share trade at the strike price within three days, if exactly one contract and trade fit.
7. An option trade at price 0 without a fee moves no cash. If one share trade in the same currency within three days fits its strike and size exactly, it is an assignment or exercise. If several fit, or the trade also fits another option, it is a question. If none fits, it expired, provided the contract was at its expiry.
8. Conversion legs of one day are paired if the rates agree within 2%. With more than two currencies they are paired if only one combination has plausible rates. The rough rates for that check are fixed in the code and never shown.
9. Tiger can send identical entries, which are stored once with `repeatIds`. If the amount of a fill needs the repeats, they are real. If at least three separate trades show this and none shows the opposite, all repeats of trades, fees, rebates and currency exchanges count. If at least three trades are complete without them and none needs them, those are copies. Trades prove nothing about other entries, such as deposits, dividends and taxes, so these need rule 10. An earlier answer of the user always wins: repeats of an entry counted once are not used for any match, and a repeat that the user corrected as an event of its own stays one.
10. Repeats that are still open are compared with the cash in every complete snapshot (`LedgerBalance`). If the whole ledger up to that day adds up to the balance to the cent with all of them, they are real. If it does without them, they are copies. An entry is settled only if it counts the same in every combination of repeats that reaches the balance. For example, if a repeated dividend and its repeated tax cancel out, both stay open. Snapshots that disagree and more than 4,096 combinations show nothing. This only works if the ledger goes back to the first deposit. Everything else is a question and counts once.

Entry types without a mapping in the sync are recognised by their name: interest, rebates, fees, levies, duties and withdrawals. The stored record keeps the type `UNKNOWN`, so other tabs do not change.

## Crypto.com

Fills carry their price and fee, so they are the authority. Journal entries of the same trade are evidence. USD is cash; every other currency is counted in units, and a fee paid in the traded token reduces the units. Soft staking and Supercharger rewards are income. A transfer from the app that the wallet history lists as well counts once.

## Repeated entries

`repeats` on a link says how often the broker sent the entry, how many count and why: `amount`, `trades`, `balance`, `user` or `open`. All events of the entry link to the same record, so they can be recognised as belonging together.

## Questions

`groupQuestions` puts events with the same broker, type and question into one group. `reviewQuestions.ts` holds the wording. A fill whose cash does not add up is always answered on its own, because the amounts differ. For other questions one answer covers the whole group: it is stored as one override per event with a shared `batchId`, in one transaction, and undone the same way.

## Balance check

`bridgeBalances` compares opening balance plus events with the closing balance, for cash by source, segment and currency, and for units by source and security. Tolerances are 0.05 for cash and 0.000001 for units. Events with a time are compared with the moment the broker was read; ledger entries have only a date and are compared with the New York trading date. Units count at the time of the fill, and cash on the day the ledger booked it, separately for each entry. An entry of the trade day takes the time of the fill. A missing balance gives no result. A holding that is absent from a complete observation counts as zero.

### All snapshots

`findDifferences` in `balanceDifferences.ts` follows each balance through all complete snapshots, so that a later sync does not hide an older difference. It is worked out from the current events each time. When a missing entry arrives, its difference disappears.

The value it follows is the balance minus all events so far. It stays the same while the events explain every change. If it is ever zero, the history is whole, and the first snapshot can be judged too.

| Status | Meaning |
| --- | --- |
| `timing` | Entries dated at most 5 days from the snapshot add up to the difference, and the balance agreed again once they were posted |
| `possible_timing` | Entries have the amount, but no snapshot after them exists yet, different amounts would fit as well, or it was already there in the first snapshot of a history that is not whole |
| `unexplained` | Everything else. Also an entry with the right amount if the balance stayed off after it was posted. |

An amount alone is never enough. Whole days are tried first, then single entries or a day without one entry, then any combination of up to 12 entries. If more are near, only whole payments (a dividend with its tax) of the last day in the snapshot and of the next booked day are combined, also up to 12: a snapshot taken while Tiger books these days can lack some of the first and already have some of the second. If a security has several dividends or taxes on one day, nothing shows which belong together, so each of these entries is tried alone. `isExact: false` means that several choices fit, and all their entries are listed. No event is moved or changed: a timing difference only explains why two snapshots differ, and the entry counts once.

Three dates stay separate: the trading date of the snapshot, the time each broker was read, and the business date of the entry, which has no time.

## Seen on a real account

- Tiger's ledger does not name the account, so identical entries are judged by rule 9.
- Option trades without a cash entry have price 0, as rule 7 assumes.
- The whole Tiger ledger adds up to the cash balance to the cent, with all repeated entries counted.
- Entries dated the next day can already be in the balance hours before that day begins in New York.
- Only some fee entries name the symbol of their trade. The others stay separate events.

## Not verified on a real account

- The names Tiger uses for assignments, exercises, expiries and corporate actions. None were seen on the first real account. Unknown names become questions.
- Whether Tiger's cash balance changes on the ledger's booking day, as the balance check assumes, or already at the trade. If it is at the trade, the difference shows up as timing.
- What Tiger's `transactionTime` of a ledger entry means. Lokfi does not store it.
