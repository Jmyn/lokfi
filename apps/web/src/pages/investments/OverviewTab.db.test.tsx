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
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T23:00:00.000Z') })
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
  expect(await screen.findByText('USD 5.00')).toBeInTheDocument()
  expect(await db.portfolioSnapshots.count()).toBe(0)
  expect(await db.portfolioObservations.count()).toBe(0)
})
