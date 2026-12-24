import 'fake-indexeddb/auto'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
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

it('shows what the events do not explain between two snapshots', async () => {
  for (const [id, day, balance] of [
    ['a', '2026-06-09', 100],
    ['b', '2026-06-12', 110],
  ] as const) {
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
  render(<Page />)
  await waitFor(() => expect(screen.getByText('Unexplained')).toBeTruthy())
  const cells = [...screen.getByText('Unexplained').parentElement!.children].map((c) => c.textContent)
  expect(cells).toEqual(['Tiger USD cash (SEC)', '100.00 USD', '12.50 USD', '110.00 USD', '−2.50 USD', 'Unexplained'])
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
