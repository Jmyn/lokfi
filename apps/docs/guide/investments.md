# Investments

Lokfi can track your brokerage portfolios alongside your finances, giving you a unified view of your net worth.

## Portfolio Tracking

The Investments page provides tabs for:

### Overview
A summary of your portfolio's total value, dividend income, and performance across all connected brokerages. The Overview features a **Portfolio by bucket** chart and a **Performance** chart.

**KPIs:**
- **Total Portfolio Value** — Sum of all positions at market value plus cash balances across all accounts
- **Dividends (TTM)** — Total dividend income over the trailing 12 months, converted to your preferred currency

**Performance card:**

The Performance card plots your portfolio value over time as an area chart. Use the time-range pills to switch between **1M, 3M, 6M, 1Y, YTD**, and **All**. Above the chart, the card shows:
- **Return %** — Percentage change from the first to the last complete snapshot in the selected range, including deposits and withdrawals, colored green (gain) or red (loss)
- **Absolute gain/loss** — The same change expressed in your preferred currency

Performance history is built from snapshots that Lokfi saves after each sync, whichever page you sync from. A snapshot keeps your holdings, cash, prices and exchange rates as they were, so past values do not change when rates move or you pick another currency.

- **Which day a sync counts for** — Snapshots follow New York trading days. A sync on Tuesday morning in Singapore counts for Monday. A sync while the US market is open counts for that day until you sync after the close.
- **Incomplete snapshots** — If a broker could not be reached, a price is missing or the total does not match your broker's, the card says why. That snapshot is kept but not charted, and it never replaces a complete one.
- **Missing days** — Lokfi only syncs while it is open. The card tells you how many trading days have no complete snapshot, and the line runs straight across them.
- **Older daily totals** — Totals from before this feature stay on the chart but are left out of the return, because they were calculated differently. The return appears once two trading days have a complete snapshot.

The card shows "Sync again to start building history" until there are two points in the selected range.

### Holdings
A detailed view of each position — ticker, quantity, current price, market value, and bucket assignment. The holdings view supports filtering by portfolio bucket, searching by ticker or name, and expanding positions to see lot-level detail.

#### Cost basis for crypto holdings

Stock brokers report each position's average cost directly. The Crypto.com Exchange API does not — it only reports current quantity and market value for spot holdings — and it serves at most ~6 months of trade history. So Lokfi reconstructs the average cost as a **weighted average** of:

- **Your synced trades** (real fill prices), which accumulate permanently as you sync — keep syncing and the record only grows.
- **An opening balance** — the quantity you held before your synced history begins. Lokfi prices it at the market price on your earliest known activity date (a fixed historical price, so your cost basis does **not** drift as the market moves) and shows an **Estimated** badge on the holding.

Expand a holding to see its cost basis. When a holding has an opening balance, an **Initial cost per unit** field lets you enter what you actually paid for that early portion; it blends with your real trades into the average, and the holding switches to a **Manual** badge. The number you type is the *opening* cost per unit, so the average shown will differ once your real trades mix in. Setting it is optional — the estimate is used until you do, and you only ever set one number per coin. Your overrides are saved locally and are included in backups.

> Lokfi computes a **weighted-average** cost basis, not specific-lot (FIFO/tax-lot) accounting. Treat the unrealized P&L on `Estimated` holdings as an approximation; set the initial cost to make it exact. Coins with no synced history and no initial cost set show as `incomplete` (zero cost) until you enter one.

### Transactions
Individual trade history — buys, sells, dividends, and corporate actions — synced from your brokerages and normalized into Lokfi's unified transaction format.

### Dividends
A dedicated view of dividend income across your portfolio. See payouts by period, by stock, or in aggregate.

> **Crypto.com Exchange staking rewards** are the crypto equivalent of dividends, but the exchange's staking endpoints are not reachable from a browser (no CORS support), so staking rewards are **not synced in the default browser-only build**. The capability is implemented and can be enabled behind a same-origin proxy — see the note under [Crypto.com Exchange](#crypto-com-exchange-via-exchange-v1-api).

### Signals (9 Sig Lite)

The Signals tab shows a **9 Sig Lite** indicator for TQQQ (3x leveraged Nasdaq) — a quick read on whether the market is keeping pace with Jason Kelly's 9% quarterly target.

**What it shows:**
- **91-Day Growth** — TQQQ's price change over the last 91 days (a rolling quarterly proxy)
- **9% Target** — The Kelly 9% quarterly benchmark, always displayed as a reference
- **Delta** — How far above or below the 9% pace the current growth sits
- **Days Analyzed** — How many days of price data were actually available (may be fewer than 91 for newly listed instruments)

**Signal badge:**
- **Above 9 Sig pace** (green) — Growth exceeds target by more than 0.5 percentage points
- **Below 9 Sig pace** (red) — Growth trails target by more than 0.5 percentage points
- **On 9 Sig pace** (neutral) — Growth is within 0.5 percentage points of the target

**Price chart:** A line chart of TQQQ's daily closing price with a horizontal reference line at the 9% target price.

**Data source:** The tab automatically picks the first configured brokerage that supports historical bar queries (Tiger first, then alphabetical — Crypto.com Exchange also qualifies, serving candlestick history for crypto instruments). Data is cached in-memory for 5 minutes. Use the **Refresh** button to bypass the cache.

> **Note:** This is the Lite variant — no plan setup, no calendar-quarter alignment, no rebalance triggers. It's a pure market-read indicator. The 91-day rolling window is a proxy for Kelly's exact quarterly cadence.

### Review

Brokers describe one trade in several records: the trade itself, the cash that left your account and the fees. Lokfi puts these together so each trade, payment and transfer counts once. The **Review** tab lists what it could not settle, and the number on the tab tells you how many questions are open.

- **Events to review** — Each one asks a question, shows what Lokfi found and says what each answer changes. Choose an answer, or use **Edit** to set the type, units or cash amount. Events with the same question are shown as one group, and one answer usually covers them all. Use **Show events** to look at them one by one.
- **Trades and cash that do not add up** — Compare what the trade should be worth with the cash entries below it. If **Cash not found** is shown, run a Full Sync first, because older versions of Lokfi did not store every entry. These are always answered one by one.
- **Answered** — Everything you confirmed or changed. **Undo** goes back to what the broker sent, and an answer for a whole group can be undone at once. Answers are kept when you sync, run a Full Sync or restore a backup, and your broker's records are never changed.
- **Balance check** — Takes your cash and units from an earlier snapshot, adds every event since, and compares the result with what the broker reports now. An unexplained difference usually means an entry is missing or was classified wrongly. It needs two complete snapshots.
- **Differences in all snapshots** — Keeps every difference in view, also after later syncs. **Timing, confirmed** means that the cash moved on another day than your broker dated the entry, and a later snapshot agreed again. You don't need to do anything. **Possibly timing** means that the amount fits but nothing confirms it yet. **Unexplained** means that an entry may be missing or wrong. It disappears by itself when the missing entry arrives.
- **Entries sent more than once** — Tiger can send the same entry twice, which can be two payments or a copy. Lokfi settles this when your trades or your cash balance show the answer. Otherwise it counts the entry once and asks. Open **Broker records** on an event to see how often it counts and why.

Answers in this tab do not change the other tabs yet. Holdings, Dividends, Transactions and the text export still show the broker's records. The JSON export uses your answers.

**Known limits**
- Tiger's cash entries are only available for the securities part of the account, so futures and fund cash cannot be checked.
- Amounts of futures trades stay unknown, because Tiger's record leaves out the contract size.
- Options are assumed to cover 100 shares per contract.
- An option that expires without a broker entry is shown as **Option expired** in the balance check.

### Strategies

A strategy is a purpose for part of your portfolio, such as an emergency reserve or money for taxes. You create strategies and assign to them by hand. Lokfi never guesses from a symbol or a bucket. Your buckets and your portfolio total do not change.

- **Holdings**: Use **Move** to assign units or a fixed amount, take them back, or pass them to another strategy. Several strategies can share one holding, and the rest stays **Unassigned**. You cannot assign more than you held on the chosen date.
- **Cash**: Cash in a strategy is **earmarked**. You can also mark it as protected, pending or collateral. **Available** is what is left after all of that and after anything your broker locks. If you mark cash that your broker locks too, tick the box for it, so it is subtracted once.
- **Trades and payments to assign**: When a holding in a strategy is traded or pays a dividend, choose which strategy it was for and where the money goes. The number on the tab counts these. Until you assign a sale, the holding shows that too many units are assigned.
- **Share split**: Multiplies the units of every strategy, for example 2 for 1.
- **Money outside Lokfi**: Balances you enter yourself. They are never part of the total or of available cash.
- **History**: Every change with the date it counts from. **Undo** corrects a mistake, also for past dates.

**Known limits**
- You can assign from the date of your first complete snapshot onwards, not earlier.
- Strategies are in the JSON export and in backups, but not in the text export.
- Open orders are not synced. Mark cash for them as pending yourself, and move it back if an order is cancelled.

### Export

**Export portfolio** at the top of the page downloads your investments as a file. Choose what you need next to the button:

- **Text**: Holdings, cash, targets, recent transactions, distributions and open options in readable form.
- **JSON for an AI agent**: Everything in the text file, plus your portfolio total, strategies, daily values and a list of known data problems. Trades and payments count once, with your answers from the Review tab.
- **JSON history, all months**: Every trade, payment and daily value since the start.
- **Text and JSON, same moment**: Both files with the same data. Use one of the two for an analysis, because adding them counts everything twice.

**With an AI agent**
1. Give it the history file once.
2. After that, give it the normal JSON file whenever you want an analysis. Exports may overlap, and nothing is counted twice.
3. If the agent says that a month is missing or has changed, export the history again.

The files contain your real holdings and amounts, and the names of your buckets and strategies. They leave out account numbers, passwords and keys, broker descriptions, your notes, the names of money outside Lokfi and all bank data. Nothing is uploaded: you decide who gets a file.

**Known limits**
- The normal JSON file has at least the last 45 days of trades and payments in detail, like the text file. Older months are only listed.
- If you restore a backup from before your first JSON export, the agent has to start again from a history file.

### Currency

Toggle between your preferred currency (SGD, USD, etc.) or view values in their original currency using the currency selector. All values are converted using current exchange rates.

> **Note:** Currency conversion uses live rates from the Frankfurter API. If you're offline, the last cached rates are used.

---

## Portfolio Buckets

Portfolio buckets let you organize your holdings into custom groups (e.g., Growth, Income, Cash) and track how your portfolio allocation aligns with your targets.

### Default Buckets

Lokfi creates three default buckets on first use:
- **Growth** — For equity and growth-oriented positions
- **Income** — For dividend and income-generating holdings
- **Cash** — For money market, cash equivalents, and fixed income

Positions that aren't assigned to any bucket appear under **Unassigned**.

### Managing Buckets

Open **Settings → Portfolio buckets** to manage your buckets:

- **Rename** — Click the bucket name to edit it
- **Reorder** — Use the arrow buttons to change bucket display order
- **Recolor** — Pick from a palette of swatches to color-code each bucket
- **Add / Delete** — Create new buckets or delete existing ones (deleting a bucket unassigns its holdings)

#### Target Allocation

Each bucket can have a **target percentage** of your total portfolio:

1. Enter a percentage (0–100) in the **% target** field next to each bucket
2. A **Target total** summary bar shows your combined allocation
   - **Under 100%** — Shows remaining unallocated percentage
   - **Over 100%** — Highlighted red with the overage amount

Targets are optional — buckets without a target simply track actual allocation without comparison.

### Bucket Overview Chart

On the Overview tab, the **Portfolio by bucket** widget shows:

- **Pie chart** — Each holding appears as an individual slice, colored by its assigned bucket. Hover to see the holding name and value.
- **Legend** — Buckets are listed by total value (descending), each with its color indicator.
- **Bucket rows** — Each row shows:
  - Bucket name and total value
  - Actual allocation percentage
  - Target percentage (if set), shown as `actual% / target%`
  - **Delta indicator** — The difference between actual and target, color-coded:
    - ≤2% deviation — Green (on track)
    - ≤8% deviation — Amber (needs attention)
    - >8% deviation — Red (significantly off-target)
- **Expandable holdings** — Click a bucket row to expand it and see each holding's name, value, and proportional bar within that bucket

### Assigning Holdings to Buckets

From the **Holdings** tab, click the bucket icon on any position row to assign or reassign it to a bucket. Assignments are saved immediately to your local database.

### Empty States

The holdings view shows contextual messages depending on the situation:
- **No search results** — "No results for &lt;query&gt;"
- **Bucket filter with no holdings** — "No holdings in this bucket yet" with a button to show all holdings
- **No recognizable holdings** — Fallback message when security types are unknown

---

## Supported Brokerages

### Tiger Brokers (via OpenAPI)

Lokfi integrates with Tiger Brokers' OpenAPI for automated portfolio sync. To set it up:

1. Go to **Settings → Brokerage** in the app
2. Enter your Tiger Brokers API credentials (app ID, private key, etc.)
3. Click **Connect** — Lokfi will securely store your credentials in IndexedDB

Once connected, Lokfi syncs:
- Current holdings and positions
- Transaction history (trades, dividends, corporate actions)
- Real-time quotes (where the API supports it)

> Credentials are stored in IndexedDB and never leave your device. The sync runs entirely in your browser — Lokfi talks directly to the Tiger API.

### Crypto.com Exchange (via Exchange v1 API)

Lokfi connects to the **Crypto.com Exchange** (the trading platform at crypto.com/exchange — not the Crypto.com App). To set it up:

1. On the exchange, open **User Center → Settings → API Keys** and create a new key
2. Leave it at the default **Can Read** permission — Lokfi is read-only and never needs trading or withdrawal access
3. (Optional) If you enable the key's IP whitelist, include the IP of the device running Lokfi
4. In the app, go to **Settings → Brokerage → Crypto.com Exchange**, paste the **API key** and **secret key**, then click **Test Connection** and **Full Sync**

Once connected, Lokfi syncs:
- Spot holdings and staked assets (balances and market value)
- Trade history (buys and sells, with fees)
- The account ledger — deposits, withdrawals, conversions, and fees
- Candlestick history for the Signals tab

**Things to know about the Exchange API:**
- **~6-month history.** The exchange only serves about six months of trade and ledger history. Your first sync covers the last 180 days; to build a longer record, keep syncing regularly (Lokfi accumulates history locally over time). **Full Sync** refreshes the last 180 days and keeps the older history already saved in Lokfi.
- **First sync can take a few minutes.** Trade history is rate-limited to roughly one request per second, so backfilling an active account is deliberately paced. The progress bar shows which window is being fetched.
- **Cost basis is computed, not reported** — see the note under [Holdings](#holdings).
- **Staking rewards and deposit/withdrawal enrichment require a proxy.** The exchange serves CORS headers for its trading, account, and ledger endpoints, but **not** for its Wallet API (deposit/withdrawal history) or Staking API (reward history). From a browser these are unreachable, so Lokfi skips them by default: staking rewards are not synced, and deposits/withdrawals come through the account ledger without their txid/fee details. The code supports enabling these endpoints when requests are routed through a same-origin proxy (`enableProxiedEndpoints`), which a self-hosted deployment can add.
- **Exchange only.** Holdings in the Crypto.com App (card, App Earn, App-side balances) are not visible to this API. Transfers between the App and the Exchange show up as deposits and withdrawals (via the ledger).

> Credentials are stored in IndexedDB and never leave your device. The sync runs entirely in your browser — Lokfi signs each request locally and talks directly to the Crypto.com Exchange API.

### Security

- API credentials are stored in your browser's IndexedDB (encrypted at rest)
- No credential data is sent to any server — Lokfi connects directly to the broker/exchange API
- Use **read-only** API keys wherever the provider supports them (the Crypto.com Exchange default)
- You can revoke API access at any time from your Tiger Brokers or Crypto.com Exchange account

## Syncing

Sync happens on-demand. Click the **Sync** button to pull the latest data from your connected brokerages. Sync progress is shown in a progress bar.

### Sync Status

- **Idle** — Waiting for you to trigger a sync
- **Syncing** — Fetching data from the brokerage API
- **Complete** — Latest data is stored locally
- **Error** — Something went wrong (check your credentials or network)

## Coming Soon

Additional brokerage support is planned for future releases. If you have a specific broker you'd like supported, open a feature request on [GitHub](https://github.com/jmyn/lokfi).
