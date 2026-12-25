# Portfolio JSON export

The JSON export gives another program, usually an AI agent, everything the text export shows plus the portfolio total, normalized events, strategies and known data problems. The user downloads it by hand, or lets Lokfi save it to a folder after each sync ([portfolio-folder-export.md](portfolio-folder-export.md)). Lokfi uploads nothing.

- Schema: `apps/web/src/lib/investments/jsonExport/portfolio-export-v2.schema.json`
- Sample reader: `sampleReader.ts` in the same folder. It imports nothing from Lokfi, so it can be copied.
- Example with invented data: `apps/web/src/test/exportFixture.ts`, and `jsonExport.db.test.ts` for what comes out of it.

## Files

| Export format | File | Contents |
| --- | --- | --- |
| Text | `lokfi-portfolio-DATE.txt` | The text export, unchanged by the JSON export |
| JSON for an AI agent | `lokfi-portfolio-DATE.json` | `kind: "current"`: all sections, recent months in full, older months listed |
| JSON history, all months | `lokfi-portfolio-history-DATE.json` | `kind: "history"`: every month in full, no other sections |
| Text and JSON, same moment | Both of the first two | One database read, so both show the same data |

## Sections of the current file

| Section | Contents |
| --- | --- |
| `guide` | The most important reading rules, for a reader that sees only the file |
| `export` | Export time and `idSpace` |
| `coverage` | First and last month in `months` |
| `snapshot` | The recorded snapshot of these holdings and its trading day. `null` if holdings, prices, cash or cash limits, such as settled cash or margin, changed since the last one. |
| `totals` | Value, holdings and cash in USD, SGD and HKD, by the rules in `portfolio-valuation.md` |
| `reconciliation` | Check of the events against the broker's balances between two snapshots, see below |
| `unresolved` | Known problems. `leftOutOfTotal` marks those that make the total incomplete. |
| `positions` | Holdings. `option` has the terms of a contract and what an assignment needs. |
| `cash` | Balances. Only those with `countedInTotal` are part of the total. |
| `buckets`, `strategies` | Names, targets and closing dates |
| `allocations` | How holdings and cash are split over strategies, see `portfolio-strategies.md` |
| `distributions` | Payments of 13 months, as in the text export |
| `fx` | Rates of the total, and the rate to USD for each date of a listed record |
| `sync` | Last attempt and last success for each source and category |
| `months` | Events, daily closes, gaps and strategy entries by month |
| `textExport` | File name and periods of the matching text export |

## Rules for readers

- **`null` is unknown, never zero.** A holding without a price has `valueInTotal: null`, and `totals.complete` is `false`.
- **Add up events only.** One trade can reach Lokfi as a fill, a cash entry and a fee entry. `netAmount` of the event is the whole effect on cash. `records` lists the entries behind it, with the same values as the lines of the text export. `distributions` regroups the same dividends and taxes.
- **Do not add allocations to the total.** They split it. `protected`, `pending` and `encumbered` can overlap, so do not add them either.
- **`allocations.outside` is in no total.** The user typed those balances.
- **Answers from the Review tab change events, not records.** Such an event has `correctedByUser: true`. The text export shows only the broker's values, so a corrected event can differ from it.

## Cash that can be spent

Lokfi cannot confirm that cash can be spent, because it does not read open orders. The file keeps the facts apart:

- `cash` has the broker's own figures: `settled`, `available`, `withdrawable`, `inTransit`, `locked` and margin. `null` means that the broker did not give one, not that it is zero.
- `allocations.cash[].allocationHeadroom` is the balance without what strategies or the broker hold. It answers "how much can I still assign?" and nothing else. The app shows it as **Available**.
- `allocations.cash[].spendable` has `status: "unknown"`, an upper limit `atMost` and what is `notKnown`. The limit is the lowest known figure of headroom, settled, available and withdrawable cash. It does not count buying on margin or with unsettled money.

## Reconciliation

`reconciliation` compares two complete snapshots: opening balance plus events should give the closing balance.

- `status: "not_available"` means that nothing was compared, because there are not two complete snapshots. It is not a match.
- `opening` and `closing` name the snapshots, with the time each broker was read. If the latest snapshot is partial, the check ends at an earlier one, and `isCurrent` is `false`.
- Each row is the cash of a segment and currency, or the units of a holding. `knownChange` adds up the events in `eventIds`, and `residual` is what they do not explain.

| Row status | Meaning |
| --- | --- |
| `matches` | The events explain the change |
| `difference` | They do not. An event may be missing or wrong. |
| `expired` | The contract expired in this period |
| `unknown` | A balance or the amount of an event is not known. `residual` is `null`. |
| `not_covered` | Lokfi does not receive the entries of this segment |

Everything except `matches` and `expired` is also in `unresolved`, unless timing settles it.

`timing` of a `difference` row is not `null` if entries that the broker booked on another day explain it. `status: "timing"` is settled: a later balance agreed once they were posted. `possible_timing` is not. `events` names them with the dates in `bookedOn`. Each counts once, on its own date.

`differences` lists what the events did not explain in any complete snapshot, also before `opening`. `lastMatched`, `firstSeen` and `matchedAgain` name the snapshots. All that timing does not settle are in `unresolved` too, also if the balance matched again later. The period from the first to the last of these is provisional unless `status` is `timing`. The rules are in `portfolio-events.md`.

## Repeated entries

A record has `repeats` if the broker sent the same entry more than once: `sent`, `counted` and the `reason`. Events that count a repeat share the `records[].id`. With `reason: "open"` only one counts and the cash total may be too low, so leave out results that depend on it.

## Distributions and options

- A payment in `distributions` is grouped as in the text export: tax entries and refunds count under the date of their dividend. `entries` lists the real dates and links each one to its event. A refund returns tax that was withheld, so it is not new income. For cash by date, use the events.
- `option.multiplier` is the number of units used for `costBasis`, `mark` and `ifAssigned`. `multiplierSource: "assumed"` means that the broker gave none and 100 was used.
- `ifAssigned.grossCashRequired` is the cash that one assigned leg needs for a time. Lokfi does not recognise spreads (planned in #49), so each leg is described on its own.

## Text or JSON

A text file and a JSON file are a pair when `Exported at` in the text equals `export.exportedAt` in the JSON. A pair shows the same data twice. Use the JSON and ignore the text, and never add the two. Files with different times are different observations. `isMatchingPair` in the sample reader does this check.

## History over several exports

History is exchanged in whole calendar months. `contentHash` changes when anything in the month changes, so Lokfi does not have to remember what it exported before.

1. Start with a history file.
2. Read each current file after that. Replace your copy of every month that has `included: true`.
3. Compare the `contentHash` of every other listed month with your copy. A month that you do not have, or that differs, is a gap. Ask for a history file and leave the month out until then.

`months` has no holes between `coverage.from` and `coverage.to`: a month without events is listed too. Before using a file, a reader checks that, the event counts, that no event is repeated, and the hash of each included month. If anything is wrong, it uses nothing from the file.

The hash is the first 32 hexadecimal digits of the SHA-256 of the month without `contentHash`, `open`, `eventCount` and `included`, as JSON with sorted keys and no spaces.

A reader that keeps nothing between runs can read all its files again. `readAll` in the sample reader gives the same result in any order, and `readFolder` does this for a whole folder. A month with `open: true` has not ended. Trading days without a complete snapshot are listed under `gaps` and never filled in.

The current file includes every month that reaches into the 45 days of the text export.

## Codes instead of IDs

Every ID is replaced with a code, such as `evt_` and 24 hexadecimal digits: an HMAC-SHA-256 of the ID with a random key. The key is created by the first JSON export, stored in the `exportIdentity` table and included in backups. It is never exported.

- The same event keeps its code in every file, also after a correction or a restored backup.
- If the key is lost, for example by restoring a backup from before the key existed, all codes change. `export.idSpace` changes with them. A reader then discards what it stored and starts with a history file.
- A code belongs to the broker's record. If a broker renumbers its records, the codes in those months change. The hash of the month changes too, so replacing whole months still leaves no duplicates.

## Privacy

Fields are written one by one, never by copying a record. Left out are credentials, account numbers, record IDs, broker descriptions, notes, names of outside balances, error messages and everything about bank accounts. Included, because an analysis needs them, are symbols, security names, bucket and strategy names, and the broker's type of an entry, such as "Commission". `account` is the broker and segment, such as `tiger:SEC`.

Tiger's cash ledger has no symbol field, so Lokfi cuts the symbol from a description that can also be other text. The JSON names a symbol from there only if a holding or a fill has it, or a Buy or Sell entry with a ticker does (`symbols.ts`). Otherwise `symbol` is `null` and the amounts stay. This is the one value that the text export can show and the JSON does not: its DISTRIBUTIONS and ledger trades print the symbol unchecked.

The files contain real holdings and amounts. Whoever receives them can read these.

## Versions

`schemaVersion` is `major.minor`. A new field raises the minor number, and readers ignore fields they do not know. Anything that an old reader would misread raises the major number, and readers must refuse a major version they do not know. The text export is version 1 and has no version field.

New in 2.1: `records[].repeats`, `reconciliation.rows[].timing` and `reconciliation.differences`.

## Changing the format

1. Change the builder in `jsonExport/`, the schema and this page together. The tests fail when a file has a field that the schema does not describe.
2. Whatever is added to the text export must be added here too. Both use the `build…` functions in `exportPortfolioActivity.ts`, and a test compares every value.
3. Raise `JSON_EXPORT_VERSION`.

## Known limits

- Lokfi makes no returns or P&L history for this file yet, only daily closes. Closes with `legacy: true` were calculated by older rules and cannot be compared with the others.
- Changing old months needs a complete history file. There is no download of a single month. An option that is closed or expires can change the notes of its older trades, and with them those months.
- Amounts of futures trades are unknown, because Tiger's record leaves out the contract size.
