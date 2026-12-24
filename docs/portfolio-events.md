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
9. Tiger can send identical entries, which are stored once with `repeatIds`. If the amount of a fill needs the repeats, they are real. If at least three separate trades show this and none shows the opposite, all repeats count. If at least three trades are complete without them and none needs them, they are copies. Otherwise each is a question. An earlier answer of the user always wins: repeats of an entry counted once are not used for any match.

Entry types without a mapping in the sync are recognised by their name: interest, rebates, fees, levies, duties and withdrawals. The stored record keeps the type `UNKNOWN`, so other tabs do not change.

## Crypto.com

Fills carry their price and fee, so they are the authority. Journal entries of the same trade are evidence. USD is cash; every other currency is counted in units, and a fee paid in the traded token reduces the units. Soft staking and Supercharger rewards are income. A transfer from the app that the wallet history lists as well counts once.

## Questions

`groupQuestions` puts events with the same broker, type and question into one group. `reviewQuestions.ts` holds the wording. A fill whose cash does not add up is always answered on its own, because the amounts differ. For other questions one answer covers the whole group: it is stored as one override per event with a shared `batchId`, in one transaction, and undone the same way.

## Balance check

`bridgeBalances` compares opening balance plus events with the closing balance, for cash by source, segment and currency, and for units by source and security. Tolerances are 0.05 for cash and 0.000001 for units. Events with a time are compared with the moment the broker was read; ledger entries have only a date and are compared with the New York trading date. Units count at the time of the fill, and cash on the day the ledger booked it, separately for each entry. An entry of the trade day takes the time of the fill. A missing balance gives no result. A holding that is absent from a complete observation counts as zero.

## Seen on a real account

- Tiger's ledger does not name the account, so identical entries are judged by rule 9.
- Option trades without a cash entry have price 0, as rule 7 assumes.
- Only some fee entries name the symbol of their trade. The others stay separate events.

## Not verified on a real account

- The names Tiger uses for assignments, exercises, expiries and corporate actions. None were seen on the first real account. Unknown names become questions.
- Whether Tiger's cash balance changes on the ledger's booking day, as the balance check assumes, or already at the trade.
