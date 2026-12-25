import 'fake-indexeddb/auto'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLiveQuery } from 'dexie-react-hooks'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { db } from '../../lib/db/db'
import { loadPortfolioEvents, refreshPortfolioEvents } from '../../lib/investments/events/portfolioEvents'
import { ReviewTab } from './ReviewTab'

const Page = () => <ReviewTab portfolio={useLiveQuery(() => loadPortfolioEvents(db), [])} />

const cash = (id: string, amount: number, businessDate: string, extra: object = {}) => ({
  id: `tiger_fund_${id}`,
  source: 'tiger',
  rawType: 'Mystery',
  classifiedType: 'UNKNOWN' as const,
  amount,
  currency: 'USD',
  businessDate,
  segType: 'SEC',
  ...extra,
})

beforeEach(async () => {
  await db.delete()
  await db.open()
  await db.brokerageFundDetails.bulkAdd([cash('1', 12.5, '2026-06-10')])
  await refreshPortfolioEvents(db)
})
afterEach(cleanup)

it('lets the user classify an entry and undo it', async () => {
  const user = userEvent.setup()
  render(<Page />)
  expect(await screen.findByText('To review (1)')).toBeTruthy()
  expect(await screen.findByText(/two complete portfolio snapshots/)).toBeTruthy()

  await user.click(screen.getByText('Edit'))
  await user.selectOptions(screen.getByLabelText('Type'), 'Rebate')
  await user.click(screen.getByText('Save'))
  expect(await screen.findByText('Nothing needs your attention.')).toBeTruthy()
  expect((await loadPortfolioEvents(db)).events[0].type).toBe('REBATE')

  await user.click(screen.getByText('Answered (1)'))
  await user.click(await screen.findByText('Undo'))
  expect(await screen.findByText('To review (1)')).toBeTruthy()
  expect(await db.portfolioEventOverrides.count()).toBe(0)
})

async function addSnapshots(...snapshots: Array<[id: string, day: string, balance: number]>) {
  for (const [id, day, balance] of snapshots) {
    await db.portfolioObservations.add({
      id,
      capturedAt: `${day}T22:00:00.000Z`,
      valuationDate: day,
      status: 'complete',
      provisional: false,
      syncRunIds: [],
      nav: {},
    })
    await db.portfolioObservationCash.add({
      observationId: id,
      accountId: 'tiger_USD_S',
      source: 'tiger',
      segType: 'SEC',
      currency: 'USD',
      balance,
    })
  }
}

it('shows what the events do not explain between two snapshots', async () => {
  await addSnapshots(['a', '2026-06-09', 100], ['b', '2026-06-12', 110])
  render(<Page />)
  const table = await screen.findByRole('table')
  const cells = [...within(table).getByText('Unexplained').parentElement!.children].map((c) => c.textContent)
  expect(cells).toEqual(['Tiger USD cash (SEC)', '100.00 USD', '12.50 USD', '110.00 USD', '−2.50 USD', 'Unexplained'])
  expect(screen.getByText('Tiger USD cash (SEC): 2.50 USD less than expected')).toBeTruthy()
})

it('settles a whole group of equal questions at once, and undoes it at once', async () => {
  await db.brokerageFundDetails.bulkAdd([
    cash('2', 3, '2026-06-11'),
    cash('3', 4, '2026-06-12'),
    cash('4', 5, '2026-06-12', { rawType: 'Riddle' }),
  ])
  await db.settings.clear()
  await refreshPortfolioEvents(db)
  const types = async () => (await loadPortfolioEvents(db)).events.map((e) => e.type).sort()

  const user = userEvent.setup()
  render(<Page />)
  expect(await screen.findByText('To review (2)')).toBeTruthy()
  expect(screen.getByText('3 events')).toBeTruthy()
  await user.selectOptions(screen.getByLabelText('Type for all'), 'Rebate')
  await user.click(screen.getByText('Set for all 3'))
  expect(await screen.findByText('To review (1)')).toBeTruthy()
  expect(await types()).toEqual(['REBATE', 'REBATE', 'REBATE', 'UNKNOWN'])

  await user.click(screen.getByText('Answered (1)'))
  await user.click(await screen.findByText('Undo all 3'))
  expect(await screen.findByText('To review (2)')).toBeTruthy()
  expect(await types()).toEqual(['UNKNOWN', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN'])
})

it('explains a trade whose cash does not add up, and joins it on request', async () => {
  const sale = (id: string, symbol: string) => ({
    id: `tiger_${id}`,
    source: 'tiger',
    orderId: id,
    symbol,
    action: 'SELL' as const,
    quantity: 10,
    price: 100,
    currency: 'USD',
    commission: 2,
    secType: 'STK' as const,
    executedAt: '2026-06-10T15:00:00.000Z',
  })
  const part = (id: string, amount: number, symbol: string) =>
    cash(id, amount, '2026-06-10', { rawType: 'Trade', classifiedType: 'TRADE', action: 'SELL', symbol })
  await db.brokerageFundDetails.clear()
  await db.brokerageTransactions.bulkAdd([sale('1', 'AAA'), sale('2', 'BBB')])
  await db.brokerageFundDetails.bulkAdd([part('a', 400, 'AAA'), part('b', 300, 'AAA'), part('c', 500, 'BBB')])
  await db.settings.clear()
  await refreshPortfolioEvents(db)

  const user = userEvent.setup()
  render(<Page />)
  // Both trades are open at once, and there is no answer for all of them.
  expect(await screen.findByText('2 events')).toBeTruthy()
  expect(screen.queryByText(/^All look right|^Count each/)).toBeNull()
  expect(screen.getAllByText('Yes, same trade')).toHaveLength(2)

  const card = screen.getByText('Sold 10 AAA at 100 USD').closest('li')!
  const rows = [...card.querySelectorAll('tr')].map((row) => [...row.children].map((c) => c.textContent))
  expect(rows).toEqual([
    ['The trade', '2026-06-10', 'Sold 10 AAA at 100 USD', 'should be about 1,000.00 USD'],
    ['Cash entry', '2026-06-10', 'Trade SELL AAA', '400.00 USD'],
    ['Cash entry', '2026-06-10', 'Trade SELL AAA', '300.00 USD'],
    ['Cash not found', '300.00 USD'],
  ])
  expect(card.textContent).toContain('Counts one sale with 700.00 USD. Your totals stay as they are now.')
  expect(card.textContent).toContain(
    'Keeps 700.00 USD and also counts about 998.00 USD for this trade, unless another entry may fit it.'
  )

  const total = async () =>
    (await loadPortfolioEvents(db)).events.reduce((sum, event) => sum + (event.netAmount ?? 0), 0)
  expect(await total()).toBe(1200)
  await user.click(within(card).getByText('Yes, same trade'))
  await waitFor(() => expect(screen.getAllByText('Yes, same trade')).toHaveLength(1))
  expect(await total()).toBe(1200)
  await user.click(screen.getByText('No, separate'))
  expect(await screen.findByText('Nothing needs your attention.')).toBeTruthy()
  expect(await total()).toBe(2198)
})

it('keeps an older difference in view and explains one that was only timing', async () => {
  // 40 left before the 8th. The entry of the 10th was already in the balance of the 9th.
  await addSnapshots(
    ['a', '2026-06-05', 140],
    ['b', '2026-06-08', 100],
    ['c', '2026-06-09', 112.5],
    ['d', '2026-06-11', 112.5]
  )
  const user = userEvent.setup()
  render(<Page />)
  expect(await screen.findByText('Tiger USD cash (SEC): 40.00 USD less than expected')).toBeTruthy()
  expect(screen.getByText('Timing, confirmed')).toBeTruthy()
  expect(screen.queryByText(/12\.50 USD more than expected/)).toBeNull()

  await user.click(screen.getByText('Show 1 explained by timing'))
  expect(screen.getByText('Tiger USD cash (SEC): 12.50 USD more than expected')).toBeTruthy()
  expect(screen.getByText(/last matched on 2026-06-08, matched again on 2026-06-11/)).toBeTruthy()
})
