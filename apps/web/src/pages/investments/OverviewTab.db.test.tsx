import 'fake-indexeddb/auto'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { db } from '../../lib/db/db'
import type { DbPortfolioObservation } from '../../lib/db/portfolioHistory'
import { OverviewTab } from './OverviewTab'

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)

const observed = (date: string, usd: number, extra: Partial<DbPortfolioObservation> = {}): DbPortfolioObservation => ({
  id: `observation:${date}`,
  capturedAt: `${date}T22:00:00.000Z`,
  valuationDate: date,
  status: 'complete',
  provisional: false,
  syncRunIds: [],
  nav: { USD: usd, SGD: usd * 1.3 },
  ...extra,
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T16:00:00.000Z') })
  await db.delete()
  await db.open()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const show = (preferredCurrency: 'SGD' | 'USD', sgd = 1.3) =>
  render(<OverviewTab preferredCurrency={preferredCurrency} fxRates={{ SGD: sgd }} />)

it('calculates the return from recorded totals, whatever the rate is today', async () => {
  await db.portfolioObservations.bulkAdd([
    { id: 'legacy:2026-12-17', valuationDate: '2026-12-17', status: 'legacy', syncRunIds: [], nav: { SGD: 9999 } },
    observed('2026-12-18', 1000),
    observed('2026-12-22', 1100),
  ])
  show('SGD', 5)
  expect(await screen.findByText('+10.00%')).toBeInTheDocument()
  expect(screen.getByText('+SGD 130.00')).toBeInTheDocument()
  expect(screen.getByText(/No complete snapshot for 1 trading day \(2026-12-21\)/)).toBeInTheDocument()
  expect(screen.getByText(/Points up to 2026-12-17 are daily totals from an older version/)).not.toHaveTextContent(
    "today's exchange rate"
  )
})

it('says when an older total has to use the rate of today', async () => {
  await db.portfolioObservations.add({
    id: 'legacy:2026-12-17',
    valuationDate: '2026-12-17',
    status: 'legacy',
    syncRunIds: [],
    nav: { SGD: 9999 },
  })
  show('USD')
  expect(await screen.findByText(/shown at today's exchange rate/)).toBeInTheDocument()
})

it('explains why the latest snapshot is incomplete', async () => {
  await db.portfolioObservations.add(
    observed('2026-12-22', 1, {
      status: 'partial',
      issues: [{ kind: 'sync_failed', source: 'tiger', categories: ['positions'] }],
    })
  )
  show('SGD')
  expect(await screen.findByText(/The last Tiger sync did not finish/)).toBeInTheDocument()
})

it('no longer records anything by being shown', async () => {
  await db.brokerageAccounts.add({
    id: 'tiger_USD',
    source: 'tiger',
    currency: 'USD',
    cashBalance: 5,
    updatedAt: '2026-12-23T22:00:00.000Z',
  })
  show('USD')
  expect(await screen.findByText('Cash: USD 5.00')).toBeInTheDocument()
  expect(await db.portfolioSnapshots.count()).toBe(0)
  expect(await db.portfolioObservations.count()).toBe(0)
})

it('lists which broker holds the cash, and in which currency', async () => {
  const updatedAt = '2026-12-23T12:00:00.000Z'
  await db.brokerageAccounts.bulkAdd([
    { id: 'tiger_USD_SEC', source: 'tiger', currency: 'USD', segType: 'SEC', cashBalance: 1000, updatedAt },
    { id: 'tiger_USD_FUND', source: 'tiger', currency: 'USD', segType: 'FUND', cashBalance: 0, updatedAt },
    { id: 'tiger_HKD_SEC', source: 'tiger', currency: 'HKD', segType: 'SEC', cashBalance: 80, updatedAt },
    { id: 'cdc_USD', source: 'cdc', currency: 'USD', cashBalance: 200, updatedAt },
  ])
  show('SGD')
  const list = await screen.findByLabelText('Where the cash is held')
  const texts = (selector: string) => [...list.querySelectorAll(selector)].map((node) => node.textContent)
  expect(screen.getByText('Cash: SGD 1,560.00')).toBeInTheDocument()
  expect(texts('dt')).toEqual(['Crypto.com Exchange', 'Tiger', 'Tiger'])
  expect(texts('dd')).toEqual(['USD 200.00= SGD 260.00', 'HKD 80.00not included', 'USD 1,000.00= SGD 1,300.00'])

  await db.brokerageAccounts.update('tiger_USD_FUND', { cashBalance: 50 })
  expect(await screen.findByText('Tiger fund account')).toBeInTheDocument()
  expect(screen.getAllByText('Tiger securities account')).toHaveLength(2)
})

it('shows money invested in funds apart from the cash', async () => {
  const row = { source: 'tiger' as const, currency: 'USD', updatedAt: '2026-12-23T12:00:00.000Z' }
  await db.brokerageAccounts.add({ ...row, id: 'tiger_USD_SEC', segType: 'SEC', cashBalance: 1000 })
  await db.brokeragePositions.add({
    ...row,
    id: 'DEMO_FUND_tiger',
    symbol: 'DEMO',
    secType: 'FUND',
    quantity: 50,
    avgCost: 100,
    marketValue: 5000,
  })
  show('USD')
  expect(await screen.findByLabelText('Invested in funds')).toHaveTextContent('TigerUSD 5,000.00')
  expect(screen.getByLabelText('Where the cash is held')).toHaveTextContent('TigerUSD 1,000.00')
  expect(screen.getByText('USD 6,000.00')).toBeInTheDocument()
  expect(screen.getByText('Cash: USD 1,000.00')).toBeInTheDocument()
})
