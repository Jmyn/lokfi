/**
 * A complete, invented Lokfi profile for database-level regression tests.
 *
 * Every table that a backup carries has at least one row. All names, amounts
 * and identifiers are made up. Cash is one overall balance per currency and
 * every holding has a market value, so the expected results do not depend on
 * how overlapping cash segments or missing prices are treated.
 */
import type { LokfiDatabase } from '../lib/db/db'

const FETCHED_AT = '2026-06-30T10:00:00.000Z'
const CREATED_AT = '2026-01-01T00:00:00.000Z'

export const syntheticProfile = {
  transactions: [
    {
      id: 'bank-1',
      hash: 'bank-1',
      source: 'generic',
      accountNo: 'SYNTHETIC-1',
      date: '2026-06-01',
      description: 'EXAMPLE CAFE',
      transactionValue: -12.5,
      category: 'cat_food',
      importedAt: CREATED_AT,
    },
    {
      id: 'bank-2',
      hash: 'bank-2',
      source: 'generic',
      accountNo: 'SYNTHETIC-1',
      date: '2026-06-02',
      description: 'EXAMPLE CAFE GIFT CARD',
      transactionValue: -50,
      balance: 937.5,
      category: 'cat_food',
      manualCategory: 'cat_shopping',
      importedAt: CREATED_AT,
    },
    {
      id: 'bank-3',
      hash: 'bank-3',
      source: 'generic',
      accountNo: 'SYNTHETIC-1',
      date: '2026-06-03',
      description: 'UNMATCHED SHOP',
      transactionValue: -7,
      importedAt: CREATED_AT,
    },
  ],
  rules: [
    {
      id: 'rule-1',
      name: 'Cafe',
      priority: 1,
      conditions: [{ field: 'description', operation: 'contains', value: 'CAFE' }],
      category: 'cat_food',
      createdAt: CREATED_AT,
    },
  ],
  categories: [
    { id: 'cat_custom', name: 'My own category', color: '#123456', isIncome: false },
    { id: 'cat_food', name: 'Food & Dining', color: '#f97316', icon: 'Utensils', isIncome: false },
    { id: 'cat_shopping', name: 'Shopping', color: '#ec4899', icon: 'ShoppingBag', isIncome: false },
  ],
  customParsers: [
    {
      id: 'parser-1',
      name: 'Example bank',
      headerFingerprint: 'when|what|how much',
      columnMap: { date: 0, description: 1, amount: 2 },
      createdAt: CREATED_AT,
    },
  ],
  budgets: [{ id: 'budget-1', categoryId: 'cat_food', monthlyLimit: 400, updatedAt: CREATED_AT }],
  brokeragePositions: [
    {
      id: 'AAA_STK_tiger',
      source: 'tiger',
      symbol: 'AAA',
      name: 'Example Growth',
      secType: 'STK',
      currency: 'USD',
      quantity: 60,
      avgCost: 100,
      marketValue: 7200,
      unrealizedPnl: 1200,
      unrealizedPnlPercent: 0.2,
      updatedAt: FETCHED_AT,
    },
    {
      id: 'OPT_AAA___261218C00150000_tiger',
      source: 'tiger',
      symbol: 'AAA',
      secType: 'OPT',
      currency: 'USD',
      quantity: -1,
      avgCost: 3,
      marketValue: -200,
      unrealizedPnl: 100,
      identifier: 'AAA   261218C00150000',
      multiplier: 100,
      updatedAt: FETCHED_AT,
    },
    {
      id: 'BTC_CRYPTO_cdc',
      source: 'cdc',
      symbol: 'BTC',
      secType: 'CRYPTO',
      currency: 'USD',
      quantity: 0.5,
      avgCost: 40000,
      marketValue: 30000,
      unrealizedPnl: 10000,
      unrealizedPnlPercent: 0.5,
      updatedAt: FETCHED_AT,
    },
  ],
  brokeragePositionExtensions: [{ positionId: 'BTC_CRYPTO_cdc', key: 'basisQuality', value: '"manual"' }],
  brokerageTransactions: [
    {
      id: 'tiger_1',
      source: 'tiger',
      orderId: '1',
      symbol: 'AAA',
      action: 'BUY',
      quantity: 100,
      price: 100,
      currency: 'USD',
      commission: 0,
      secType: 'STK',
      executedAt: '2026-01-05T15:00:00.000Z',
    },
    {
      id: 'tiger_2',
      source: 'tiger',
      orderId: '2',
      symbol: 'AAA',
      action: 'SELL',
      quantity: 40,
      price: 130,
      currency: 'USD',
      commission: 1,
      secType: 'STK',
      executedAt: '2026-06-10T15:00:00.000Z',
    },
    {
      id: 'tiger_3',
      source: 'tiger',
      orderId: '3',
      symbol: 'AAA',
      action: 'SELL',
      quantity: 1,
      price: 3,
      currency: 'USD',
      commission: 1,
      secType: 'OPT',
      identifier: 'AAA   261218C00150000',
      executedAt: '2026-06-11T15:00:00.000Z',
    },
    {
      id: 'cdc_1',
      source: 'cdc',
      orderId: 'c1',
      symbol: 'BTC_USD',
      action: 'BUY',
      quantity: 0.1,
      price: 50000,
      currency: 'USD',
      commission: 5,
      secType: 'CRYPTO',
      executedAt: '2025-11-01T03:00:00.000Z',
    },
  ],
  brokerageFundDetails: [
    fundDetail('1', 'Trade', 'TRADE', 'BBB', -2000, '2026-02-02', { action: 'BUY' }),
    fundDetail('2', 'Trade', 'TRADE', 'BBB', 2500, '2026-03-02', { action: 'SELL' }),
    fundDetail('3', 'Dividend', 'DIVIDEND', 'AAA', 50, '2026-06-15'),
    fundDetail('4', 'Dividend Tax', 'DIVIDEND_TAX', 'AAA', -15, '2026-06-15'),
    fundDetail('5', 'Platform Fee', 'FEE', undefined, -1.5, '2026-06-16'),
    fundDetail('6', 'Deposit', 'DEPOSIT_WITHDRAWAL', undefined, 10000, '2026-01-02'),
  ],
  brokerageAccounts: [
    {
      id: 'tiger_USD',
      source: 'tiger',
      currency: 'USD',
      cashBalance: 1500,
      netLiquidation: 8500,
      updatedAt: FETCHED_AT,
    },
    { id: 'tiger_SGD', source: 'tiger', currency: 'SGD', cashBalance: 250, updatedAt: FETCHED_AT },
  ],
  brokerageSyncLog: [
    { id: 1, source: 'tiger', category: 'positions', status: 'success', lastSyncAt: FETCHED_AT },
    { id: 2, source: 'tiger', category: 'account', status: 'failure', lastSyncAt: FETCHED_AT, errorMessage: 'example' },
  ],
  brokerageCredentials: [{ id: 'tiger', encryptedData: 'AAAA', iv: 'BBBB', salt: 'CCCC', version: 'app-key' }],
  portfolioBuckets: [
    {
      id: 'bucket_growth',
      name: 'Growth',
      color: '#3b82f6',
      sortOrder: 0,
      isDefault: true,
      targetPct: 70,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    },
    {
      id: 'bucket_own',
      name: 'My own bucket',
      color: '#654321',
      sortOrder: 1,
      isDefault: false,
      targetPct: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    },
  ],
  portfolioBucketAssignments: [
    { securityKey: 'STK:AAA', bucketId: 'bucket_growth', createdAt: CREATED_AT, updatedAt: CREATED_AT },
  ],
  portfolioSnapshots: [
    { date: '2026-06-29', totalValue: 50000, currency: 'SGD' },
    // As written since the valuation rules in portfolioValuation.ts
    { date: '2026-06-30', totalValue: 50500, currency: 'SGD', valuationVersion: 2, coverage: 'incomplete' },
  ],
  costBasisOverrides: [
    { securityKey: 'CRYPTO:BTC', unitCost: 37500, currency: 'USD', note: 'opening lot', updatedAt: CREATED_AT },
  ],
  brokerageSyncRuns: [
    {
      id: 'run-1',
      source: 'tiger',
      mode: 'incremental',
      startedAt: '2026-06-30T09:59:00.000Z',
      finishedAt: FETCHED_AT,
      status: 'partial',
      failedCategories: ['account'],
    },
  ],
  portfolioEvents: [
    {
      id: 'event-1',
      source: 'tiger',
      type: 'SELL',
      occurredAt: '2026-06-10T15:00:00.000Z',
      settledOn: '2026-06-11',
      securityKey: 'STK:AAA',
      quantity: -40,
      price: 130,
      currency: 'USD',
      netAmount: 5199,
      fees: 1,
    },
  ],
  portfolioEventLinks: [{ eventId: 'event-1', recordTable: 'brokerageTransactions', recordId: 'tiger_2' }],
  portfolioEventOverrides: [
    { id: 'override-1', eventId: 'event-1', changes: { fees: 2 }, note: 'example', createdAt: FETCHED_AT },
  ],
  portfolioObservations: [
    // The two daily totals above, as converted when the app starts or a backup is restored
    { id: 'legacy:2026-06-29', valuationDate: '2026-06-29', status: 'legacy', syncRunIds: [], nav: { SGD: 50000 } },
    {
      id: 'legacy:2026-06-30',
      valuationDate: '2026-06-30',
      status: 'legacy',
      syncRunIds: [],
      nav: { SGD: 50500 },
      valuationVersion: 2,
      legacyIncomplete: true,
    },
    {
      id: 'observation-1',
      capturedAt: FETCHED_AT,
      valuationDate: '2026-06-29',
      status: 'complete',
      provisional: false,
      syncRunIds: ['run-1'],
      nav: { USD: 8700, SGD: 11310 },
      fx: { base: 'USD', date: '2026-06-29', rates: { USD: 1, SGD: 1.3 } },
    },
  ],
  portfolioObservationPositions: [
    {
      observationId: 'observation-1',
      positionId: 'AAA_STK_tiger',
      source: 'tiger',
      securityKey: 'STK:AAA',
      currency: 'USD',
      quantity: 60,
      price: 120,
      marketValue: 7200,
      bucketId: 'bucket_growth',
    },
  ],
  portfolioObservationCash: [
    { observationId: 'observation-1', accountId: 'tiger_USD', source: 'tiger', currency: 'USD', balance: 1500 },
    // A balance the broker did not report stays absent; it is not zero.
    { observationId: 'observation-1', accountId: 'tiger_HKD', source: 'tiger', currency: 'HKD' },
  ],
  strategies: [
    { id: 'strategy-1', name: 'Example reserve', note: 'example', createdAt: CREATED_AT, updatedAt: CREATED_AT },
    { id: 'strategy-2', name: 'Former plan', createdAt: CREATED_AT, updatedAt: FETCHED_AT, closedOn: '2026-06-30' },
  ],
  strategyEntries: [
    {
      id: 'entry-1',
      groupId: 'group-1',
      seq: 0,
      kind: 'move',
      date: '2026-06-30',
      asset: { kind: 'holding', source: 'tiger', securityKey: 'STK:AAA' },
      measure: 'units',
      currency: 'USD',
      quantity: 25,
      to: { strategyId: 'strategy-1' },
      value: { amount: 3000, currency: 'USD' },
      createdAt: FETCHED_AT,
      updatedAt: FETCHED_AT,
    },
    {
      id: 'entry-2',
      groupId: 'group-2',
      seq: 0,
      kind: 'move',
      date: '2026-06-30',
      asset: { kind: 'cash', source: 'tiger', currency: 'USD' },
      measure: 'amount',
      currency: 'USD',
      quantity: 400,
      to: { strategyId: 'strategy-1', holds: ['protected'] },
      createdAt: FETCHED_AT,
      updatedAt: FETCHED_AT,
      deletedAt: FETCHED_AT,
    },
  ],
  strategyOutsideBalances: [
    {
      id: 'outside-1',
      accountId: 'outside-account-1',
      strategyId: 'strategy-1',
      name: 'Example savings',
      currency: 'SGD',
      amount: 800,
      asOf: '2026-06-30',
      createdAt: FETCHED_AT,
      updatedAt: FETCHED_AT,
    },
  ],
  exportIdentity: [{ id: 'portfolio', key: 'synthetic-key', createdAt: CREATED_AT }],
}

function fundDetail(
  id: string,
  rawType: string,
  classifiedType: string,
  symbol: string | undefined,
  amount: number,
  businessDate: string,
  extra: Record<string, unknown> = {}
) {
  return {
    id: `tiger_fund_${id}`,
    source: 'tiger',
    rawType,
    classifiedType,
    ...(symbol ? { symbol } : {}),
    amount,
    currency: 'USD',
    businessDate,
    segType: 'SEC',
    ...extra,
  }
}

export type SyntheticTable = keyof typeof syntheticProfile
export const BACKED_UP_TABLES = Object.keys(syntheticProfile) as SyntheticTable[]

/** Replace the database contents with the synthetic profile. */
export async function loadSyntheticProfile(db: LokfiDatabase): Promise<void> {
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear()
    for (const name of BACKED_UP_TABLES) {
      await db.table(name).bulkAdd(structuredClone(syntheticProfile[name]) as unknown[])
    }
    await db.fxRates.bulkAdd([{ date: '2026-06-01', base: 'USD', rates: { USD: 1, SGD: 1.3 } }])
  })
}

/** Every row of every table, keyed by table name. */
export async function dumpTables(db: LokfiDatabase): Promise<Record<string, unknown[]>> {
  const entries = await Promise.all(db.tables.map(async (t) => [t.name, await t.toArray()] as const))
  return Object.fromEntries(entries)
}
