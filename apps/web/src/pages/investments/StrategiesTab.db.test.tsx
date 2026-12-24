import 'fake-indexeddb/auto'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLiveQuery } from 'dexie-react-hooks'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { db } from '../../lib/db/db'
import { loadPortfolioEvents, refreshPortfolioEvents } from '../../lib/investments/events/portfolioEvents'
import { StrategiesTab } from './StrategiesTab'
import { useStrategies } from './useStrategies'

function Page() {
  const portfolio = useLiveQuery(() => loadPortfolioEvents(db), [])
  return <StrategiesTab overview={useStrategies(portfolio?.events)} preferredCurrency="USD" fxRates={{ SGD: 1.3 }} />
}

const NOW = '2026-12-10T22:30:00.000Z'
const holding = (quantity: number) => ({
  id: 'BILL_STK_tiger',
  source: 'tiger',
  symbol: 'BILL',
  secType: 'STK' as const,
  currency: 'USD',
  quantity,
  avgCost: 100,
  marketValue: quantity * 100,
  updatedAt: NOW,
})
const cash = (cashBalance: number) => ({
  id: 'tiger_USD_S',
  source: 'tiger',
  currency: 'USD',
  segType: 'SEC',
  cashBalance,
  updatedAt: NOW,
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) })
  await db.delete()
  await db.open()
  await db.brokeragePositions.add(holding(100))
  await db.brokerageAccounts.add(cash(5000))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const cells = (label: string) =>
  within(screen.getByText(label).closest('tr') as HTMLElement)
    .getAllByRole('cell')
    .slice(1, 4)
    .map((c) => c.textContent)

it('creates a strategy, assigns to it, and asks about a later sale', async () => {
  const user = userEvent.setup()
  render(<Page />)
  await user.click(await screen.findByText('New strategy'))
  await user.type(screen.getByLabelText('Name'), 'Taxes')
  await user.click(screen.getByText('Save'))
  expect(await screen.findByText('Whole portfolio')).toBeInTheDocument()

  await user.click(screen.getByLabelText('Move BILL'))
  await user.selectOptions(screen.getByLabelText('To'), 'Taxes')
  await user.type(screen.getByLabelText('Units'), '101')
  await user.click(screen.getByText('Save'))
  expect(await screen.findByRole('alert')).toHaveTextContent('more BILL than you held')
  await user.clear(screen.getByLabelText('Units'))
  await user.type(screen.getByLabelText('Units'), '60')
  await user.click(screen.getByText('Save'))
  expect(await screen.findByText('60 BILL: Unassigned to Taxes')).toBeInTheDocument()
  const row = screen.getAllByText('Taxes').find((element) => element.closest('tr')) as HTMLElement
  expect(row.closest('tr')).toHaveTextContent('6,000.00 USD')
  expect(cells('Whole portfolio')).toEqual(['10,000.00 USD', '5,000.00 USD', '15,000.00 USD'])

  vi.setSystemTime('2026-12-11T22:00:00.000Z')
  await db.brokerageTransactions.add({
    id: 'tiger_1',
    source: 'tiger',
    orderId: '1',
    symbol: 'BILL',
    action: 'SELL',
    quantity: 50,
    price: 100,
    currency: 'USD',
    commission: 0,
    secType: 'STK',
    executedAt: '2026-12-11T15:00:00.000Z',
  })
  await refreshPortfolioEvents(db)
  await db.brokeragePositions.put(holding(50))
  await db.brokerageAccounts.put(cash(10000))

  expect(await screen.findByText('Trades and payments to assign (1)')).toBeInTheDocument()
  expect(screen.getByText(/More units are assigned than you hold/)).toBeInTheDocument()
  await user.click(screen.getByText('Assign to a strategy'))
  await user.selectOptions(screen.getByLabelText('Strategy'), 'Taxes')
  await user.click(screen.getByText('Save'))
  expect(await screen.findByText('Trades and payments to assign (0)')).toBeInTheDocument()
  expect(cells('Whole portfolio')).toEqual(['5,000.00 USD', '10,000.00 USD', '15,000.00 USD'])
  expect(
    (await db.strategyEntries.toArray()).filter((e) => e.event).map((e) => [e.quantity, e.to?.strategyId])
  ).toEqual(
    expect.arrayContaining([
      [-50, expect.any(String)],
      [5000, expect.any(String)],
    ])
  )
})
