import { describe, expect, it } from 'vitest'
import { monthlyTotals } from './monthlyTotals'

describe('monthlyTotals', () => {
  it.each([
    ['', ''],
    ['2026-12-01', ''],
    ['', '2026-12-25'],
  ])('reports no data with missing bounds %s to %s', (from, to) => {
    const result = monthlyTotals([], from, to)
    expect(result.data).toEqual([])
    expect(result.message).toMatch(/No transactions match/)
  })

  it('checks the full dates before grouping by month', () => {
    const reversed = monthlyTotals([], '2026-12-25', '2026-12-01')
    expect(reversed.data).toEqual([])
    expect(reversed.message).toMatch(/start date/)
    expect(monthlyTotals([], '2026-02-30', '2026-03-01').message).toMatch(/valid date/)
    expect(monthlyTotals([], '2026-12-25', '2026-12-25').data).toHaveLength(1)
  })

  it('allows 120 inclusive months and rejects larger ranges before filling gaps', () => {
    expect(monthlyTotals([], '2017-01-01', '2026-12-31').data).toHaveLength(120)
    expect(monthlyTotals([], '2016-12-31', '2026-12-31').message).toMatch(/120 months/)
    expect(monthlyTotals([], '0002-01-01', '2026-12-25').message).toMatch(/120 months/)
  })

  it('also bounds open-ended and all-time ranges using the transaction dates', () => {
    const rows = [{ date: '2026-12-25', transactionValue: -5 }]
    expect(monthlyTotals(rows, '0002-01-01', '').message).toMatch(/120 months/)
    expect(monthlyTotals(rows, '', '9999-12-31').message).toMatch(/120 months/)
    expect(monthlyTotals([...rows, { date: '0002-01-01', transactionValue: -10 }], '', '').message).toMatch(
      /120 months/
    )
  })

  it('groups expenses by effective category and retains uncategorised spending', () => {
    const { data } = monthlyTotals(
      [
        { date: '2026-12-01', transactionValue: -10, category: 'food', manualCategory: 'travel' },
        { date: '2026-12-02', transactionValue: -20, category: 'travel' },
        { date: '2026-12-03', transactionValue: -5 },
        { date: '2026-12-04', transactionValue: 100, category: 'food' },
      ],
      '',
      ''
    )
    expect(data[0]?.byCategory).toEqual(
      new Map([
        ['travel', 30],
        ['__uncategorized__', 5],
      ])
    )
    expect(data[0]?.expenses).toBe(35)
  })

  it('keeps all twelve months for December YTD, including months without spending', () => {
    const { data } = monthlyTotals(
      [
        { date: '2026-03-01', transactionValue: -10.2 },
        { date: '2026-03-04', transactionValue: -5.1 },
        { date: '2026-03-07', transactionValue: 80 },
      ],
      '2026-01-01',
      '2026-12-25'
    )
    expect(data).toHaveLength(12)
    expect(data[0]).toMatchObject({ month: '2026-01', income: 0, expenses: 0 })
    expect(data[2]).toMatchObject({ month: '2026-03', income: 80, expenses: 15.3 })
    expect(data[11]).toMatchObject({ month: '2026-12', income: 0, expenses: 0 })
  })

  it('fills gaps across years using the available dates for all time', () => {
    const { data } = monthlyTotals(
      [
        { date: '2026-02-12', transactionValue: 100 },
        { date: '2025-12-31', transactionValue: -5 },
      ],
      '',
      ''
    )
    expect(data.map(({ month }) => month)).toEqual(['2025-12', '2026-01', '2026-02'])
  })
})
