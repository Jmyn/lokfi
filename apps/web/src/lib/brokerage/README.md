# Brokerage Integration Guide

## Overview

Each brokerage integration lives in its own subdirectory under `src/lib/brokerage/` and consists of:

- **Provider** — implements `BrokerageProvider` from `@lokfi/brokerage-core`; the only interface the sync pipeline talks to
- **Adapters** — map raw API shapes to normalized `Brokerage*` types
- **HTTP client** (optional) — handles auth, signing, and transport for the brokerage's specific API
- **Types** (optional) — raw API response types

Shared infrastructure lives at the `brokerage/` root:

| File | Role |
|------|------|
| `sync-runner.ts` | Fetches a source, then saves it in one transaction; the entry point for every sync |
| `sync-orchestrator.ts` | Fetches the categories of a source with retry + throttle |
| `credential-manager.ts` | AES-256-GCM encryption + PBKDF2 key derivation (app-level secret) |
| `dexie-credential-store.ts` | Dexie-backed `CredentialStore` for encrypted blobs |
| `dexie-sync-adapter.ts` | Dexie-backed `SyncDatabase` for positions/transactions/etc. |

## The Contract: `BrokerageProvider`

Every integration implements this interface from `@lokfi/brokerage-core`:

```ts
interface BrokerageProvider {
  readonly source: string        // e.g. 'tiger', 'cdc'
  readonly displayName: string   // e.g. 'Tiger Brokers'

  fetchPositions(): Promise<BrokeragePosition[]>
  fetchTransactions(since: Date): Promise<BrokerageTransaction[]>
  fetchCorpActions(since: Date): Promise<BrokerageCorpAction[]>
  fetchAccount(): Promise<BrokerageAccount[]>
  validateConnection(): Promise<boolean>
}
```

The `source` string is the discriminator stored in every record — it must be unique per brokerage.

## Normalized Types

All raw API data maps to these types from `@lokfi/brokerage-core`:

- **`BrokeragePosition`** — holdings with `id: "${symbol}_${source}"`, `quantity`, `avgCost`, `marketValue`
- **`BrokerageTransaction`** — order fills with `id: "${source}_${orderId}"`, `action: 'BUY'|'SELL'`, `price`, `quantity`
- **`BrokerageCorpAction`** — dividends/splits/rights with `type: 'DIVIDEND'|'SPLIT'|'RIGHTS'|'OTHER'`
- **`BrokerageAccount`** — per-currency asset snapshots with `cashBalance`, `netLiquidation`

Provider-specific fields go into `BrokeragePositionExtension` (EAV pattern — `positionId + key + value`).

## Adding a New Brokerage

### 1. Scaffold the directory

```
src/lib/brokerage/<name>/
  <name>-provider.ts       ← BrokerageProvider implementation
  <name>-adapter.ts        ← raw → normalized type mappers
  <name>-types.ts          ← raw API response types (if needed)
  <name>-http-client.ts    ← auth + HTTP transport (if needed)
  <name>-provider.test.ts  ← tests
```

### 2. Implement the provider

```ts
// <name>-provider.ts
import type { BrokerageProvider, BrokerageAccount, BrokerageCorpAction, BrokeragePosition, BrokerageTransaction } from '@lokfi/brokerage-core'

export const SOURCE = 'my_brokerage'

export class MyProvider implements BrokerageProvider {
  readonly source = SOURCE
  readonly displayName = 'My Brokerage'

  async fetchPositions(): Promise<BrokeragePosition[]> {
    // 1. Call API
    // 2. Map raw responses via adapter functions
    // 3. Return normalized BrokeragePosition[]
  }

  async fetchTransactions(since: Date): Promise<BrokerageTransaction[]> {
    // ...
  }

  async fetchCorpActions(since: Date): Promise<BrokerageCorpAction[]> {
    // Return [] if the brokerage does not expose corp actions
    return []
  }

  async fetchAccount(): Promise<BrokerageAccount[]> {
    // ...
  }

  async validateConnection(): Promise<boolean> {
    try {
      // Lightweight auth check (e.g. fetch a single asset)
      return true
    } catch {
      return false
    }
  }
}
```

### 3. Create adapters

Keep the mapping logic in a separate adapter file. This keeps the provider clean and makes the mapping testable in isolation:

```ts
// <name>-adapter.ts
import type { BrokeragePosition } from '@lokfi/brokerage-core'
import type { RawPosition } from './<name>-types'
import { SOURCE } from './<name>-provider'

export function adaptPosition(raw: RawPosition): BrokeragePosition {
  return {
    id: `${raw.symbol}_${SOURCE}`,
    source: SOURCE,
    symbol: raw.symbol,
    quantity: raw.quantity,
    avgCost: raw.averageCost,
    currency: raw.currency ?? 'USD',
    updatedAt: new Date().toISOString(),
  }
}
```

### 4. Export from the barrel

Add your provider to `index.ts` so consumers can import from `@lokfi/web`:

```ts
// index.ts
export { MyProvider } from './<name>/<name>-provider'
export type { MyProviderOptions } from './<name>/<name>-provider'
```

No other registration is needed — consumers construct your provider directly and pass it to `syncSource`.

### 5. Wire credentials

If your brokerage needs API keys:

1. The user enters credentials via the UI
2. The UI calls `CredentialManager.store(source, credentials)` which encrypts with AES-256-GCM + PBKDF2 using an app-level secret
3. On sync, the UI calls `CredentialManager.retrieve(source)` to get plaintext credentials automatically
4. Your provider constructor receives whatever config it needs

Credentials are encrypted at rest in IndexedDB. No passphrase is needed because the encryption key is derived from an application-level secret + random salt stored alongside the ciphertext.

Example credential flow in the consumer:

```ts
const creds = await credentialManager.retrieve('my_brokerage')
const provider = new MyProvider({ apiKey: creds.apiKey, apiSecret: creds.apiSecret })
const result = await syncSource({ db, provider, mode: 'incremental' })
```

## How Sync Works

All syncs go through `sync-runner.ts`. Pages never write broker data themselves.

```
syncAllSources(db)                 ← every connected source, one after the other
  └─ syncSource({ db, provider, mode })
       ├─ 1. fetch    SyncOrchestrator throttles, retries and isolates categories;
       │              results stay in memory
       ├─ 2. save     one database transaction for data, sync log and checkpoints
       └─ 3. follow-up steps on the saved records (e.g. Crypto.com cost basis)
  └─ captureObservation()         ← once at the end, for all sources together
```

Rules to keep:

- **Never wait for the network inside a Dexie transaction.** IndexedDB commits an idle transaction, so a later failure cannot undo a delete that came before it.
- **A category that fails keeps its stored data.** Providers must throw on a response or a single row they do not understand, because a skipped row looks deleted. An empty holdings list means "everything was sold" and clears the stored holdings.
- **A sync replaces all of a broker's cash balances.** `fetchAccount` must throw when the answer may be incomplete. An empty list changes nothing.
- **A follow-up step that waits for the network checks the restore revision in its write transaction.** A backup may have been restored meanwhile.
- **A full sync never removes history the broker did not return.** For a provider with `maxLookbackDays`, nothing stored is removed. For others, a day is replaced only if the broker returned records for that day.
- **Genuine repeats are kept.** Two rows with different IDs and the same content are two records, unless the broker renumbered a stored one. `reconcileRows` compares how many the answer holds with how many are stored, so an answer must be complete for the days it covers. If a broker cannot tell copies from repeats, keep one row and list the others in `repeatIds`.
- **A new broker needs matching rules for events.** `normalizeEvents` treats an unknown source like Tiger: a cash ledger that is the authority on cash. See `docs/portfolio-events.md`.
- **Syncs take turns**, for all brokers and across tabs, until the observation is stored. `syncSource` and `syncAllSources` hold the lock, so never call one inside the other.
- **Every run is logged** in `brokerageSyncRuns`, in the same transaction as its data.
- **New work after a sync** (such as normalizing events) belongs in step 3, before the observation is captured. See `docs/portfolio-observations.md`.

## Existing Implementations

- **`tiger/`** — Full implementation. Tiger OpenAPI with RSA-signed requests via Web Crypto. Shows the complete pattern: typed HTTP client, adapter functions, provider class, credential store.
- **`cdc/`** — Stub placeholder (`CdcStubProvider`) returning empty arrays. Ready to be filled in with a real Crypto.com Exchange API integration.
