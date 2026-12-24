/**
 * New York Stock Exchange trading days, used to decide which day a portfolio
 * value belongs to. Dates are 'YYYY-MM-DD' strings in New York time.
 *
 * Covers the regular holidays and 1 p.m. closes. An exceptional closure, such
 * as a day of mourning, is not known here and counts as a trading day.
 */

const OPEN_MINUTE = 9 * 60 + 30
const CLOSE_MINUTE = 16 * 60
const EARLY_CLOSE_MINUTE = 13 * 60

const newYork = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})

const toDate = (date: string) => new Date(`${date}T00:00:00.000Z`)
const toText = (date: Date) => date.toISOString().slice(0, 10)

export function addDays(date: string, days: number): string {
  const result = toDate(date)
  result.setUTCDate(result.getUTCDate() + days)
  return toText(result)
}

/** 0 is Sunday */
const weekday = (date: string) => toDate(date).getUTCDay()

const day = (year: number, month: number, dayOfMonth: number) =>
  `${year}-${String(month).padStart(2, '0')}-${String(dayOfMonth).padStart(2, '0')}`

function nthWeekday(year: number, month: number, dayOfWeek: number, nth: number): string {
  const first = day(year, month, 1)
  return addDays(first, ((dayOfWeek - weekday(first) + 7) % 7) + (nth - 1) * 7)
}

/** Anonymous Gregorian algorithm */
function easterSunday(year: number): string {
  const a = year % 19
  const b = Math.floor(year / 100)
  const c = year % 100
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7
  const m = Math.floor((a + 11 * h + 22 * l) / 451)
  const month = Math.floor((h + l - 7 * m + 114) / 31)
  return day(year, month, ((h + l - 7 * m + 114) % 31) + 1)
}

/** A holiday on a Saturday is kept on Friday, one on a Sunday on Monday. */
function observed(date: string): string {
  if (weekday(date) === 6) return addDays(date, -1)
  if (weekday(date) === 0) return addDays(date, 1)
  return date
}

function holidays(year: number): string[] {
  const newYear = day(year, 1, 1)
  return [
    // The exchange stays open on 31 December when New Year's Day is a Saturday.
    weekday(newYear) === 6 ? newYear : observed(newYear),
    nthWeekday(year, 1, 1, 3), // Martin Luther King Jr. Day
    nthWeekday(year, 2, 1, 3), // Washington's Birthday
    addDays(easterSunday(year), -2), // Good Friday
    addDays(nthWeekday(year, 6, 1, 1), -7), // Memorial Day, the last Monday of May
    observed(day(year, 6, 19)), // Juneteenth
    observed(day(year, 7, 4)),
    nthWeekday(year, 9, 1, 1), // Labor Day
    nthWeekday(year, 11, 4, 4), // Thanksgiving
    observed(day(year, 12, 25)),
  ]
}

export function isTradingDay(date: string): boolean {
  const dayOfWeek = weekday(date)
  return dayOfWeek !== 0 && dayOfWeek !== 6 && !holidays(Number(date.slice(0, 4))).includes(date)
}

function closeMinute(date: string): number {
  const year = Number(date.slice(0, 4))
  const early = [day(year, 7, 3), addDays(nthWeekday(year, 11, 4, 4), 1), day(year, 12, 24)]
  return early.includes(date) ? EARLY_CLOSE_MINUTE : CLOSE_MINUTE
}

function previousTradingDay(date: string): string {
  let previous = addDays(date, -1)
  while (!isTradingDay(previous)) previous = addDays(previous, -1)
  return previous
}

/** Calendar date in New York at a moment. A value that is only a date stays as it is. */
export function newYorkDate(at: string): string {
  if (at.length === 10) return at
  const parts = Object.fromEntries(newYork.formatToParts(new Date(at)).map(({ type, value }) => [type, value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

export interface MarketSession {
  /** The trading date that prices known at this moment belong to */
  date: string
  /** The market is open, so the prices are not closing prices */
  open: boolean
}

/** Until the market opens, prices still belong to the previous trading day. */
export function marketSession(at: Date): MarketSession {
  const parts = Object.fromEntries(newYork.formatToParts(at).map(({ type, value }) => [type, value]))
  const date = `${parts.year}-${parts.month}-${parts.day}`
  const minute = Number(parts.hour) * 60 + Number(parts.minute)
  if (!isTradingDay(date) || minute < OPEN_MINUTE) return { date: previousTradingDay(date), open: false }
  return { date, open: minute < closeMinute(date) }
}

/** Trading days after `from` and before `to` */
export function tradingDaysBetween(from: string, to: string): string[] {
  const days: string[] = []
  for (let date = addDays(from, 1); date < to; date = addDays(date, 1)) {
    if (isTradingDay(date)) days.push(date)
  }
  return days
}
