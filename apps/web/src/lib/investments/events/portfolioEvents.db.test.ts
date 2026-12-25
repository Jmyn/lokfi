import 'fake-indexeddb/auto'
import type { BrokerageFundDetail, BrokerageProvider, BrokerageTransaction } from '@lokfi/brokerage-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dumpTables, loadSyntheticProfile } from '../../../test/syntheticProfile'
import { clearBrokerageSourceData } from '../../brokerage/source-data'
import { type SyncMode, syncSource } from '../../brokerage/sync-runner'
import { mergeLinkedAccountCopies } from '../../brokerage/tiger/tiger-adapter'
import { buildBackupPayload, importBackupPayload, normalizeBackupForImport } from '../../db/backup'
import { db } from '../../db/db'
import {
  loadPortfolioEvents,
  refreshPortfolioEvents,
  removeCorrections,
  saveCorrection,
  saveCorrections,
} from './portfolioEvents'
import { groupQuestions } from './questionGroups'
import { questionsOf } from './reviewQuestions'

const fill = (id: string, extra: Partial<BrokerageTransaction> = {}): BrokerageTransaction => ({
  id: `tiger_${id}`,
  source: 'tiger',
  orderId: id,
  symbol: 'AAA',
  action: 'BUY',
  quantity: 10,
  price: 100,
  currency: 'USD',
  commission: 2,
  secType: 'STK',
  executedAt: '2026-06-10T15:00:00.000Z',
  ...extra,
})

const entry = (id: string, rawType: string, amount: number, extra: Partial<BrokerageFundDetail> = {}) =>
  ({
    id: `tiger_fund_${id}`,
    source: 'tiger',
    rawType,
    classifiedType: rawType === 'Trade' ? 'TRADE' : rawType === 'Dividend' ? 'DIVIDEND' : 'FEE',
    symbol: 'AAA',
    ...(rawType === 'Trade' ? { action: 'BUY' } : {}),
    amount,
    currency: 'USD',
    businessDate: '2026-06-10',
    segType: 'SEC',
    ...extra,
  }) as BrokerageFundDetail

function sync(fills: BrokerageTransaction[], entries: BrokerageFundDetail[], mode: SyncMode = 'incremental') {
  const provider: BrokerageProvider = {
    source: 'tiger',
    displayName: 'Tiger Brokers',
    fetchPositions: async () => [],
    fetchTransactions: async () => fills,
    fetchFundDetails: async () => entries,
    fetchAccount: async () => [],
    fetchHistoricalBars: async () => [],
    validateConnection: async () => true,
  }
  return syncSource({ db, provider, mode })
}

async function eventTables() {
  const { portfolioEvents, portfolioEventLinks } = await dumpTables(db)
  return { portfolioEvents, portfolioEventLinks }
}
const event = async (id: string) => (await loadPortfolioEvents(db)).events.find((e) => e.id === id)!

const FILLS = [fill('1')]
const ENTRIES = [entry('1', 'Trade', -1000), entry('2', 'Commission', -1), entry('3', 'Platform Fee', -1)]

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await db.delete()
  await db.open()
})

describe('events after a sync', () => {
  it('settle a repeated deposit once a complete snapshot shows the balance', async () => {
    const deposit = entry('5', 'Funds Transfer In', 700, {
      classifiedType: 'DEPOSIT_WITHDRAWAL',
      repeatIds: ['tiger_fund_6'],
    })
    await sync([], [deposit])
    expect((await event('cash:tiger_fund_5')).review).toEqual([{ kind: 'repeated_entry' }])

    await db.portfolioObservations.add({
      id: 'o1',
      capturedAt: '2026-06-10T22:00:00.000Z',
      valuationDate: '2026-06-10',
      status: 'complete',
      syncRunIds: [],
      nav: {},
    })
    await db.portfolioObservationCash.add({
      observationId: 'o1',
      accountId: 'a',
      source: 'tiger',
      segType: 'SEC',
      currency: 'USD',
      balance: 1400,
    })
    await refreshPortfolioEvents(db)
    const { events } = await loadPortfolioEvents(db)
    expect(events.map(({ id, review }) => [id, review])).toEqual([
      ['cash:tiger_fund_5', undefined],
      ['cash:tiger_fund_6', undefined],
    ])
    expect(events[0].records).toMatchObject([{ repeats: { sent: 2, counted: 2, reason: 'balance' } }])
  })

  it('stay the same however often the same records arrive, in any order', async () => {
    await sync(FILLS, ENTRIES)
    const once = await eventTables()
    expect(once.portfolioEvents).toMatchObject([{ id: 'trade:tiger_1', netAmount: -1002, fees: 2 }])
    await sync([...FILLS].reverse(), [...ENTRIES].reverse())
    await sync(FILLS, ENTRIES, 'full')
    expect(await eventTables()).toEqual(once)
  })

  it('reach the same result when the cash entries arrive first', async () => {
    await sync(FILLS, ENTRIES)
    const expected = await eventTables()
    await db.delete()
    await db.open()
    await sync([], ENTRIES)
    expect((await eventTables()).portfolioEvents).toHaveLength(3)
    await sync(FILLS, ENTRIES)
    expect(await eventTables()).toEqual(expected)
  })

  it('are rebuilt after a sync was interrupted before they were', async () => {
    await sync(FILLS, ENTRIES)
    const open = vi.spyOn(db.portfolioEvents, 'bulkPut').mockRejectedValue(new Error('tab closed'))
    const more = entry('4', 'Dividend', 5)
    const result = await sync(FILLS, [...ENTRIES, more])
    open.mockRestore()
    expect(result.failures).toEqual([])
    expect(await event('cash:tiger_fund_4')).toBeUndefined()

    await refreshPortfolioEvents(db)
    expect(await event('cash:tiger_fund_4')).toMatchObject({ type: 'DIVIDEND', netAmount: 5 })
  })

  it('follow a correction by the broker', async () => {
    await sync(FILLS, ENTRIES)
    await sync(FILLS, [entry('1', 'Trade', -1000), entry('2', 'Commission', -3), ENTRIES[2]])
    expect(await event('trade:tiger_1')).toMatchObject({ netAmount: -1004, fees: 4 })
  })

  it('leave the original records untouched', async () => {
    await sync(FILLS, ENTRIES)
    expect(await db.brokerageTransactions.toArray()).toEqual(FILLS)
    expect(await db.brokerageFundDetails.toArray()).toEqual(ENTRIES)
  })
})

describe('genuine repeats', () => {
  it.each(['incremental', 'full'] as const)('are all stored once by an %s sync', async (mode) => {
    const fills = [fill('1'), fill('2')]
    const entries = [entry('1', 'Dividend', 5), entry('2', 'Dividend', 5)]
    await sync(fills, entries, mode)
    await sync(fills, entries, mode)
    expect(await db.brokerageTransactions.count()).toBe(2)
    expect(await db.brokerageFundDetails.count()).toBe(2)
  })

  it('that an older Lokfi dropped come back, while renumbered records do not double', async () => {
    await sync([fill('1')], [entry('1', 'Dividend', 5)])
    await sync([fill('9')], [entry('1', 'Dividend', 5), entry('2', 'Dividend', 5)])
    expect((await db.brokerageTransactions.toArray()).map((t) => t.id)).toEqual(['tiger_1'])
    expect(await db.brokerageFundDetails.count()).toBe(2)
    await sync([], [entry('8', 'Dividend', 5), entry('9', 'Dividend', 5)])
    expect(await db.brokerageFundDetails.count()).toBe(2)
  })

  const raw = (id: number, account?: string) =>
    ({ id, account, type: 'Dividend', desc: 'AAA-DIVIDEND', amount: 5, businessDate: '2026-06-10' }) as never
  it.each([
    ['both belong to the account', [raw(1, 'A'), raw(2, 'A')], [undefined, undefined]],
    ['one is a copy for a linked account', [raw(1, 'B'), raw(2, 'A')], [undefined]],
    ['no account is named', [raw(1), raw(2), raw(3)], [['tiger_fund_2', 'tiger_fund_3']]],
  ])('from Tiger are told from copies when %s', (_case, rows, repeats) => {
    expect(mergeLinkedAccountCopies(rows, 'A').map((d) => d.repeatIds)).toEqual(repeats)
  })
})

describe('corrections', () => {
  const unknown = entry('u', 'Mystery', 7, { classifiedType: 'UNKNOWN' })

  beforeEach(async () => {
    await sync(FILLS, [...ENTRIES, unknown])
    await saveCorrection(db, await event('cash:tiger_fund_u'), { changes: { type: 'DIVIDEND' }, note: 'checked' })
  })

  const corrected = { type: 'DIVIDEND', netAmount: 7, review: undefined }

  it('answer the question and can be undone', async () => {
    expect(await event('cash:tiger_fund_u')).toMatchObject(corrected)
    await removeCorrections(db, [(await event('cash:tiger_fund_u')).override!])
    expect(await event('cash:tiger_fund_u')).toMatchObject({ type: 'UNKNOWN', review: [{ kind: 'unclassified' }] })
  })

  it.each(['incremental', 'full'] as const)('survive an %s sync', async (mode) => {
    await sync(FILLS, [...ENTRIES, unknown], mode)
    expect(await event('cash:tiger_fund_u')).toMatchObject(corrected)
  })

  it('follow a record that the broker renumbered', async () => {
    await sync(FILLS, [...ENTRIES, { ...unknown, id: 'tiger_fund_new' }], 'full')
    expect(await event('cash:tiger_fund_new')).toMatchObject(corrected)
  })

  it('survive a backup and restore', async () => {
    const file = JSON.parse(JSON.stringify(await buildBackupPayload(db)))
    const before = await eventTables()
    await db.delete()
    await db.open()
    await importBackupPayload(db, normalizeBackupForImport(file))
    await refreshPortfolioEvents(db)
    expect(await eventTables()).toEqual(before)
    expect(await event('cash:tiger_fund_u')).toMatchObject(corrected)
  })

  it('of an amount keep the day on which the cash was booked', async () => {
    await sync(FILLS, [entry('1', 'Trade', -1000, { businessDate: '2026-06-11' })], 'full')
    const trade = await event('trade:tiger_1')
    expect(trade.cashMoves).toEqual([{ at: '2026-06-11', amount: -1000 }])
    await saveCorrection(db, trade, { changes: { netAmount: -990 } })
    expect((await event('trade:tiger_1')).cashMoves).toEqual([{ at: '2026-06-11', amount: -990 }])
  })

  it('wait for the records when the broker is disconnected', async () => {
    await clearBrokerageSourceData(db, 'tiger')
    const { events, unusedOverrides } = await loadPortfolioEvents(db)
    expect(events).toEqual([])
    expect(unusedOverrides).toHaveLength(1)
    expect(await db.portfolioEventLinks.count()).toBe(0)
    await sync(FILLS, [...ENTRIES, unknown])
    expect(await event('cash:tiger_fund_u')).toMatchObject(corrected)
  })

  it('join a fill and a cash entry, and take them apart again', async () => {
    const other = fill('2', { symbol: 'BBB' })
    await sync([...FILLS, other], [...ENTRIES, entry('b', 'Trade', -900, { symbol: 'BBB' })])
    const question = await event('trade:tiger_2')
    expect(question.review?.[0].kind).toBe('possible_same_trade')
    await saveCorrection(db, question, { changes: {}, decision: 'same_trade' })
    const joined = await event('trade:tiger_2')
    expect(joined).toMatchObject({ quantity: 10, netAmount: -900, review: undefined })
    expect(await event('cash:tiger_fund_b')).toBeUndefined()

    await removeCorrections(db, [joined.override!])
    expect(await event('trade:tiger_2')).toMatchObject({ review: [{ kind: 'possible_same_trade' }] })
    expect(await event('cash:tiger_fund_b')).toMatchObject({ netAmount: -900 })
  })
})

it('completes a trade from a repeat that an older version did not store', async () => {
  const half = entry('h', 'Trade', -500)
  await sync(FILLS, [half])
  expect((await event('trade:tiger_1')).review).toMatchObject([{ kind: 'possible_same_trade' }])
  await sync(FILLS, [{ ...half, repeatIds: ['tiger_fund_h2'] }], 'full')
  expect(await event('trade:tiger_1')).toMatchObject({ netAmount: -1000, review: undefined })
})

it('settles many equal questions in one step and undoes them together', async () => {
  const count = 300
  const day = (i: number) => new Date(Date.UTC(1980, 0, 1) + i * 10 * 86_400_000).toISOString()
  const fills = Array.from({ length: count }, (_, i) => fill(`m${i}`, { executedAt: day(i), quantity: 1 + (i % 7) }))
  const entries = fills.map((f, i) =>
    entry(`m${i}`, 'Trade', -(f.quantity * f.price + 50), { businessDate: f.executedAt.slice(0, 10) })
  )
  await sync(fills, entries)
  const before = await eventTables()
  const [group, ...rest] = groupQuestions((await loadPortfolioEvents(db)).events)
  expect(rest).toEqual([])
  expect(group.events).toHaveLength(count)

  await saveCorrections(
    db,
    group.events.map((e) => ({ event: e, correction: { changes: {}, decision: 'same_trade' } }))
  )
  const { events } = await loadPortfolioEvents(db)
  expect(events).toHaveLength(count)
  expect(groupQuestions(events)).toEqual([])
  expect(new Set(events.map((e) => e.override?.batchId)).size).toBe(1)

  await removeCorrections(
    db,
    events.map((e) => e.override!)
  )
  expect(await eventTables()).toEqual(before)
}, 30_000)

it('builds events for a restored backup that has none', async () => {
  await loadSyntheticProfile(db)
  const { portfolioEvents: _events, portfolioEventLinks: _links, ...rest } = await buildBackupPayload(db)
  await importBackupPayload(db, normalizeBackupForImport({ ...rest, version: 6 }))
  expect(await db.portfolioEvents.count()).toBe(0)
  await refreshPortfolioEvents(db)
  expect(new Set((await loadPortfolioEvents(db)).events.map((e) => e.source))).toEqual(new Set(['tiger', 'cdc']))
})

it.each([
  ['a late repeat', [entry('l', 'Trade', -500, { businessDate: '2026-06-13', repeatIds: ['tiger_fund_l2'] })], -500],
  ['no repeat', [entry('l', 'Trade', -500)], 0],
])('says before an answer how the totals change, with %s', async (_case, entries, added) => {
  await sync(FILLS, entries)
  const total = async () =>
    (await loadPortfolioEvents(db)).events.reduce((sum, { netAmount }) => sum + (netAmount ?? 0), 0)
  const question = await event('trade:tiger_1')
  const [{ answers, missing }] = questionsOf(question, [], (amount) => `<${amount}>`)
  expect(answers[0].effect).toBe(
    added
      ? 'Counts one purchase with <-1000>. This adds <-500> that is not counted yet.'
      : 'Counts one purchase with <-500>. Your totals stay as they are now.'
  )
  expect(missing).toBeCloseTo(added ? 0 : 500)
  const before = await total()
  await saveCorrection(db, question, { changes: {}, decision: 'same_trade' })
  expect((await total()) - before).toBe(added)
})
