import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { type ReactElement, cloneElement } from 'react'
import { expect, it, vi } from 'vitest'
import { fmt, formatMonth } from '../../../lib/format'
import { MonthlyTrendChart } from './MonthlyTrendChart'
import { SpendingHeatmap } from './SpendingHeatmap'

const finances = vi.hoisted(() => ({
  filters: { dateFrom: '2026-01-01', dateTo: '2026-12-25' },
  categories: [{ id: 'food', name: 'Dining', color: '#ffaa00' }],
  transactions: Array.from({ length: 12 }, (_, i) => ({
    date: `2026-${String(i + 1).padStart(2, '0')}-01`,
    transactionValue: -100 - i,
    category: i === 0 ? 'food' : undefined,
  })),
}))
const { filters } = finances
vi.mock('../FinancesContext', () => ({ useFinances: () => finances }))

// jsdom has no layout engine, so give the real chart a fixed viewport.
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({ children }: { children: ReactElement<{ width: number; height: number }> }) =>
    cloneElement(children, { width: 900, height: 280 }),
}))

it('anchors a To-only heatmap to the historical end date and includes that day', () => {
  const original = { ...finances }
  try {
    finances.filters = { dateFrom: '', dateTo: '2020-08-31' }
    finances.transactions = [{ date: '2020-08-31', transactionValue: -45, category: 'food' }]
    const { container } = render(<SpendingHeatmap />)
    const cells = container.querySelectorAll('svg rect')
    expect(cells.length).toBeGreaterThan(180)
    expect(cells.length).toBeLessThan(192)
    fireEvent.mouseEnter(cells[cells.length - 1]!)
    expect(screen.getByText('2020-08-31')).toBeTruthy()
    expect(screen.getByText(fmt.format(45))).toBeTruthy()
  } finally {
    Object.assign(finances, original)
  }
})

it('distinguishes no matching transactions from reversed dates without drawing a bar', () => {
  const original = { ...finances }
  try {
    finances.transactions = []
    finances.filters = { dateFrom: '2026-12-01', dateTo: '' }
    const { container, rerender } = render(<MonthlyTrendChart />)
    expect(screen.getByText(/No transactions match/)).toBeVisible()
    expect(screen.queryByText(/120 months/)).toBeNull()
    finances.filters = { dateFrom: '2026-12-25', dateTo: '2026-12-01' }
    rerender(<MonthlyTrendChart />)
    expect(screen.getByText(/start date on or before/)).toBeVisible()
    expect(container.querySelector('svg')).toBeNull()
  } finally {
    Object.assign(finances, original)
  }
})

it('shows zero spending on hover with income only', () => {
  const original = finances.transactions
  try {
    finances.transactions = [{ date: '2026-01-02', transactionValue: 1500, category: 'income' }]
    const { container } = render(<MonthlyTrendChart />)
    fireEvent.mouseMove(container.querySelector('.recharts-wrapper')!, { clientX: 105, clientY: 100 })
    expect(screen.getByText(`${formatMonth('2026-01')} · ${fmt.format(0)}`)).toBeVisible()
    expect(screen.getByText('No expenses this month.')).toBeTruthy()
  } finally {
    finances.transactions = original
  }
})

it('skips both charts for an extreme start year and recovers when corrected', () => {
  const charts = () => (
    <>
      <MonthlyTrendChart />
      <SpendingHeatmap />
    </>
  )
  const original = filters.dateFrom
  try {
    filters.dateFrom = '0002-01-01'
    const { container, rerender } = render(charts())
    expect(screen.getAllByText(/up to 120 months/)).toHaveLength(2)
    expect(container.querySelector('svg')).toBeNull()
    filters.dateFrom = original
    rerender(charts())
    expect(screen.queryByText(/up to 120 months/)).toBeNull()
    expect(container.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2)
  } finally {
    filters.dateFrom = original
  }
})

it('renders twelve expense bars for December YTD and can switch back to both trends', () => {
  const { container } = render(<MonthlyTrendChart />)
  expect(container.querySelectorAll('.recharts-bar-rectangle path')).toHaveLength(12)
  expect(screen.getByText('Uncategorised')).toBeTruthy()
  fireEvent.mouseMove(container.querySelector('.recharts-wrapper')!, { clientX: 105, clientY: 100 })
  expect(screen.getByText('Dining')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Spending month'), { target: { value: '2026-02' } })
  expect(screen.getByText('Uncategorised')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Income & expenses' }))
  expect(container.querySelectorAll('.recharts-area')).toHaveLength(2)
})

it('keeps the month pinned while scrolling and resumes hover after a click outside', async () => {
  const { container } = render(<MonthlyTrendChart />)
  const chart = container.querySelector('.recharts-wrapper')!
  const picker = screen.getByLabelText('Spending month') as HTMLSelectElement
  const january = { clientX: 105, clientY: 200 }
  const february = { clientX: 173, clientY: 200 }
  // Recharts groups paths by category, so DOM order differs from month order.
  const januaryBar = chart.querySelector('.recharts-bar-rectangle path[fill="#ffaa00"]')!
  const februaryBar = chart.querySelector('.recharts-bar-rectangle path:not([fill="#ffaa00"])')!
  fireEvent.click(januaryBar, january)
  fireEvent.mouseMove(chart, february)
  expect(picker.value).toBe('2026-01')
  expect(screen.getByText(`${formatMonth('2026-02')} · ${fmt.format(101)}`)).toBeTruthy()
  expect(screen.getByText('Dining')).toBeTruthy()
  fireEvent.click(februaryBar, february)
  fireEvent.mouseMove(chart, january)
  expect(picker.value).toBe('2026-02')
  fireEvent.change(picker, { target: { value: '2026-03' } })
  fireEvent.click(picker)
  const list = screen.getByRole('list')
  fireEvent.click(list)
  fireEvent.scroll(list)
  fireEvent.click(screen.getByRole('listitem'))
  fireEvent.mouseMove(chart, january)
  expect(picker.value).toBe('2026-03')
  fireEvent.click(chart, february)
  expect(screen.queryByText('Pinned')).toBeNull()
  fireEvent.mouseMove(chart, january)
  await waitFor(() => expect(picker.value).toBe('2026-01'))
  expect(screen.getByText('Dining')).toBeTruthy()
  fireEvent.click(januaryBar, january)
  expect(screen.getByText('Pinned')).toBeTruthy()
  fireEvent.click(document.body)
  expect(screen.queryByText('Pinned')).toBeNull()
  fireEvent.click(januaryBar, january)
  expect(screen.getByText('Pinned')).toBeTruthy()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByText('Pinned')).toBeNull()
})
