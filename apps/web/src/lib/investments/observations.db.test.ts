import 'fake-indexeddb/auto'
import type { BrokerageAccount, BrokeragePosition, BrokerageProvider } from '@lokfi/brokerage-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CredentialManager } from '../brokerage/credential-manager'
import { DexieCredentialStore } from '../brokerage/dexie-credential-store'
import { syncAllSources, syncSource } from '../brokerage/sync-runner'
import {
  buildBackupPayload,
  getBackupRestoreRevision,
  importBackupPayload,
  normalizeBackupForImport,
} from '../db/backup'
import { db } from '../db/db'
import type { DbPortfolioObservation } from '../db/portfolioHistory'
import { convertDailyTotals } from './legacyTotals'
import { captureObservation, describeObservationIssue } from './observations'
import { closeIn, dailyCloses } from './portfolioPerformance'

// Skip the orchestrator's waits between and after requests
const realSetTimeout = globalThis.setTimeout
vi.stubGlobal('setTimeout', (run: () => void, ms = 0) => realSetTimeout(run, ms >= 100 ? 0 : ms))

/** 5 p.m. in New York on Tuesday 22 December, an hour after the close */
const AFTER_CLOSE = '2026-12-22T22:00:00.000Z'
const offline = async (): Promise<never> => {
  throw new TypeError('Failed to fetch')
}

const stock = (marketValue?: number): BrokeragePosition => ({
  id: 'AAA_STK_tiger',
  source: 'tiger',
  symbol: 'AAA',
  secType: 'STK',
  currency: 'USD',
  quantity: 10,
  avgCost: 90,
  marketValue,
  updatedAt: new Date().toISOString(),
})
const cash = (cashBalance: number | undefined, extra: Partial<BrokerageAccount> = {}): BrokerageAccount => ({
  id: 'tiger_USD_S',
  source: 'tiger',
  currency: 'USD',
  segType: 'SEC',
  cashBalance,
  updatedAt: new Date().toISOString(),
  ...extra,
})

function broker(overrides: Partial<BrokerageProvider> = {}): BrokerageProvider {
  return {
    source: 'tiger',
    displayName: 'Tiger Brokers',
    fetchPositions: async () => [stock(1000)],
    fetchTransactions: async () => [],
    fetchFundDetails: async () => [],
    fetchAccount: async () => [cash(500, { netLiquidation: 1500 })],
    fetchHistoricalBars: async () => [],
    validateConnection: async () => true,
    ...overrides,
  }
}
const crypto = (overrides: Partial<BrokerageProvider> = {}) =>
  broker({
    source: 'cdc',
    displayName: 'Crypto.com Exchange',
    fetchPositions: async () => [
      {
        ...stock(300),
        id: 'ETH_CRYPTO_cdc',
        source: 'cdc',
        symbol: 'ETH',
        secType: 'CRYPTO',
        quantity: 0.1,
        avgCost: 0,
      },
    ],
    fetchAccount: async () => [cash(0, { id: 'cdc_USD', source: 'cdc', segType: undefined, netLiquidation: 300 })],
    ...overrides,
  })

const sync = (overrides: Partial<BrokerageProvider> = {}) =>
  syncSource({ db, provider: broker(overrides), mode: 'incremental' })
const at = (time: string) => vi.setSystemTime(new Date(time))
const observations = () => db.portfolioObservations.orderBy('capturedAt').toArray()
const kinds = (observation: DbPortfolioObservation) => observation.issues?.map(({ kind }) => kind)

let rates: { date: string; base: string; rates: Record<string, number> } | null

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(AFTER_CLOSE) })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  rates = { date: '2026-12-22', base: 'USD', rates: { SGD: 1.3, HKD: 7.8, EUR: 0.9 } }
  vi.stubGlobal('fetch', async () => {
    if (!rates) throw new TypeError('Failed to fetch')
    return { ok: true, json: async () => rates }
  })
  await db.delete()
  await db.open()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('capturing after a sync', () => {
  it('records holdings, cash, rates and where they came from', async () => {
    await db.portfolioBucketAssignments.add({
      securityKey: 'STK:AAA',
      bucketId: 'bucket_growth',
      createdAt: AFTER_CLOSE,
      updatedAt: AFTER_CLOSE,
    })
    await sync({ fetchAccount: async () => [cash(500, { netLiquidation: 1500, availableCash: 450, lockedCash: 0 })] })

    const [run] = await db.brokerageSyncRuns.toArray()
    expect(run).toMatchObject({ source: 'tiger', mode: 'incremental', status: 'complete', failedCategories: [] })
    const [observation] = await observations()
    expect(observation).toMatchObject({
      status: 'complete',
      provisional: false,
      valuationDate: '2026-12-22',
      capturedAt: run.finishedAt,
      syncRunIds: [run.id],
      sources: [{ source: 'tiger', syncRunId: run.id, status: 'complete', pricedAt: run.startedAt }],
      nav: { USD: 1500, SGD: 1950, HKD: 11700 },
      subtotals: [{ currency: 'USD', positions: 1000, cash: 500 }],
      issues: [],
    })
    expect(observation.fx).toEqual({
      base: 'USD',
      date: '2026-12-22',
      provider: 'frankfurter.dev',
      rates: { SGD: 1.3, HKD: 7.8 },
    })
    expect(await db.portfolioObservationPositions.toArray()).toEqual([
      {
        observationId: observation.id,
        positionId: 'AAA_STK_tiger',
        source: 'tiger',
        securityKey: 'STK:AAA',
        secType: 'STK',
        currency: 'USD',
        quantity: 10,
        price: 100,
        marketValue: 1000,
        navValue: 1000,
        avgCost: 90,
        bucketId: 'bucket_growth',
      },
    ])
    // What the broker did not supply is listed as unknown; a real zero is kept
    expect(await db.portfolioObservationCash.toArray()).toEqual([
      {
        observationId: observation.id,
        accountId: 'tiger_USD_S',
        source: 'tiger',
        currency: 'USD',
        segType: 'SEC',
        balance: 500,
        netLiquidation: 1500,
        availableCash: 450,
        lockedCash: 0,
        unknown: ['settledCash', 'withdrawableCash', 'cashInTransit', 'initialMargin', 'maintenanceMargin'],
      },
    ])
  })

  it('keeps every sync of a day and never changes an earlier one', async () => {
    at('2026-12-22T15:00:00.000Z')
    await sync()
    const before = await observations()
    at(AFTER_CLOSE)
    await sync({
      fetchPositions: async () => [stock(1100)],
      fetchAccount: async () => [cash(500, { netLiquidation: 1600 })],
    })

    const after = await observations()
    expect(after.map(({ provisional, nav }) => [provisional, nav.USD])).toEqual([
      [true, 1500],
      [false, 1600],
    ])
    expect(after[0]).toEqual(before[0])
    expect(dailyCloses(after).map(({ observation }) => observation.nav.USD)).toEqual([1600])
  })

  it('adds nothing when the same runs are captured again', async () => {
    await sync()
    const before = await observations()
    await captureObservation(db, ['tiger', 'cdc'], await getBackupRestoreRevision(db))
    expect(await observations()).toEqual(before)
    expect(await db.portfolioObservationPositions.count()).toBe(1)
  })

  it('records both of two overlapping syncs, even when the first waits for exchange rates', async () => {
    let release = () => {}
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchRates = vi.fn(async () => {
      if (fetchRates.mock.calls.length === 1) await waiting
      return { ok: true, json: async () => rates }
    })
    vi.stubGlobal('fetch', fetchRates)

    await new CredentialManager(new DexieCredentialStore(db)).store('tiger', { example: 'synthetic' })
    const first = sync()
    await vi.waitFor(() => expect(fetchRates).toHaveBeenCalled())
    at('2026-12-22T22:10:00.000Z')
    const second = syncAllSources(db, undefined, () =>
      broker({
        fetchPositions: async () => [stock(1100)],
        fetchAccount: async () => [cash(500, { netLiquidation: 1600 })],
      })
    )
    // Long enough for the second sync to finish if it did not wait
    await new Promise((resolve) => realSetTimeout(resolve, 300))
    release()
    await Promise.all([first, second])

    const recorded = await observations()
    expect(recorded.map(({ status, nav }) => [status, nav.USD])).toEqual([
      ['complete', 1500],
      ['complete', 1600],
    ])
    expect(dailyCloses(recorded)[0].observation.nav.USD).toBe(1500)
  })

  it('lets the next sync run after one that failed', async () => {
    const broken = { ...stock(1), id: undefined as unknown as string }
    const failed = sync({ fetchPositions: async () => [broken] })
    const next = sync()
    await expect(failed).rejects.toThrow()
    expect((await next).failures).toEqual([])
  })

  it('does not record a profile that was restored meanwhile', async () => {
    await sync()
    const revision = await getBackupRestoreRevision(db)
    await importBackupPayload(db, await buildBackupPayload(db))
    await db.portfolioObservations.clear()
    await captureObservation(db, ['tiger', 'cdc'], revision)
    expect(await db.portfolioObservations.count()).toBe(0)
  })

  it('does not fail the sync when it cannot be recorded', async () => {
    vi.spyOn(db.portfolioObservations, 'add').mockRejectedValue(new Error('disk full'))
    expect((await sync()).failures).toEqual([])
    expect(await db.brokeragePositions.count()).toBe(1)
    expect(await db.portfolioObservationPositions.count()).toBe(0)
  })
})

describe('what counts as complete', () => {
  it('keeps the complete observation when a later sync fails', async () => {
    await sync()
    const [complete] = await observations()

    // Nothing arrived: the attempt is logged, but there is nothing to observe
    at('2026-12-22T23:00:00.000Z')
    await sync({
      fetchPositions: offline,
      fetchTransactions: offline,
      fetchFundDetails: offline,
      fetchAccount: offline,
    })
    expect((await db.brokerageSyncRuns.toArray()).map(({ status }) => status).sort()).toEqual(['complete', 'failed'])
    expect(await observations()).toEqual([complete])

    // Part of it arrived
    at('2026-12-23T00:00:00.000Z')
    await sync({ fetchPositions: offline })
    const [, partial] = await observations()
    expect(partial).toMatchObject({ status: 'partial', issues: [{ kind: 'sync_failed', categories: ['positions'] }] })
    // The holdings are still those of the first run
    expect(partial.sources?.[0].pricedAt).toBe(complete.sources?.[0].pricedAt)
    expect(dailyCloses(await observations())[0].observation).toEqual(complete)
  })

  it('logs a run whose result could not be saved', async () => {
    const broken = { ...stock(1), id: undefined as unknown as string }
    await expect(sync({ fetchPositions: async () => [broken] })).rejects.toThrow()
    expect(await db.brokerageSyncRuns.toArray()).toMatchObject([{ status: 'failed' }])
    expect(await db.portfolioObservations.count()).toBe(0)
  })

  it.each([
    ['a price is missing', { fetchPositions: async () => [stock(undefined)] }, ['missing_mark']],
    [
      'the broker reports another total',
      { fetchAccount: async () => [cash(500, { netLiquidation: 2000 })] },
      ['broker_mismatch'],
    ],
    ['the broker reports no total', { fetchAccount: async () => [cash(500)] }, ['no_broker_total']],
    [
      'the broker reports a total for futures but not for securities',
      {
        fetchAccount: async () => [cash(500), cash(100, { id: 'tiger_USD_C', segType: 'FUT', netLiquidation: 100 })],
      },
      ['no_broker_total'],
    ],
    [
      'a cash balance is unknown',
      { fetchAccount: async () => [cash(undefined, { netLiquidation: 1000 })] },
      ['missing_cash'],
    ],
  ])('is partial when %s', async (_name, overrides, expected) => {
    await sync(overrides)
    const [observation] = await observations()
    expect(observation.status).toBe('partial')
    expect(kinds(observation)).toEqual(expected)
    for (const issue of observation.issues ?? []) expect(describeObservationIssue(issue)).toBeTruthy()
  })

  it('leaves out totals it has no rate for instead of recording less', async () => {
    rates = null
    await sync()
    const [observation] = await observations()
    expect(observation).toMatchObject({ status: 'partial', nav: { USD: 1500 } })
    expect(observation.nav).not.toHaveProperty('SGD')
    expect(observation).not.toHaveProperty('fx')
  })

  it('is partial when the only rates are old', async () => {
    rates = null
    await db.fxRates.add({ date: '2026-12-01', base: 'USD', rates: { SGD: 1.4 } })
    await sync()
    expect(await observations()).toMatchObject([
      { status: 'partial', issues: [{ kind: 'old_rates', date: '2026-12-01' }], fx: { date: '2026-12-01' } },
    ])
  })
})

describe('several brokers', () => {
  const providers =
    (overrides: Partial<BrokerageProvider> = {}) =>
    (source: string) =>
      source === 'tiger' ? broker() : crypto(overrides)

  beforeEach(async () => {
    const credentials = new CredentialManager(new DexieCredentialStore(db))
    await credentials.store('tiger', { example: 'synthetic' })
    await credentials.store('cdc', { example: 'synthetic' })
  })

  it('records all of them in one observation', async () => {
    await syncAllSources(db, undefined, providers())
    const all = await observations()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ status: 'complete', nav: { USD: 1800 } })
    expect(all[0].syncRunIds).toHaveLength(2)
    // Crypto.com reports no cost, which is unknown rather than zero
    const eth = await db.portfolioObservationPositions.where('securityKey').equals('CRYPTO:ETH').first()
    expect(eth).not.toHaveProperty('avgCost')
  })

  it('is partial when one of them fails', async () => {
    const down = {
      fetchPositions: offline,
      fetchTransactions: offline,
      fetchFundDetails: offline,
      fetchAccount: offline,
    }
    await syncAllSources(db, undefined, providers(down))
    expect(await observations()).toMatchObject([
      { status: 'partial', issues: [{ kind: 'sync_failed', source: 'cdc' }] },
    ])
  })

  it('is partial when one of them has not synced, or not since an earlier day', async () => {
    await sync()
    expect(kinds((await observations())[0])).toEqual(['not_synced'])

    await syncAllSources(db, undefined, providers())
    at('2026-12-23T22:00:00.000Z')
    await sync()
    const latest = (await observations()).at(-1)
    expect(latest).toMatchObject({ status: 'partial', valuationDate: '2026-12-23' })
    expect(latest?.issues).toMatchObject([{ kind: 'older_prices', source: 'cdc' }])
  })
})

describe('history does not change afterwards', () => {
  it('keeps recorded totals when rates and the preferred currency change', async () => {
    await sync()
    const before = await observations()
    rates = { date: '2026-12-23', base: 'USD', rates: { SGD: 2, HKD: 9 } }
    await db.settings.put({ key: 'investments:preferredCurrency', value: 'USD' })
    at('2026-12-23T22:00:00.000Z')
    await sync()

    const after = await observations()
    expect(after[0]).toEqual(before[0])
    expect(dailyCloses(after).map((close) => closeIn(close, 'SGD'))).toEqual([1950, 3000])
    expect(dailyCloses(after).map((close) => closeIn(close, 'USD'))).toEqual([1500, 1500])
  })

  it('survives a backup and restore', async () => {
    await sync()
    const tables = [
      'brokerageSyncRuns',
      'portfolioObservations',
      'portfolioObservationPositions',
      'portfolioObservationCash',
    ]
    const read = () => Promise.all(tables.map((name) => db.table(name).toArray()))
    const before = await read()
    const file = JSON.parse(JSON.stringify(await buildBackupPayload(db)))
    await db.delete()
    await db.open()
    await importBackupPayload(db, normalizeBackupForImport(file))
    expect(await read()).toEqual(before)
  })
})

describe('older daily totals', () => {
  const total = { date: '2026-12-20', totalValue: 50000, currency: 'SGD' }

  it('become legacy observations once, and the originals stay', async () => {
    await db.portfolioSnapshots.add(total)
    await convertDailyTotals(db)
    await convertDailyTotals(db)
    expect(await db.portfolioObservations.toArray()).toEqual([
      { id: 'legacy:2026-12-20', valuationDate: '2026-12-20', status: 'legacy', syncRunIds: [], nav: { SGD: 50000 } },
    ])
    expect(await db.portfolioSnapshots.toArray()).toEqual([total])
  })
})
