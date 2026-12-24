import { describe, expect, it } from 'vitest'
import { addDays, isTradingDay, marketSession, tradingDaysBetween } from './tradingCalendar'

/** https://ir.theice.com/press/news-details/2025/NYSE-Group-Announces-2026-2027-and-2028-Holiday-and-Early-Closings-Calendar/default.aspx */
const PUBLISHED_HOLIDAYS: Record<number, string[]> = {
  2026: ['01-01', '01-19', '02-16', '04-03', '05-25', '06-19', '07-03', '09-07', '11-26', '12-25'],
  2027: ['01-01', '01-18', '02-15', '03-26', '05-31', '06-18', '07-05', '09-06', '11-25', '12-24'],
  2028: ['01-17', '02-21', '04-14', '05-29', '06-19', '07-04', '09-04', '11-23', '12-25'],
}
const PUBLISHED_EARLY_CLOSES = ['2026-11-27', '2026-12-24', '2027-11-26', '2028-07-03', '2028-11-24']

function weekdaysOf(year: number) {
  const days: string[] = []
  for (let date = `${year}-01-01`; date <= `${year}-12-31`; date = addDays(date, 1)) {
    if (![0, 6].includes(new Date(date).getUTCDay())) days.push(date)
  }
  return days
}

describe('trading days', () => {
  it.each([2026, 2027, 2028])('matches the holidays published for %i', (year) => {
    const closed = weekdaysOf(year).filter((date) => !isTradingDay(date))
    expect(closed).toEqual(PUBLISHED_HOLIDAYS[year].map((date) => `${year}-${date}`))
  })

  it('matches the published 1 p.m. closes', () => {
    const early = [2026, 2027, 2028]
      .flatMap(weekdaysOf)
      // 19:30 UTC is at least 2:30 p.m. in New York all year
      .filter((date) => isTradingDay(date) && !marketSession(new Date(`${date}T19:30:00.000Z`)).open)
    expect(early).toEqual(PUBLISHED_EARLY_CLOSES)
  })

  it('lists the days between two dates without either end', () => {
    expect(tradingDaysBetween('2026-12-23', '2026-12-29')).toEqual(['2026-12-24', '2026-12-28'])
    expect(tradingDaysBetween('2026-12-23', '2026-12-24')).toEqual([])
  })
})

describe('marketSession', () => {
  it.each([
    // Winter: New York is 5 hours behind UTC and 13 behind Singapore
    ['9am Tuesday in Singapore', '2026-12-22T09:00:00+08:00', '2026-12-21', false],
    ['just before the open', '2026-12-22T14:29:59Z', '2026-12-21', false],
    ['at the open', '2026-12-22T14:30:00Z', '2026-12-22', true],
    ['just before the close', '2026-12-22T20:59:59Z', '2026-12-22', true],
    ['at the close', '2026-12-22T21:00:00Z', '2026-12-22', false],
    ['after midnight UTC', '2026-12-23T00:30:00Z', '2026-12-22', false],
    ['after midnight in New York', '2026-12-23T05:30:00Z', '2026-12-22', false],
    // Summer: 4 hours behind UTC
    ['at the open in summer', '2026-06-30T13:30:00Z', '2026-06-30', true],
    ['before the open in summer', '2026-06-30T13:29:00Z', '2026-06-29', false],
    // The clocks changed on Sunday 8 March 2026
    ['the first open after the clocks change', '2026-03-09T13:30:00Z', '2026-03-09', true],
    ['a Sunday', '2026-12-20T18:00:00Z', '2026-12-18', false],
    ['a holiday', '2026-11-26T18:00:00Z', '2026-11-25', false],
    ['a Monday morning after a holiday weekend', '2026-07-06T12:00:00Z', '2026-07-02', false],
    ['New Year', '2027-01-01T18:00:00Z', '2026-12-31', false],
  ])('%s', (_name, at, date, open) => {
    expect(marketSession(new Date(at))).toEqual({ date, open })
  })
})
