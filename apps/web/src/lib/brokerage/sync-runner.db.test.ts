import 'fake-indexeddb/auto'
import type {
  BrokerageAccount,
  BrokerageFundDetail,
  BrokeragePosition,
  BrokerageProvider,
  BrokerageTransaction,
} from '@lokfi/brokerage-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeDirectory, letDatabaseStoreFolders } from '../../test/fakeDirectory'
import { dumpTables, loadSyntheticProfile } from '../../test/syntheticProfile'
import { buildBackupPayload, importBackupPayload } from '../db/backup'
import { db } from '../db/db'
import {
  exportToFolder,
  getFolderExport,
  turnOffFolderExport,
  turnOnFolderExport,
} from '../investments/folderExport/folderExport'
import { CdcProvider } from './cdc/cdc-provider'
import { recomputeCdcBasis } from './cdc/recompute-basis'
import { CredentialManager } from './credential-manager'
import { DexieCredentialStore } from './dexie-credential-store'
import { describeSyncFailures, syncAllSources, syncSource } from './sync-runner'
import { TigerProvider } from './tiger/tiger-provider'

// Skip the orchestrator's one-second retry pause; shorter waits stay real.
const realSetTimeout = globalThis.setTimeout
vi.stubGlobal('setTimeout', (run: () => void, ms = 0) => realSetTimeout(run, ms >= 1000 ? 0 : ms))

// Exchange rates are loaded for the observation after each sync
vi.stubGlobal('fetch', async () => {
  throw new TypeError('Failed to fetch')
})

const NOW = '2026-06-30T12:00:00.000Z'

const position = (symbol: string, source = 'tiger'): BrokeragePosition => ({
  id: `${symbol}_STK_${source}`,
  source,
  symbol,
  secType: 'STK',
  currency: 'USD',
  quantity: 1,
  avgCost: 10,
  marketValue: 11,
  updatedAt: NOW,
})

const trade = (id: string, executedAt: string, extra: Partial<BrokerageTransaction> = {}): BrokerageTransaction => ({
  id: `tiger_${id}`,
  source: 'tiger',
  orderId: id,
  symbol: 'AAA',
  action: 'BUY',
  quantity: 1,
  price: 10,
  currency: 'USD',
  secType: 'STK',
  executedAt,
  ...extra,
})

const cashEntry = (id: string, businessDate: string, amount: number): BrokerageFundDetail => ({
  id: `tiger_fund_${id}`,
  source: 'tiger',
  rawType: 'Dividend',
  classifiedType: 'DIVIDEND',
  symbol: 'AAA',
  amount,
  currency: 'USD',
  businessDate,
})

const account = (cashBalance: number): BrokerageAccount => ({
  id: 'tiger_USD_S',
  source: 'tiger',
  currency: 'USD',
  cashBalance,
  segType: 'SEC',
  updatedAt: NOW,
})

/** Answers after a real delay, as a network does; an idle IndexedDB transaction would commit meanwhile. */
const answer =
  <T>(value: T) =>
  async (): Promise<T> => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    return value
  }
const offline = async (): Promise<never> => {
  await new Promise((resolve) => setTimeout(resolve, 5))
  throw new TypeError('Failed to fetch')
}

function fakeBroker(overrides: Partial<BrokerageProvider> = {}): BrokerageProvider {
  return {
    source: 'tiger',
    displayName: 'Tiger Brokers',
    fetchPositions: answer([position('NEW')]),
    fetchTransactions: answer([trade('new', '2026-06-29T15:00:00.000Z')]),
    fetchFundDetails: answer([cashEntry('new', '2026-06-29', 5)]),
    fetchAccount: answer([account(999)]),
    fetchHistoricalBars: answer([]),
    validateConnection: answer(true),
    ...overrides,
  }
}

const allOffline = {
  fetchPositions: offline,
  fetchTransactions: offline,
  fetchFundDetails: offline,
  fetchAccount: offline,
}

const BROKER_DATA = [
  'brokeragePositions',
  'brokeragePositionExtensions',
  'brokerageTransactions',
  'brokerageFundDetails',
  'brokerageAccounts',
] as const

/** What the user entered or imported, and the recorded portfolio history */
const OWN_DATA = [
  'transactions',
  'rules',
  'categories',
  'customParsers',
  'budgets',
  'portfolioBuckets',
  'portfolioBucketAssignments',
  'portfolioSnapshots',
  'costBasisOverrides',
  'brokerageCredentials',
  'portfolioEventOverrides',
  'portfolioObservations',
  'portfolioObservationPositions',
  'portfolioObservationCash',
  'strategies',
  'strategyEntries',
  'strategyOutsideBalances',
] as const

async function pick(names: readonly string[]) {
  const all = await dumpTables(db)
  return Object.fromEntries(names.map((name) => [name, all[name]]))
}

const ids = async (table: 'brokerageTransactions' | 'brokerageFundDetails' | 'brokeragePositions') =>
  (await db.table(table).toArray()).map((row: { id: string }) => row.id)

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await db.delete()
  await db.open()
  await loadSyntheticProfile(db)
})

describe.each(['full', 'incremental'] as const)('%s sync', (mode) => {
  it('keeps everything stored when the network fails', async () => {
    const before = await pick(BROKER_DATA)
    const result = await syncSource({ db, provider: fakeBroker(allOffline), mode })

    expect(await pick(BROKER_DATA)).toEqual(before)
    expect(result.failures.map((f) => f.category)).toEqual(['positions', 'transactions', 'fund_details', 'account'])
    expect(describeSyncFailures(result)).toContain('Your saved data was kept.')
  })

  it('saves what arrived and keeps what did not when one category fails', async () => {
    const tradesBefore = await db.brokerageTransactions.toArray()
    const result = await syncSource({ db, provider: fakeBroker({ fetchTransactions: offline }), mode })

    expect(result.failures).toEqual([{ category: 'transactions', message: 'Failed to fetch' }])
    expect(await db.brokerageTransactions.toArray()).toEqual(tradesBefore)
    expect(await ids('brokeragePositions')).toEqual(['BTC_CRYPTO_cdc', 'NEW_STK_tiger'])
    expect(await ids('brokerageFundDetails')).toContain('tiger_fund_new')
  })

  it('changes nothing until every category has been fetched', async () => {
    const before = await pick(BROKER_DATA)
    let duringFetch: unknown
    await syncSource({
      db,
      provider: fakeBroker({
        fetchAccount: async () => {
          duringFetch = await pick(BROKER_DATA)
          return [account(999)]
        },
      }),
      mode,
    })
    expect(duringFetch).toEqual(before)
  })

  it('clears holdings when the broker reports none, and leaves the other broker alone', async () => {
    await syncSource({ db, provider: fakeBroker({ fetchPositions: answer([]) }), mode })
    expect(await ids('brokeragePositions')).toEqual(['BTC_CRYPTO_cdc'])
    expect(await db.brokeragePositionExtensions.count()).toBe(1)
  })

  it('replaces the cash balances of the synced broker only', async () => {
    const other = { ...account(7), id: 'cdc_USD', source: 'cdc' }
    await db.brokerageAccounts.add(other)
    await syncSource({ db, provider: fakeBroker(), mode })
    expect(await db.brokerageAccounts.toArray()).toEqual([other, account(999)])
  })

  it('keeps the stored cash balances when it receives none', async () => {
    const before = await db.brokerageAccounts.toArray()
    await syncSource({ db, provider: fakeBroker({ fetchAccount: answer([]) }), mode })
    expect(await db.brokerageAccounts.toArray()).toEqual(before)
  })

  it('stores the same records however often it runs', async () => {
    await syncSource({ db, provider: fakeBroker(), mode })
    const once = await pick(BROKER_DATA)
    await syncSource({ db, provider: fakeBroker(), mode })
    expect(await pick(BROKER_DATA)).toEqual(once)
  })

  it('never touches bank data, corrections, buckets, credentials or recorded history', async () => {
    const before = await pick(OWN_DATA)
    await syncSource({ db, provider: fakeBroker(), mode })
    const after = await pick(OWN_DATA)
    // The sync adds its own observation; the rows from before stay as they were.
    for (const name of OWN_DATA) {
      if (name.startsWith('portfolioObservation'))
        expect(after[name], name).toEqual(expect.arrayContaining(before[name]))
      else expect(after[name], name).toEqual(before[name])
    }
    expect(after.portfolioObservations).toHaveLength(before.portfolioObservations.length + 1)
  })

  it('discards its result when a backup was restored meanwhile', async () => {
    const backup = await buildBackupPayload(db)
    const before = await pick(BROKER_DATA)
    const provider = fakeBroker({
      fetchAccount: async () => {
        await importBackupPayload(db, structuredClone(backup))
        return [account(999)]
      },
    })
    await expect(syncSource({ db, provider, mode })).rejects.toThrow('backup was restored')
    expect(await pick(BROKER_DATA)).toEqual(before)
  })
})

describe('answers that are incomplete', () => {
  const tiger = (respond: (method: string, params: Record<string, unknown>) => unknown, account = '12345678') =>
    Object.assign(new TigerProvider({ config: { tigerId: 't', privateKey: 'k', account } }), {
      client: {
        execute: async ({ method, bizContent }: { method: string; bizContent: string }) =>
          respond(method, JSON.parse(bizContent)),
      },
    })

  it.each([
    ['is not a list', () => ({})],
    ['has a trade without an id', (order: object) => ({ items: [{ ...order, id: undefined }] })],
  ])('keeps the trades of a day when the second page of it %s', async (_case, secondPage) => {
    const now = Date.now()
    const today = new Date(now).toISOString()
    await db.brokerageTransactions.bulkAdd([trade('p1', today), trade('p2', today, { price: 11 })])
    const before = await pick(['brokerageTransactions', 'brokerageFundDetails'])
    const order = {
      id: 'p1',
      symbol: 'AAA',
      secType: 'STK',
      action: 'BUY',
      currency: 'USD',
      status: 'Filled',
      totalQuantity: 1,
      filledQuantity: 1,
      avgFillPrice: 10,
      latestTime: now,
    }
    const provider = tiger((method, params) => {
      if (method !== 'filled_orders') return { items: [] }
      return params.page_token ? secondPage(order) : { items: [order], nextPageToken: 'next' }
    })
    const result = await syncSource({ db, provider, mode: 'full' })

    expect(result.failures.map((f) => f.category)).toContain('transactions')
    expect(await pick(['brokerageTransactions', 'brokerageFundDetails'])).toEqual(before)
  })

  const failing = () => {
    throw new TypeError('Failed to fetch')
  }
  const securities = { category: 'S', currency: 'USD', currencyAssets: [{ currency: 'USD', cashBalance: 1600 }] }
  it.each([
    ['Standard', '12345678', 'the request fails', failing],
    ['Standard', '12345678', 'the answer is malformed', () => ({})],
    [
      'Standard',
      '12345678',
      'the securities segment is missing',
      () => ({ segments: [{ ...securities, category: 'C' }] }),
    ],
    [
      'Standard',
      '12345678',
      'one balance is missing',
      () => ({ segments: [securities, { category: 'C', currencyAssets: [{ currency: 'USD' }] }] }),
    ],
    ['Global', 'U1234567', 'the request fails', failing],
    ['Global', 'U1234567', 'the answer is malformed', () => ({})],
    [
      'Global',
      'U1234567',
      'no balance is given',
      () => ({ items: [{ currency: 'USD', segments: [{ category: 'S' }] }] }),
    ],
    [
      'Global',
      'U1234567',
      'only one of its currencies has a balance',
      () => ({
        items: [
          { currency: 'USD', cashValue: 100 },
          { currency: 'SGD', segments: [{ category: 'S' }] },
        ],
      }),
    ],
    ['Global', 'U1234567', 'a currency is malformed', () => ({ items: [{ currency: ' ', cashValue: 100 }] })],
    [
      'Global',
      'U1234567',
      'the overall and a segment balance are missing',
      () => ({ items: [{ currency: 'USD', segments: [{ category: 'S', cashValue: 1 }, { category: 'C' }] }] }),
    ],
  ])('keeps the cash of a %s Tiger account (%s) when %s', async (_type, id, _case, account) => {
    const before = await db.brokerageAccounts.toArray()
    const provider = tiger((method) => (method === 'positions' ? { items: [] } : account()), id)
    const result = await syncSource({ db, provider, mode: 'full' })
    expect(result.failures.map((f) => f.category)).toContain('account')
    expect(await db.brokerageAccounts.toArray()).toEqual(before)
  })

  it('replaces the old overall balance of a Standard Tiger account with its segments', async () => {
    const provider = tiger(
      (method) => (method === 'prime_assets' ? { segments: [securities] } : { items: [] }),
      '12345678'
    )
    await syncSource({ db, provider, mode: 'incremental' })
    expect((await db.brokerageAccounts.toArray()).map((a) => [a.id, a.cashBalance])).toEqual([['tiger_USD_S', 1600]])
  })

  it.each([
    [{}],
    [{ position_balances: [{}] }],
    [{ position_balances: [{ instrument_name: 'BTC', quantity: ' ', market_value: '1' }] }],
  ])('keeps Crypto.com holdings when the answer is %j', async (balance) => {
    const before = await pick(['brokerageAccounts'])
    const provider = Object.assign(new CdcProvider({ config: { apiKey: 'k', apiSecret: 's' } }), {
      client: { execute: async () => ({ data: [balance] }) },
      fetchTransactions: answer([]),
      fetchFundDetails: answer([]),
      getDailyClose: async () => null,
    })
    const result = await syncSource({ db, provider, mode: 'full' })

    expect(result.failures.map((f) => f.category)).toEqual(['positions', 'account'])
    const after = await pick(['brokerageAccounts'])
    expect(after).toEqual(before)
    expect(await db.brokeragePositions.get('BTC_CRYPTO_cdc')).toMatchObject({ quantity: 0.5 })
  })
})

describe('first sync', () => {
  it('fills an empty profile', async () => {
    await db.delete()
    await db.open()
    const fetchTransactions = vi.fn(answer([trade('new', '2026-06-29T15:00:00.000Z')]))
    const result = await syncSource({ db, provider: fakeBroker({ fetchTransactions }), mode: 'incremental' })

    expect(result.failures).toEqual([])
    expect(await ids('brokerageTransactions')).toEqual(['tiger_new'])
    const since = (fetchTransactions.mock.calls[0] as unknown as [Date])[0]
    expect(Date.now() - since.getTime()).toBeGreaterThan(3600 * 24 * 60 * 60 * 1000)
  })
})

describe('full sync of a broker that serves its whole history', () => {
  it('replaces the days the broker returned and keeps the days it did not', async () => {
    const provider = fakeBroker({
      // Same day as stored tiger_2 and tiger_3 are not returned; tiger_1's day comes back corrected.
      fetchTransactions: answer([trade('renumbered', '2026-01-05T15:00:00.000Z', { quantity: 100, price: 99 })]),
      fetchFundDetails: answer([cashEntry('corrected', '2026-06-15', 48)]),
    })
    await syncSource({ db, provider, mode: 'full' })

    expect(await ids('brokerageTransactions')).toEqual(['cdc_1', 'tiger_2', 'tiger_3', 'tiger_renumbered'])
    expect(await ids('brokerageFundDetails')).toEqual([
      'tiger_fund_1',
      'tiger_fund_2',
      'tiger_fund_5',
      'tiger_fund_6',
      'tiger_fund_corrected',
    ])
  })

  it('does not replace cash entries when the trades they are completed from are missing', async () => {
    const before = await db.brokerageFundDetails.toArray()
    const provider = fakeBroker({
      fetchTransactions: offline,
      fetchFundDetails: answer([cashEntry('x', '2026-06-15', 50)]),
    })
    await syncSource({ db, provider, mode: 'full' })
    expect(await db.brokerageFundDetails.toArray()).toEqual(before)
  })
})

/** Holdings with a quantity the stored trades do not explain, so a price lookup is needed */
const cdcAnswers = {
  fetchPositions: answer([
    {
      ...position('BTC', 'cdc'),
      id: 'BTC_CRYPTO_cdc',
      secType: 'CRYPTO',
      quantity: 0.5,
      avgCost: 0,
      marketValue: 30000,
    },
  ]),
  fetchTransactions: answer([]),
  fetchFundDetails: answer([]),
  fetchAccount: answer([]),
}

describe('full sync of a broker with limited history', () => {
  const recent = trade('recent', '2026-06-29T15:00:00.000Z', { id: 'cdc_recent', source: 'cdc', symbol: 'BTC_USD' })
  const cdc = (extra: Partial<BrokerageProvider> = {}) =>
    fakeBroker({
      source: 'cdc',
      displayName: 'Crypto.com Exchange',
      maxLookbackDays: 180,
      fetchPositions: answer([]),
      fetchTransactions: answer([recent]),
      fetchFundDetails: answer([]),
      ...extra,
    })

  it('keeps trades older than the exchange still serves', async () => {
    await syncSource({ db, provider: cdc(), mode: 'full' })
    expect(await ids('brokerageTransactions')).toEqual(['cdc_1', 'cdc_recent', 'tiger_1', 'tiger_2', 'tiger_3'])
  })

  it('refreshes a stored trade that comes back with new details', async () => {
    await syncSource({ db, provider: cdc(), mode: 'full' })
    await syncSource({
      db,
      provider: cdc({ fetchTransactions: answer([{ ...recent, commission: 2 }]) }),
      mode: 'full',
    })
    expect((await db.brokerageTransactions.get('cdc_recent'))?.commission).toBe(2)
  })

  it('recomputes the cost basis with the manual opening cost after saving', async () => {
    const provider = Object.assign(
      new CdcProvider({ config: { apiKey: 'k', apiSecret: 's' } }),
      cdc({
        fetchPositions: answer([
          {
            ...position('BTC', 'cdc'),
            id: 'BTC_CRYPTO_cdc',
            secType: 'CRYPTO',
            quantity: 0.5,
            avgCost: 0,
            marketValue: 30000,
          },
        ]),
        fetchTransactions: answer([]),
      }),
      { getDailyClose: async () => null }
    )
    await syncSource({ db, provider, mode: 'full' })

    // 0.1 bought at 50,000 plus a 5 fee, and 0.4 at the manual 37,500
    const btc = await db.brokeragePositions.get('BTC_CRYPTO_cdc')
    expect(btc?.avgCost).toBeCloseTo((5005 + 15000) / 0.5)
    const quality = await db.brokeragePositionExtensions.get(['BTC_CRYPTO_cdc', 'basisQuality'] as never)
    expect(quality?.value).toBe('"manual"')
  })
})

describe('restoring a backup while Crypto.com prices are looked up', () => {
  // The restored profile differs from the one being priced, so any late write shows.
  async function restoreDuringLookup() {
    const backup = structuredClone(await buildBackupPayload(db))
    const btc = (backup.brokeragePositions as BrokeragePosition[]).find((p) => p.source === 'cdc')
    if (btc) Object.assign(btc, { quantity: 7, avgCost: 123 })
    let restored: unknown
    const lookup = vi.fn(async () => {
      if (!restored) {
        await importBackupPayload(db, structuredClone(backup))
        restored = await pick(BROKER_DATA)
      }
      return 40000
    })
    return { lookup, restored: () => restored }
  }

  beforeEach(async () => {
    // Without a manual cost, the opening quantity needs a price
    await db.costBasisOverrides.clear()
  })

  it('discards the sync', async () => {
    const { lookup, restored } = await restoreDuringLookup()
    const provider = Object.assign(new CdcProvider({ config: { apiKey: 'k', apiSecret: 's' } }), {
      ...cdcAnswers,
      getDailyClose: lookup,
    })
    await expect(syncSource({ db, provider, mode: 'full' })).rejects.toThrow('backup was restored')
    expect(lookup).toHaveBeenCalled()
    expect(await pick(BROKER_DATA)).toEqual(restored())
  })

  it('discards a recalculation started by a manual cost', async () => {
    const { lookup, restored } = await restoreDuringLookup()
    await new CredentialManager(new DexieCredentialStore(db)).store('cdc', { apiKey: 'k', apiSecret: 's' })
    const spy = vi.spyOn(CdcProvider.prototype, 'getDailyClose').mockImplementation(lookup)
    await recomputeCdcBasis(db)
    spy.mockRestore()
    expect(lookup).toHaveBeenCalled()
    expect(await pick(BROKER_DATA)).toEqual(restored())
  })
})

describe('sync log and checkpoints', () => {
  it('does not record a deep scan that failed, so the next sync repeats it', async () => {
    // Give every category an earlier success so the sync is incremental.
    for (const category of ['positions', 'transactions', 'fund_details', 'account'] as const) {
      await db.brokerageSyncLog.add({
        source: 'tiger',
        category,
        status: 'success',
        lastSyncAt: new Date().toISOString(),
      })
    }
    await syncSource({ db, provider: fakeBroker({ fetchFundDetails: offline }), mode: 'incremental' })
    expect(await db.settings.get('brokerage_deepSyncAt')).toBeUndefined()

    const fetchFundDetails = vi.fn(answer([]))
    await syncSource({ db, provider: fakeBroker({ fetchFundDetails }), mode: 'incremental' })
    const since = (fetchFundDetails.mock.calls[0] as unknown as [Date])[0]
    expect(Math.round((Date.now() - since.getTime()) / 86_400_000)).toBe(180)
    expect(await db.settings.get('brokerage_deepSyncAt')).toBeDefined()
  })

  it('does not report success when saving fails', async () => {
    const before = await pick(BROKER_DATA)
    const broken = { ...position('BROKEN'), id: undefined as unknown as string }
    await expect(
      syncSource({ db, provider: fakeBroker({ fetchPositions: answer([broken]) }), mode: 'full' })
    ).rejects.toThrow()
    expect(await pick(BROKER_DATA)).toEqual(before)
    expect((await db.brokerageSyncLog.toArray()).filter((log) => log.status === 'success')).toHaveLength(1)
  })
})

describe('syncAllSources', () => {
  it('syncs the second broker when the first one fails', async () => {
    const credentials = new CredentialManager(new DexieCredentialStore(db))
    await credentials.store('tiger', { example: 'synthetic' })
    await credentials.store('cdc', { example: 'synthetic' })

    const result = await syncAllSources(db, undefined, (source) =>
      source === 'tiger'
        ? fakeBroker(allOffline)
        : fakeBroker({
            source: 'cdc',
            displayName: 'Crypto.com Exchange',
            fetchPositions: answer([position('ETH', 'cdc')]),
            fetchTransactions: answer([]),
            fetchFundDetails: answer([]),
            fetchAccount: answer([]),
          })
    )

    expect(result.synced).toEqual(['Crypto.com Exchange'])
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain('Tiger Brokers: could not update holdings (Failed to fetch)')
    expect(await ids('brokeragePositions')).toContain('ETH_STK_cdc')
    expect(await ids('brokeragePositions')).toContain('AAA_STK_tiger')
  })

  it('reports that nothing is set up without credentials', async () => {
    await db.brokerageCredentials.clear()
    expect(await syncAllSources(db)).toEqual({ anyCredentials: false, synced: [], errors: [] })
  })
})

describe('automatic export', () => {
  it('starts after a complete sync, and a failing folder does not make the sync look failed', async () => {
    await Promise.all(db.tables.map((table) => table.clear()))
    const restoreClone = letDatabaseStoreFolders()
    try {
      const folder = new FakeDirectory()
      await turnOnFolderExport(db, folder.asHandle(), 7)
      await syncSource({ db, provider: fakeBroker(), mode: 'full' })
      await vi.waitFor(() => expect(folder.written).toHaveLength(3))

      vi.spyOn(console, 'error').mockImplementation(() => {})
      const broken = new FakeDirectory()
      broken.exists = false
      await turnOnFolderExport(db, broken.asHandle(), 7)
      expect((await syncSource({ db, provider: fakeBroker(), mode: 'full' })).failures).toEqual([])
    } finally {
      await turnOffFolderExport(db)
      restoreClone()
    }
  })

  describe('with two brokers', () => {
    const cdcBroker = () =>
      fakeBroker({
        source: 'cdc',
        displayName: 'Crypto.com Exchange',
        fetchPositions: answer([position('ETH', 'cdc')]),
        fetchTransactions: answer([]),
        fetchFundDetails: answer([]),
        fetchAccount: answer([{ ...account(5), id: 'cdc_USD', source: 'cdc' }]),
      })
    const both = (source: string) => (source === 'tiger' ? fakeBroker() : cdcBroker())
    const storeTiger = () =>
      new CredentialManager(new DexieCredentialStore(db)).store('tiger', { example: 'synthetic' })
    const problem = async () => (await getFolderExport(db))?.problem?.kind
    let folder: FakeDirectory
    let restoreClone: () => void

    beforeEach(async () => {
      await Promise.all(db.tables.map((table) => table.clear()))
      restoreClone = letDatabaseStoreFolders()
      await storeTiger()
      await new CredentialManager(new DexieCredentialStore(db)).store('cdc', { example: 'synthetic' })
      folder = new FakeDirectory()
      await turnOnFolderExport(db, folder.asHandle(), 7)
      await syncAllSources(db, undefined, both)
      await vi.waitFor(() => expect(folder.written).toHaveLength(3))
      folder.written = []
    })
    afterEach(async () => {
      await turnOffFolderExport(db)
      restoreClone()
    })

    it.each([
      [
        'its credentials are in the old format',
        () => db.brokerageCredentials.update('tiger', { version: undefined }),
        both,
      ],
      ['its credentials are incomplete', async () => {}, (source: string) => (source === 'tiger' ? null : cdcBroker())],
      [
        'it fails before anything is fetched',
        async () => {},
        (source: string) =>
          source === 'tiger'
            ? Object.defineProperty(fakeBroker(), 'maxLookbackDays', {
                get: () => {
                  throw new Error('broken')
                },
              })
            : cdcBroker(),
      ],
      [
        'the network fails',
        async () => {},
        (source: string) => (source === 'tiger' ? fakeBroker(allOffline) : cdcBroker()),
      ],
    ] as Array<[string, () => Promise<unknown>, Parameters<typeof syncAllSources>[2]]>)(
      'saves nothing when one broker is left out because %s, until it works again',
      async (_case, prepare, create) => {
        await prepare()
        const result = await syncAllSources(db, undefined, create)
        expect(result.synced).toEqual(['Crypto.com Exchange'])
        expect(result.errors).toHaveLength(1)
        await vi.waitFor(async () => expect(await problem()).toBe('sync_incomplete'))
        // Neither by hand nor when the folder is set up again
        await exportToFolder(db, { again: true, withHistory: true })
        expect(await problem()).toBe('sync_incomplete')
        await turnOnFolderExport(db, folder.asHandle(), 7)
        await exportToFolder(db)
        expect(await problem()).toBe('sync_incomplete')
        expect(folder.written).toEqual([])

        await storeTiger()
        expect((await syncAllSources(db, undefined, both)).errors).toEqual([])
        await vi.waitFor(() => expect(folder.written).toHaveLength(3))
        await vi.waitFor(async () => expect(await problem()).toBeUndefined())
      }
    )
  })
})
