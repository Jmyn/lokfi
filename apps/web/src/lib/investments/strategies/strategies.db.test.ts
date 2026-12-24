import 'fake-indexeddb/auto'
import type {
  BrokerageAccount,
  BrokerageFundDetail,
  BrokeragePosition,
  BrokerageTransaction,
} from '@lokfi/brokerage-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../db/db'
import type { AssetRef, StrategyPlace } from '../../db/strategyRecords'
import { type EffectiveEvent, loadPortfolioEvents, refreshPortfolioEvents } from '../events/portfolioEvents'
import { valuePortfolio } from '../portfolioValuation'
import { type PortfolioAllocation, allocatePortfolio, snapshotNow } from './allocation'
import { cashAsset, holdingAsset } from './ledger'
import {
  allocateObservation,
  assignEvent,
  closeStrategy,
  leaveEventUnassigned,
  loadStrategyData,
  outsideBalancesAt,
  recordMove,
  recordSplit,
  saveOutsideBalance,
  saveStrategy,
  undoEntries,
} from './strategies'
import { findOpenEvents, strategyFlows, strategyIncome } from './strategyEvents'

const FETCHED = '2026-12-10T22:00:00.000Z'
const BILL = holdingAsset('tiger', 'STK:BILL')
const USD = cashAsset('tiger', 'USD', 'SEC')

const position = (symbol: string, quantity: number, price = 100, extra: Partial<BrokeragePosition> = {}) => ({
  id: `${symbol}_STK_tiger`,
  source: 'tiger',
  symbol,
  secType: 'STK' as const,
  currency: 'USD',
  quantity,
  avgCost: price,
  marketValue: quantity * price,
  updatedAt: FETCHED,
  ...extra,
})
const cash = (cashBalance: number, extra: Partial<BrokerageAccount> = {}): BrokerageAccount => ({
  id: 'tiger_USD_S',
  source: 'tiger',
  currency: 'USD',
  segType: 'SEC',
  cashBalance,
  updatedAt: FETCHED,
  ...extra,
})
const fill = (id: string, action: 'BUY' | 'SELL', quantity: number, executedAt: string, symbol = 'BILL') =>
  ({
    id: `tiger_${id}`,
    source: 'tiger',
    orderId: id,
    symbol,
    action,
    quantity,
    price: 100,
    currency: 'USD',
    commission: 0,
    secType: 'STK',
    executedAt,
  }) satisfies BrokerageTransaction
const entry = (id: string, amount: number, businessDate: string, extra: Partial<BrokerageFundDetail>) =>
  ({
    id: `tiger_fund_${id}`,
    source: 'tiger',
    rawType: 'Trade',
    classifiedType: 'TRADE',
    symbol: 'BILL',
    amount,
    currency: 'USD',
    businessDate,
    segType: 'SEC',
    ...extra,
  }) satisfies BrokerageFundDetail

/** What the broker reports now */
async function hold(positions: BrokeragePosition[], accounts: BrokerageAccount[]) {
  await db.brokeragePositions.clear()
  await db.brokerageAccounts.clear()
  await db.brokeragePositions.bulkAdd(positions)
  await db.brokerageAccounts.bulkAdd(accounts)
}

async function observe(date: string, quantity: number, balance: number) {
  await db.portfolioObservations.add({
    id: date,
    capturedAt: `${date}T22:00:00.000Z`,
    valuationDate: date,
    status: 'complete',
    syncRunIds: [],
    nav: {},
  })
  await db.portfolioObservationPositions.add({
    observationId: date,
    positionId: 'BILL_STK_tiger',
    source: 'tiger',
    securityKey: 'STK:BILL',
    currency: 'USD',
    quantity,
    navValue: quantity * 100,
  })
  await db.portfolioObservationCash.add({
    observationId: date,
    accountId: 'tiger_USD_S',
    source: 'tiger',
    segType: 'SEC',
    currency: 'USD',
    balance,
  })
}

/** The split now, after checking that it adds up to the portfolio total */
async function split(): Promise<PortfolioAllocation> {
  const [positions, accounts, { entries }] = await Promise.all([
    db.brokeragePositions.toArray(),
    db.brokerageAccounts.toArray(),
    loadStrategyData(db),
  ])
  const allocation = allocatePortfolio(snapshotNow(positions, accounts), entries)
  const total = valuePortfolio({ positions, accounts, currency: 'USD', fxRates: null, asOf: new Date() }).total
  const parts = allocation.values.flatMap(({ subtotals }) => subtotals.map((s) => s.positions + s.cash))
  expect(parts.reduce((sum, part) => sum + part, 0)).toBeCloseTo(total as number, 6)
  return allocation
}
const partsOf = ({ holdings }: PortfolioAllocation, symbol = 'BILL') => {
  const row = holdings.find((h) => h.symbol === symbol)
  return { ...Object.fromEntries((row?.parts ?? []).map((p) => [p.strategyId, p.units])), rest: row?.unassignedUnits }
}
const cashOf = ({ cash: rows }: PortfolioAllocation) => {
  const row = rows[0]
  const parts: Record<string, number> = {}
  for (const { strategyId, amount } of row.parts) parts[strategyId] = (parts[strategyId] ?? 0) + amount
  return { ...parts, rest: row.unassigned }
}

const events = async () => (await loadPortfolioEvents(db)).events
const eventOf = async (id: string) => (await events()).find((e) => e.id.endsWith(id)) as EffectiveEvent
const open = async () =>
  findOpenEvents(await events(), (await loadStrategyData(db)).entries, await split()).map((o) => ({
    id: o.event.id,
    units: o.unitsLeft,
    cash: o.cashLeft,
  }))
/** Saved a moment after the change before it, as when the user clicks */
const units = (quantity: number, to?: string, from?: string, date = '2026-12-10', asset: AssetRef = BILL) => {
  tick()
  return recordMove(db, {
    asset,
    measure: 'units',
    quantity,
    from: from ? { strategyId: from } : undefined,
    to: to ? { strategyId: to } : undefined,
    date,
  })
}
const money = (quantity: number, to: StrategyPlace) => {
  tick()
  return recordMove(db, { asset: USD, measure: 'amount', quantity, to, date: '2026-12-10' })
}
const lastGroup = async () => {
  const { entries } = await loadStrategyData(db)
  return entries.filter((e) => !e.deletedAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0].groupId
}

let a: string
let b: string

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T22:30:00.000Z') })
  await db.delete()
  await db.open()
  a = await saveStrategy(db, { name: 'Emergency' })
  vi.setSystemTime(Date.now() + 1000)
  b = await saveStrategy(db, { name: 'Taxes' })
  await hold([position('BILL', 100)], [cash(5000)])
})
afterEach(() => vi.useRealTimers())

const tick = (at?: string) => vi.setSystemTime(at ? new Date(at) : Date.now() + 1000)

describe('assigning', () => {
  it('splits one Treasury holding over two reserves, by units and by amount', async () => {
    await units(40, a)
    tick()
    await recordMove(db, { asset: BILL, measure: 'amount', quantity: 2500, to: { strategyId: b }, date: '2026-12-10' })
    const { holdings, values } = await split()
    expect(holdings[0]).toMatchObject({ unassignedUnits: 60, unassignedValue: 3500, state: 'ok' })
    expect(values.map((v) => [v.strategyId, v.subtotals[0].positions, v.subtotals[0].cash])).toEqual([
      [a, 4000, 0],
      [b, 2500, 0],
      [null, 3500, 5000],
    ])
    await expect(units(40, a)).rejects.toThrow(/not worth enough/)
    await expect(units(61, a)).rejects.toThrow(/more BILL than you held/)
    await units(35, a)

    // The price falls, so the fixed amount no longer fits
    await hold([position('BILL', 100, 90)], [cash(5000)])
    expect((await split()).holdings[0]).toMatchObject({ state: 'too_much_money', unassignedValue: -250 })
  })

  it('refuses more units or cash than there is, and accepts a full transfer', async () => {
    await expect(units(101, a)).rejects.toThrow(/more BILL than you held on 2026-12-10, which was 100 units/)
    await expect(money(5000.01, { strategyId: a })).rejects.toThrow(/up to 5000.00/)
    await units(100, a)
    await expect(units(1, b)).rejects.toThrow()
    await expect(units(101, b, a)).rejects.toThrow(/Emergency had only 100 of BILL/)
    tick()
    await units(100, b, a)
    expect(partsOf(await split())).toEqual({ [b]: 100, rest: 0 })
  })

  it('assigns a short option as short', async () => {
    const identifier = 'BILL  261218P00090000'
    const option = position('BILL', -2, 1, { id: 'opt', secType: 'OPT', identifier, marketValue: -150 })
    await hold([position('BILL', 100), option], [cash(5000)])
    const asset = holdingAsset('tiger', 'OPT:BILL', identifier)
    await units(1, a, undefined, '2026-12-10', asset)
    await expect(units(2, b, undefined, '2026-12-10', asset)).rejects.toThrow()
    const row = (await split()).holdings.find((h) => h.secType === 'OPT')
    expect(row).toMatchObject({ unassignedUnits: -1, unassignedValue: -75, state: 'ok' })
    expect(row?.parts).toEqual([{ strategyId: a, units: -1, amount: 0, value: -75 }])
  })

  it('checks a past date against what was held then, and against what came after', async () => {
    await observe('2026-12-01', 50, 5000)
    await observe('2026-12-08', 100, 5000)
    await expect(units(10, a, undefined, '2026-11-30')).rejects.toThrow(/earliest date you can use is 2026-12-01/)
    await expect(units(60, a, undefined, '2026-12-01')).rejects.toThrow(/which was 50 units/)
    await expect(units(1, a, undefined, '2026-12-11')).rejects.toThrow(/up to today/)
    await units(100, b)
    tick()
    // 50 were free then, but Taxes has all of them now
    await expect(units(50, a, undefined, '2026-12-01')).rejects.toThrow()
  })

  it('keeps past attribution when units move later, and corrects it when an entry is undone', async () => {
    await observe('2026-12-01', 100, 5000)
    await observe('2026-12-09', 100, 5000)
    await units(80, a, undefined, '2026-12-01')
    tick()
    await units(30, b, a, '2026-12-05')
    const at = async (id: string) => partsOf((await allocateObservation(db, id)) as PortfolioAllocation)
    expect(await at('2026-12-01')).toEqual({ [a]: 80, rest: 20 })
    expect(await at('2026-12-09')).toEqual({ [a]: 50, [b]: 30, rest: 20 })

    const moved = await lastGroup()
    const first = (await db.strategyEntries.toArray()).find((e) => e.date === '2026-12-01')?.groupId as string
    await expect(undoEntries(db, first)).rejects.toThrow(/later change builds on this one/)
    await undoEntries(db, moved)
    expect(await at('2026-12-09')).toEqual({ [a]: 80, rest: 20 })
    expect((await db.strategyEntries.toArray()).find((e) => e.groupId === moved)?.deletedAt).toBeTruthy()
  })

  it('does not let an undo assign the same units twice', async () => {
    await units(100, a)
    tick()
    await units(100, undefined, a)
    const release = await lastGroup()
    tick()
    await units(100, b)
    await expect(undoEntries(db, release)).rejects.toThrow()
  })
})

describe('cash', () => {
  const rowOf = async () => (await split()).cash[0]

  it('counts overlapping reasons once', async () => {
    await hold([], [cash(5000, { lockedCash: 800, availableCash: 4200 })])
    await money(1000, { strategyId: a, holds: ['protected', 'encumbered'], heldByBroker: true })
    await money(500, { strategyId: a, holds: ['pending'] })
    await money(700, { strategyId: b })
    expect(await rowOf()).toMatchObject({
      assigned: 2200,
      protected: 1000,
      encumbered: 1000,
      pending: 500,
      earmarked: 700,
      otherBrokerHeld: 0,
      unassigned: 2800,
      available: 2800,
    })
  })

  it('takes off what only the broker holds, and never offers borrowed money', async () => {
    await hold([], [cash(5000, { lockedCash: 800, availableCash: 20000 })])
    await money(1000, { strategyId: a })
    expect(await rowOf()).toMatchObject({ unassigned: 4000, otherBrokerHeld: 800, available: 3200 })
    await hold([], [cash(5000, { availableCash: 1500 })])
    expect(await rowOf()).toMatchObject({ available: 500 })
    await hold([], [cash(-300)])
    expect(await rowOf()).toMatchObject({ available: 0, state: 'too_much_money', unassigned: -1300 })
  })

  it.each([
    ['segments', undefined, 'SEC'],
    ['an overall balance', 'SEC', undefined],
  ])('withholds available cash when the broker switches to %s, until the user reassigns it', async (_, old, now) => {
    const overall = cash(5000, { id: 'tiger_USD', segType: undefined })
    const parts = [cash(4500), cash(500, { id: 'tiger_USD_C', segType: 'FUT' })]
    const rows = (segment?: string) => (segment ? parts : [overall])
    await hold([], rows(old))
    const place: StrategyPlace = { strategyId: a, holds: ['protected'] }
    const move = (asset: AssetRef, from?: StrategyPlace, to?: StrategyPlace) => {
      tick()
      return recordMove(db, { asset, measure: 'amount', quantity: 1000, from, to, date: '2026-12-10' })
    }
    await move(cashAsset('tiger', 'USD', old), undefined, place)
    expect((await split()).cash.reduce((sum, row) => sum + (row.available ?? 0), 0)).toBe(4000)

    await hold([], now ? [overall, ...parts] : rows(now))
    const changed = (await split()).cash
    expect(changed.at(-1)).toMatchObject({ state: 'account_changed', assigned: 1000, available: 0 })
    for (const row of changed.slice(0, -1)) expect(row).toMatchObject({ state: 'unclear', available: undefined })

    await move(cashAsset('tiger', 'USD', old), place)
    await move(cashAsset('tiger', 'USD', now), undefined, place)
    const settled = (await split()).cash
    expect(settled.map((row) => row.state)).toEqual(settled.map(() => 'ok'))
    expect(settled.reduce((sum, row) => sum + (row.available ?? 0), 0)).toBe(4000)
  })

  it('treats an unreported balance as unknown', async () => {
    await money(1000, { strategyId: a })
    await hold([], [cash(0, { cashBalance: undefined })])
    const { entries } = await loadStrategyData(db)
    const { cash: rows, values } = allocatePortfolio(snapshotNow([], await db.brokerageAccounts.toArray()), entries)
    expect(rows[0]).toMatchObject({ state: 'unknown', available: undefined, unassigned: undefined })
    expect(values.at(-1)).toMatchObject({ strategyId: null, complete: false })
  })

  it('keeps outside balances apart from the portfolio', async () => {
    const before = await rowOf()
    await saveOutsideBalance(db, { strategyId: a, name: 'Savings', currency: 'sgd', amount: 900, asOf: '2026-12-01' })
    const { accountId } = (await loadStrategyData(db)).outside[0]
    const next = { strategyId: a, name: 'Savings', currency: 'SGD', amount: 950, asOf: '2026-12-09' }
    await saveOutsideBalance(db, { ...next, accountId })
    const { outside } = await loadStrategyData(db)
    expect(outsideBalancesAt(outside, '2026-12-05').map((o) => o.amount)).toEqual([900])
    expect(outsideBalancesAt(outside, '2026-12-10').map((o) => o.amount)).toEqual([950])
    expect(await rowOf()).toEqual(before)
  })
})

describe('events', () => {
  it('asks who sold, then lets the sale pay for another strategy', async () => {
    await units(60, a)
    await units(40, b)
    tick('2026-12-11T22:00:00.000Z')
    await db.brokerageTransactions.add(fill('s1', 'SELL', 30, '2026-12-11T15:00:00.000Z'))
    await db.brokerageFundDetails.add(entry('s1', 3000, '2026-12-11', { action: 'SELL' }))
    await refreshPortfolioEvents(db)
    await hold([position('BILL', 70)], [cash(8000)])

    expect((await split()).holdings[0]).toMatchObject({ state: 'too_many_units', unassignedUnits: -30 })
    expect(await open()).toEqual([{ id: 'trade:tiger_s1', units: -30, cash: 3000 }])

    await assignEvent(db, await eventOf('s1'), { strategyId: a, cash: { strategyId: b } })
    const after = await split()
    expect(partsOf(after)).toEqual({ [a]: 30, [b]: 40, rest: 0 })
    expect(cashOf(after)).toEqual({ [b]: 3000, rest: 5000 })
    expect(await open()).toEqual([])
    const flows = strategyFlows((await loadStrategyData(db)).entries).filter((f) => f.entry.event)
    expect(flows.map((f) => [f.strategyId, f.scope, f.amount])).toEqual([
      [a, 'internal', -3000],
      [b, 'internal', 3000],
    ])

    await undoEntries(db, flows[0].entry.groupId)
    expect(await open()).toHaveLength(1)
  })

  it('follows an order that is filled in parts and then cancelled', async () => {
    await units(100, a)
    await money(1000, { strategyId: a, holds: ['pending'] })
    tick('2026-12-11T22:00:00.000Z')
    const pending: StrategyPlace = { strategyId: a, holds: ['pending'] }
    await db.brokerageTransactions.add(fill('p1', 'BUY', 2, '2026-12-11T15:00:00.000Z'))
    await refreshPortfolioEvents(db)
    await hold([position('BILL', 102)], [cash(4800)])
    await assignEvent(db, await eventOf('p1'), { strategyId: a, cash: pending })
    expect(await open()).toEqual([])

    // The broker reports the same order again with more units
    await db.brokerageTransactions.put(fill('p1', 'BUY', 6, '2026-12-11T15:00:00.000Z'))
    await db.settings.clear()
    await refreshPortfolioEvents(db)
    await hold([position('BILL', 106)], [cash(4400)])
    expect(await open()).toEqual([{ id: 'trade:tiger_p1', units: 4, cash: -400 }])
    tick()
    await assignEvent(db, await eventOf('p1'), { strategyId: a, cash: pending })
    expect(partsOf(await split())).toEqual({ [a]: 106, rest: 0 })
    expect((await split()).cash[0]).toMatchObject({ pending: 400, earmarked: 0, unassigned: 4000 })

    // The rest is cancelled, so its cash is no longer pending
    tick()
    await recordMove(db, { asset: USD, measure: 'amount', quantity: 400, from: pending, date: '2026-12-11' })
    expect((await split()).cash[0]).toMatchObject({ pending: 0, assigned: 0, unassigned: 4400, available: 4400 })
  })

  it('shares one purchase, taking the cash from what is unassigned', async () => {
    await units(100, a)
    tick('2026-12-11T22:00:00.000Z')
    await db.brokerageTransactions.add(fill('b1', 'BUY', 9, '2026-12-11T15:00:00.000Z'))
    await refreshPortfolioEvents(db)
    await hold([position('BILL', 109)], [cash(4100)])
    await assignEvent(db, await eventOf('b1'), { strategyId: a, units: 4, cash: null })
    expect(await open()).toEqual([{ id: 'trade:tiger_b1', units: 5, cash: -500 }])
    await expect(assignEvent(db, await eventOf('b1'), { strategyId: b, units: 6, cash: null })).rejects.toThrow(
      /up to 5/
    )
    await leaveEventUnassigned(db, await eventOf('b1'))
    expect(await open()).toEqual([])
    const after = await split()
    expect(partsOf(after)).toEqual({ [a]: 104, rest: 5 })
    expect(cashOf(after)).toEqual({ rest: 4100 })
  })

  it('counts cash from each day it was booked', async () => {
    await units(100, a)
    await money(2000, { strategyId: a })
    tick('2026-12-12T22:00:00.000Z')
    await db.brokerageTransactions.add({ ...fill('m1', 'BUY', 10, '2026-12-11T15:00:00.000Z'), commission: 2 })
    await db.brokerageFundDetails.bulkAdd([
      entry('m1', -300, '2026-12-11', { action: 'BUY' }),
      entry('m2', -702, '2026-12-12', { action: 'BUY' }),
    ])
    await refreshPortfolioEvents(db)
    await observe('2026-12-11', 110, 4700)
    await hold([position('BILL', 110)], [cash(3998)])
    const event = await eventOf('m1')
    expect(event.cashMoves).toHaveLength(2)

    // In two steps, so that the second has to find what is left of each day
    await assignEvent(db, event, { strategyId: a, units: 4, cash: { strategyId: a } })
    tick()
    await assignEvent(db, await eventOf('m1'), { strategyId: b, cash: null })
    expect(await open()).toEqual([])
    const spent = (await loadStrategyData(db)).entries
      .filter((e) => e.kind === 'event' && e.asset.kind === 'cash')
      .map((e) => [e.date, e.to?.strategyId, e.quantity])
    expect(spent).toHaveLength(4)
    expect(spent).toEqual(
      expect.arrayContaining([
        ['2026-12-11', a, -120],
        ['2026-12-12', a, -280.8],
        ['2026-12-11', b, -180],
        ['2026-12-12', b, -421.2],
      ])
    )
    const then = (await allocateObservation(db, '2026-12-11')) as PortfolioAllocation
    expect(cashOf(then)).toEqual({ [a]: 1880, rest: 2820 })
    expect(cashOf(await split())).toEqual({ [a]: 1599.2, rest: 2398.8 })
  })

  it('records dividends that stay and dividends that are paid out', async () => {
    await units(100, a)
    tick('2026-12-15T22:00:00.000Z')
    const dividend = { rawType: 'Dividend', classifiedType: 'DIVIDEND' as const }
    await db.brokerageFundDetails.bulkAdd([
      entry('d1', 50, '2026-12-14', dividend),
      entry('d2', 20, '2026-12-15', dividend),
      entry('t2', -6, '2026-12-15', { rawType: 'Dividend Tax', classifiedType: 'DIVIDEND_TAX' }),
    ])
    await refreshPortfolioEvents(db)
    await hold([position('BILL', 100)], [cash(5064)])
    expect((await open()).map((o) => o.cash)).toEqual([50, 20, -6])
    await assignEvent(db, await eventOf('d1'), { strategyId: a, cash: { strategyId: a } })
    await assignEvent(db, await eventOf('d2'), { strategyId: a, cash: null })
    await assignEvent(db, await eventOf('t2'), { strategyId: a, cash: null })
    expect(strategyIncome((await loadStrategyData(db)).entries)).toEqual([
      { strategyId: a, currency: 'USD', received: 64, paidOut: 14, retained: 50 },
    ])
    expect(cashOf(await split())).toEqual({ [a]: 50, rest: 5014 })
  })

  it('leaves an option assignment open instead of guessing', async () => {
    const identifier = 'BILL  261218P00100000'
    const asset = holdingAsset('tiger', 'OPT:BILL', identifier)
    await db.brokerageTransactions.add({
      ...fill('o1', 'SELL', 1, '2026-12-01T15:00:00.000Z'),
      secType: 'OPT',
      identifier,
      price: 1,
    })
    const option = position('BILL', -1, 1, { id: 'opt', secType: 'OPT', identifier, marketValue: -100 })
    await hold([option], [cash(15000)])
    await units(1, a, undefined, '2026-12-10', asset)
    tick('2026-12-18T23:00:00.000Z')
    await db.brokerageTransactions.add(fill('shares', 'BUY', 100, '2026-12-18T21:00:00.000Z'))
    await db.brokerageFundDetails.add(
      entry('as', 0, '2026-12-18', { rawType: 'Option Assignment', classifiedType: 'UNKNOWN' })
    )
    await refreshPortfolioEvents(db)
    await hold([position('BILL', 100)], [cash(5000)])

    const allocation = await split()
    expect(allocation.holdings.find((h) => h.asset.kind === 'holding' && h.asset.identifier)).toMatchObject({
      state: 'too_many_units',
      quantity: 0,
      unassignedUnits: 1,
    })
    expect(partsOf({ ...allocation, holdings: allocation.holdings.filter((h) => h.quantity === 100) })).toEqual({
      rest: 100,
    })
    // The shares come with the option, although no strategy held any before
    expect((await open()).map((o) => o.units).sort()).toEqual([1, 100])
    for (const { id } of await open()) await assignEvent(db, await eventOf(id), { strategyId: a, cash: null })
    const after = await split()
    expect(after.holdings.map((h) => [h.parts[0].units, h.state])).toEqual([[100, 'ok']])
  })

  it('still finds the event after a Full Sync renumbered it', async () => {
    await units(100, a)
    tick('2026-12-11T22:00:00.000Z')
    await db.brokerageTransactions.add(fill('old', 'SELL', 10, '2026-12-11T15:00:00.000Z'))
    await refreshPortfolioEvents(db)
    await hold([position('BILL', 90)], [cash(6000)])
    await assignEvent(db, await eventOf('old'), { strategyId: a, cash: null })
    await db.brokerageTransactions.clear()
    await db.brokerageTransactions.add(fill('new', 'SELL', 10, '2026-12-11T15:00:00.000Z'))
    await db.settings.clear()
    await refreshPortfolioEvents(db)
    expect(await open()).toEqual([])
  })

  it('allows assigning earlier holdings that were sold since', async () => {
    await observe('2026-12-01', 100, 5000)
    await db.brokerageTransactions.add(fill('gone', 'SELL', 100, '2026-12-05T15:00:00.000Z'))
    await refreshPortfolioEvents(db)
    await hold([], [cash(15000)])
    await units(100, a, undefined, '2026-12-01')
    expect(await open()).toEqual([{ id: 'trade:tiger_gone', units: -100, cash: 10000 }])
    await assignEvent(db, await eventOf('gone'), { strategyId: a, cash: { strategyId: a } })
    expect(cashOf(await split())).toEqual({ [a]: 10000, rest: 5000 })
  })
})

describe('splits and closing', () => {
  it('multiplies the units of every strategy', async () => {
    await units(60, a)
    await units(20, b)
    tick()
    await expect(recordSplit(db, { asset: BILL, newUnits: 2, oldUnits: 1, date: '2026-12-10' })).rejects.toThrow()
    await hold([position('BILL', 200, 50)], [cash(5000)])
    await recordSplit(db, { asset: BILL, newUnits: 2, oldUnits: 1, date: '2026-12-10' })
    expect(partsOf(await split())).toEqual({ [a]: 120, [b]: 40, rest: 40 })
  })

  it('returns everything when a strategy is closed, and can undo that', async () => {
    await units(60, a)
    await money(100, { strategyId: a, holds: ['protected'] })
    tick()
    await closeStrategy(db, a)
    expect(partsOf(await split())).toEqual({ rest: 100 })
    await expect(units(1, a)).rejects.toThrow(/Emergency is closed/)
    await undoEntries(db, await lastGroup())
    expect(partsOf(await split())).toEqual({ [a]: 60, rest: 40 })
    expect((await db.strategies.get(a))?.closedOn).toBeUndefined()
  })
})
