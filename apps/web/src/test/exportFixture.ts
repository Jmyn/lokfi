/**
 * An invented portfolio for tests of the text and JSON exports. It has the cases
 * where the two could differ: a commission that is also a ledger entry, a missing
 * price and rate, overlapping cash balances, covered and uncovered calls.
 * Strings starting with "private" must never reach a file.
 */
import type { BrokeragePosition } from '@lokfi/brokerage-core'
import type { LokfiDatabase } from '../lib/db/db'
import { createDefaultPortfolioBuckets } from '../lib/investments/portfolioBuckets'
import { valuePosition } from '../lib/investments/portfolioValuation'

const AT = '2026-12-24T01:00:05.000Z'
export const EXPORTED_AT = new Date('2026-12-24T01:05:00.000Z')

export const PUT = 'VTI   270115P00280000'
export const COVERED_CALL = 'VTI   270115C00340000'
export const UNCOVERED_CALL = 'SGOV  270115C00110000'

type Row = Record<string, unknown>

const position = (row: Row) => ({
  id: `private-${row.source ?? 'tiger'}-${row.identifier ?? row.symbol}-${row.secType}`,
  source: 'tiger',
  currency: 'USD',
  updatedAt: AT,
  ...row,
})
const account = (row: Row) => ({
  id: `private-${row.source}-${row.currency}-${row.segType ?? ''}`,
  updatedAt: AT,
  ...row,
})
const fill = (id: string, executedAt: string, symbol: string, action: string, row: Row) => ({
  id: `private-fill-${id}`,
  orderId: `private-order-${id}`,
  source: 'tiger',
  executedAt,
  symbol,
  action,
  currency: 'USD',
  secType: 'STK',
  ...row,
})
const ledger = (id: string, businessDate: string, classifiedType: string, rawType: string, row: Row) => ({
  id: `private-entry-${id}`,
  source: 'tiger',
  businessDate,
  classifiedType,
  rawType,
  currency: 'USD',
  segType: 'SEC',
  ...row,
})
const entry = (id: string, date: string, row: Row) => ({
  id: `private-${id}`,
  groupId: `private-group-${id}`,
  seq: 0,
  kind: 'move',
  date,
  createdAt: AT,
  updatedAt: AT,
  ...row,
})

const sgov = { kind: 'holding', source: 'tiger', securityKey: 'STK:SGOV' }
const usdCash = { kind: 'cash', source: 'tiger', segType: 'SEC', currency: 'USD' }
const dividend = {
  id: 'cash:private-entry-D1',
  type: 'DIVIDEND',
  records: [{ recordTable: 'brokerageFundDetails', recordId: 'private-entry-D1', key: 'private' }],
}

const positions = [
  position({
    symbol: 'VTI',
    name: 'Example Total Market ETF',
    secType: 'STK',
    quantity: 120,
    avgCost: 250,
    marketValue: 36600,
    latestPrice: 305,
    unrealizedPnl: 6600,
    unrealizedPnlPercent: 22,
  }),
  position({ symbol: 'SGOV', secType: 'STK', quantity: 300, avgCost: 100.2, marketValue: 30150, latestPrice: 100.5 }),
  position({
    symbol: '02800',
    name: 'Example without a price',
    secType: 'STK',
    currency: 'HKD',
    quantity: 1000,
    avgCost: 24,
  }),
  position({
    symbol: 'VTI',
    secType: 'OPT',
    identifier: PUT,
    multiplier: 100,
    quantity: -1,
    avgCost: 3.1,
    marketValue: 180,
  }),
  position({
    symbol: 'VTI',
    secType: 'OPT',
    identifier: COVERED_CALL,
    multiplier: 100,
    quantity: -1,
    avgCost: 1.2,
    marketValue: 95,
  }),
  position({
    symbol: 'SGOV',
    secType: 'OPT',
    identifier: UNCOVERED_CALL,
    quantity: -4,
    avgCost: 0.1,
    marketValue: -20,
  }),
  position({ symbol: 'BTC', secType: 'CRYPTO', source: 'cdc', quantity: 0.05, avgCost: 60000, marketValue: 4500 }),
]

const accounts = [
  // The same money twice: once overall and once by segment
  account({ source: 'tiger', currency: 'USD', cashBalance: 5200.5 }),
  account({
    source: 'tiger',
    currency: 'USD',
    segType: 'SEC',
    cashBalance: 5200.5,
    availableCash: 5000,
    lockedCash: 200.5,
  }),
  account({ source: 'tiger', currency: 'SGD', segType: 'SEC', cashBalance: 1350 }),
  account({ source: 'cdc', currency: 'USD', cashBalance: 250 }),
  account({ source: 'cdc', currency: 'EUR' }),
]

export const exportFixture = {
  brokeragePositions: positions,
  brokerageAccounts: accounts,
  brokeragePositionExtensions: [
    { positionId: positions[6].id, key: 'basisQuality', value: '"manual"' },
    { positionId: positions[0].id, key: 'basisQuality', value: '"ok"' },
    { positionId: positions[1].id, key: 'other', value: 'private' },
  ],
  portfolioBuckets: createDefaultPortfolioBuckets(AT).map((bucket, i) => ({ ...bucket, targetPct: [60, 30, null][i] })),
  portfolioBucketAssignments: [
    { securityKey: 'STK:VTI', bucketId: 'bucket_growth', createdAt: AT, updatedAt: AT },
    { securityKey: 'STK:SGOV', bucketId: 'bucket_income', createdAt: AT, updatedAt: AT },
  ],
  brokerageSyncLog: [
    { id: 1, source: 'tiger', category: 'positions', status: 'success', lastSyncAt: AT },
    { id: 2, source: 'cdc', category: 'transactions', status: 'success', lastSyncAt: '2026-12-20T02:00:00.000Z' },
    { id: 3, source: 'cdc', category: 'transactions', status: 'failure', lastSyncAt: AT, errorMessage: 'private' },
  ],
  brokerageTransactions: [
    fill('1', '2026-12-21T15:30:00.000Z', 'VTI', 'BUY', { quantity: 20, price: 300, commission: 1.99 }),
    fill('2', '2026-12-22T16:00:00.000Z', 'VTI', 'SELL', {
      quantity: 1,
      price: 3.1,
      secType: 'OPT',
      identifier: PUT,
      commission: 1.5,
    }),
    fill('3', '2026-12-10T16:00:00.000Z', 'VTI', 'SELL', { quantity: 1, price: 1.2, secType: 'OPT', commission: 1.5 }),
    fill('4', '2026-12-11T16:00:00.000Z', 'EXF', 'BUY', { quantity: 1, price: 5000, secType: 'FUT' }),
    fill('5', '2026-02-10T15:00:00.000Z', 'VTI', 'BUY', { quantity: 100, price: 240, commission: 1.99 }),
    fill('6', '2026-12-01T04:00:00.000Z', 'BTC_USD', 'BUY', {
      source: 'cdc',
      quantity: 0.05,
      price: 60000,
      commission: 7.5,
      secType: 'CRYPTO',
    }),
  ],
  brokerageFundDetails: [
    ledger('T1', '2026-12-21', 'TRADE', 'Trade', {
      amount: -6000,
      symbol: 'VTI',
      action: 'BUY',
      quantity: 20,
      price: 300,
    }),
    ledger('F1', '2026-12-21', 'FEE', 'Commission', { amount: -1.99, symbol: 'VTI' }),
    ledger('T5', '2026-02-10', 'TRADE', 'Trade', { amount: -24000, symbol: 'VTI', action: 'BUY' }),
    ledger('T9', '2026-12-03', 'TRADE', 'Trade', { amount: 700, symbol: 'OLD', action: 'SELL' }),
    ledger('D1', '2026-12-05', 'DIVIDEND', 'Dividend', { amount: 105, symbol: 'SGOV' }),
    ledger('W1', '2026-12-05', 'DIVIDEND_TAX', 'Dividend Tax', { amount: -31.5, symbol: 'SGOV' }),
    ledger('W2', '2026-12-08', 'DIVIDEND_TAX', 'Dividend Tax', { amount: 10.5, symbol: 'SGOV' }),
    ledger('D2', '2026-03-28', 'DIVIDEND', 'Dividend', { amount: 80, symbol: 'VTI' }),
    ledger('D3', '2026-11-28', 'DIVIDEND', 'Dividend', { amount: 40, currency: 'EUR', contractName: 'private' }),
    ledger('X1', '2026-12-02', 'CURRENCY_EXCHANGE', 'Currency Exchange', { amount: -1350, currency: 'SGD' }),
    ledger('X2', '2026-12-02', 'CURRENCY_EXCHANGE', 'Currency Exchange', { amount: 1000 }),
    ledger('M1', '2026-11-30', 'DEPOSIT_WITHDRAWAL', 'Deposit', {
      amount: 5000,
      currency: 'SGD',
      symbol: 'private text',
    }),
    ledger('U1', '2026-12-15', 'UNKNOWN', 'Adjustment', { amount: -3.2 }),
  ],
  portfolioEventOverrides: [
    {
      id: 'private-override',
      eventId: 'cash:private-entry-D2',
      changes: { netAmount: 81 },
      reviewed: [],
      note: 'private note',
      createdAt: AT,
    },
  ],
  portfolioObservations: [
    { id: 'legacy:2026-12-18', valuationDate: '2026-12-18', status: 'legacy', syncRunIds: [], nav: { SGD: 100000 } },
    {
      id: 'observation:private-1',
      capturedAt: '2026-12-22T22:00:00.000Z',
      valuationDate: '2026-12-22',
      status: 'complete',
      provisional: false,
      syncRunIds: ['private-1'],
      nav: { USD: 76410.3, SGD: 103153.91 },
    },
    {
      id: 'observation:private-2',
      capturedAt: AT,
      valuationDate: '2026-12-23',
      status: 'partial',
      provisional: false,
      syncRunIds: ['private-2'],
      nav: { USD: 77000 },
      issues: [{ kind: 'no_broker_total', source: 'cdc' }],
      fx: { base: 'USD', date: '2026-12-23', provider: 'example', rates: { USD: 1, SGD: 1.35, HKD: 7.8, JPY: 155 } },
    },
  ],
  portfolioObservationPositions: positions.map(({ id, source, currency, updatedAt: _, ...row }: Row) => ({
    observationId: 'observation:private-2',
    positionId: id,
    source,
    currency,
    securityKey: `${row.secType}:${row.symbol}`,
    price: row.latestPrice,
    navValue: valuePosition({ id, source, currency, ...row } as unknown as BrokeragePosition) ?? undefined,
    ...row,
  })),
  portfolioObservationCash: accounts.map(({ id, cashBalance, updatedAt: _, ...row }: Row) => ({
    observationId: 'observation:private-2',
    accountId: id,
    ...row,
    ...(cashBalance === undefined ? {} : { balance: cashBalance }),
  })),
  strategies: [
    { id: 'private-s1', name: 'Emergency reserve', note: 'private note', createdAt: AT, updatedAt: AT },
    { id: 'private-s2', name: 'Travel fund', createdAt: AT, updatedAt: AT },
  ],
  strategyEntries: [
    entry('e1', '2026-11-30', {
      asset: sgov,
      measure: 'units',
      quantity: 200,
      to: { strategyId: 'private-s1' },
      value: { amount: 20080, currency: 'USD' },
    }),
    entry('e2', '2026-11-30', {
      asset: sgov,
      measure: 'units',
      quantity: 80,
      to: { strategyId: 'private-s2' },
      note: 'private note',
    }),
    entry('e3', '2026-12-05', {
      kind: 'event',
      asset: usdCash,
      measure: 'amount',
      currency: 'USD',
      quantity: 105,
      to: { strategyId: 'private-s1' },
      event: dividend,
    }),
    entry('e4', '2026-12-05', {
      groupId: 'private-group-e3',
      seq: 1,
      asset: usdCash,
      measure: 'amount',
      currency: 'USD',
      quantity: 40,
      from: { strategyId: 'private-s1' },
      event: dividend,
    }),
    entry('e5', '2026-12-12', {
      asset: usdCash,
      measure: 'amount',
      currency: 'USD',
      quantity: 2000,
      to: { strategyId: 'private-s1', holds: ['protected', 'encumbered'] },
    }),
    entry('e6', '2026-12-12', {
      asset: usdCash,
      measure: 'amount',
      currency: 'USD',
      quantity: 999,
      to: { strategyId: 'private-s2' },
      deletedAt: AT,
    }),
  ],
  strategyOutsideBalances: [
    {
      id: 'private-o1',
      accountId: 'private-oa',
      strategyId: 'private-s1',
      name: 'private bank',
      currency: 'SGD',
      amount: 7000,
      asOf: '2026-11-20',
      createdAt: AT,
      updatedAt: AT,
    },
    {
      id: 'private-o2',
      accountId: 'private-oa',
      strategyId: 'private-s1',
      name: 'private bank',
      currency: 'SGD',
      amount: 8000,
      asOf: '2026-12-20',
      createdAt: AT,
      updatedAt: AT,
    },
  ],
  exportIdentity: [{ id: 'portfolio', key: 'private-test-key', createdAt: AT }],
  fxRates: [
    { date: '2026-11-29', base: 'USD', rates: { SGD: 1.34, HKD: 7.8 } },
    { date: '2026-12-23', base: 'USD', rates: { SGD: 1.35, HKD: 7.8 } },
  ],
}

/** Replace the database contents with this portfolio. */
export async function loadExportFixture(db: LokfiDatabase): Promise<void> {
  await db.transaction('rw', db.tables, async () => {
    for (const table of db.tables) await table.clear()
    for (const [name, rows] of Object.entries(exportFixture)) {
      await db.table(name).bulkAdd(structuredClone(rows) as unknown[])
    }
  })
}
