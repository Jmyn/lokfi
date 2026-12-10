import type { BrokerageFundDetail, BrokeragePosition, BrokerageTransaction } from '@lokfi/brokerage-core'
import { describe, expect, it } from 'vitest'
import {
  type ActivityExportData,
  createUsdRateLookup,
  formatActivitySections,
  formatSummaryLine,
  getExportWindows,
  parseOcc,
} from './exportPortfolioActivity'

const exportedAt = new Date('2026-12-10T12:00:00.000Z')
const fetchedAt = '2026-12-10T10:00:00.000Z'

function position(overrides: Partial<BrokeragePosition>): BrokeragePosition {
  return {
    id: `private-${overrides.identifier ?? overrides.symbol}`,
    source: 'tiger',
    symbol: 'AAPL',
    secType: 'STK',
    currency: 'USD',
    quantity: 0,
    avgCost: 0,
    updatedAt: fetchedAt,
    ...overrides,
  }
}

function fill(overrides: Partial<BrokerageTransaction>): BrokerageTransaction {
  return {
    id: `fill-${overrides.executedAt}`,
    source: 'tiger',
    orderId: 'private-order',
    symbol: 'AAPL',
    action: 'BUY',
    quantity: 1,
    price: 1,
    currency: 'USD',
    secType: 'STK',
    executedAt: '2026-12-01T15:00:00.000Z',
    ...overrides,
  }
}

function ledger(overrides: Partial<BrokerageFundDetail>): BrokerageFundDetail {
  return {
    id: `ledger-${overrides.rawType}-${overrides.businessDate}-${overrides.symbol}`,
    source: 'tiger',
    rawType: 'Dividend',
    classifiedType: 'DIVIDEND',
    amount: 0,
    currency: 'USD',
    businessDate: '2026-12-01',
    ...overrides,
  }
}

function fixture(): ActivityExportData {
  return {
    positions: [
      position({ symbol: 'AAPL', quantity: 100, avgCost: 150 }),
      position({
        secType: 'OPT',
        identifier: 'AAPL  261218P00150000',
        quantity: -2,
        avgCost: 1.5,
        multiplier: 100,
        marketValue: -100,
      }),
      position({
        secType: 'OPT',
        identifier: 'AAPL  270115C00200000',
        quantity: -1,
        avgCost: 2,
        multiplier: 100,
        marketValue: -50,
      }),
      position({ symbol: 'TSLA', secType: 'OPT', identifier: 'TSLA  261218C00300000', quantity: 1, avgCost: 3 }),
    ],
    brokerageTransactions: [
      fill({ symbol: 'AAPL', quantity: 10, price: 150.1, commission: 1, executedAt: '2026-12-09T15:00:00.000Z' }),
      // 21:00 New York time on 2 Dec, already 3 Dec in UTC.
      fill({ symbol: 'MSFT', action: 'SELL', quantity: 1, price: 400, executedAt: '2026-12-03T02:00:00.000Z' }),
      fill({
        secType: 'OPT',
        identifier: 'AAPL  261218P00150000',
        action: 'SELL',
        quantity: 2,
        price: 1.5,
        commission: 1.3,
        executedAt: '2026-11-20T15:00:00.000Z',
      }),
      // Legacy option fill without a contract identifier.
      fill({
        symbol: 'NVDA',
        secType: 'OPT',
        action: 'BUY',
        quantity: 1,
        price: 2,
        executedAt: '2026-11-10T15:00:00.000Z',
      }),
      // Expired contract that is no longer held.
      fill({
        secType: 'OPT',
        identifier: 'AAPL  261120C00250000',
        action: 'SELL',
        quantity: 1,
        price: 0.8,
        executedAt: '2026-11-03T15:00:00.000Z',
      }),
      fill({ symbol: '700', currency: 'HKD', quantity: 100, price: 300, executedAt: '2026-11-05T03:00:00.000Z' }),
      // Outside the 45-day window.
      fill({ symbol: 'AAPL', quantity: 5, price: 140, executedAt: '2026-09-01T15:00:00.000Z' }),
    ],
    fundDetails: [
      ledger({ rawType: 'Platform Fee', classifiedType: 'FEE', amount: -0.99, businessDate: '2026-12-01' }),
      ledger({
        rawType: 'Deposit',
        classifiedType: 'DEPOSIT_WITHDRAWAL',
        amount: 5000,
        currency: 'SGD',
        businessDate: '2026-11-15',
      }),
      ledger({
        rawType: 'Withdrawal',
        classifiedType: 'DEPOSIT_WITHDRAWAL',
        amount: -200,
        businessDate: '2026-11-16',
      }),
      ledger({
        rawType: 'Funds Transfer Out',
        classifiedType: 'TRANSFER_OUT',
        amount: -300,
        businessDate: '2026-11-17',
      }),
      ledger({
        rawType: 'Currency Exchange-Base Currency',
        classifiedType: 'CURRENCY_EXCHANGE',
        amount: -1300,
        currency: 'SGD',
        businessDate: '2026-11-18',
      }),
      ledger({ rawType: 'Margin Interest', classifiedType: 'UNKNOWN', amount: -4.5, businessDate: '2026-11-19' }),
      ledger({ rawType: 'Option Expiration', classifiedType: 'UNKNOWN', amount: 0, businessDate: '2026-11-21' }),
      ledger({ rawType: 'Weird | Thing\n', classifiedType: 'UNKNOWN', amount: 1, businessDate: '2026-11-22' }),
      ledger({ rawType: 'Campaign Subsidy', classifiedType: 'REBATE', amount: 2, businessDate: '2026-11-23' }),
      // Ledger trade duplicated by a stored fill, and one with no fill at all.
      ledger({ rawType: 'Trade', classifiedType: 'TRADE', symbol: 'AAPL', amount: -1501, businessDate: '2026-12-09' }),
      ledger({ rawType: 'Trade', classifiedType: 'TRADE', symbol: 'SPY', amount: -500, businessDate: '2026-11-24' }),
      ledger({ symbol: 'AAPL', amount: 24, businessDate: '2026-11-14' }),
      ledger({
        symbol: 'AAPL',
        rawType: 'Dividend Tax',
        classifiedType: 'DIVIDEND_TAX',
        amount: -7.2,
        businessDate: '2026-11-14',
      }),
      ledger({ symbol: 'O', amount: 10, businessDate: '2026-11-16' }),
      ledger({
        symbol: 'O',
        rawType: 'Dividend Tax',
        classifiedType: 'DIVIDEND_TAX',
        amount: -3,
        businessDate: '2026-11-18',
      }),
      ledger({ symbol: 'D05', amount: 50, currency: 'SGD', businessDate: '2025-12-01' }),
      // Outside the 13-month window.
      ledger({ symbol: 'AAPL', amount: 23, businessDate: '2025-10-01' }),
    ],
    fxRates: [
      { date: '2026-11-01', base: 'USD', rates: { HKD: 7.8, SGD: 1.3 } },
      { date: '2026-12-01', base: 'EUR', rates: { USD: 1.1, HKD: 8.58 } },
    ],
  }
}

function section(output: string[], title: string): string[] {
  const start = output.findIndex((line) => line.startsWith(title))
  const end = output.indexOf('', start)
  return output.slice(start, end === -1 ? undefined : end)
}

function rowFor(lines: string[], ...parts: string[]): string[] {
  const match = lines.find((line) => parts.every((part) => line.split(' | ').includes(part)))
  expect(match, `row with ${parts.join(', ')}`).toBeDefined()
  return (match ?? '').split(' | ')
}

describe('export windows and summary line', () => {
  it('uses a 45-day transaction window and a 13-month distribution window', () => {
    expect(getExportWindows(exportedAt)).toEqual({
      exportDate: '2026-12-10',
      transactionsWindowStart: '2026-10-26',
      distributionsWindowStart: '2025-11-10',
    })
    expect(getExportWindows(new Date('2026-03-31T00:00:00.000Z')).distributionsWindowStart).toBe('2025-02-28')
    expect(formatSummaryLine(getExportWindows(exportedAt))).toBe(
      'export_date=2026-12-10 | transactions_window_start=2026-10-26 | distributions_window_start=2025-11-10'
    )
  })
})

describe('parseOcc', () => {
  it('reads root, expiry, right and strike from OCC symbols', () => {
    expect(parseOcc('AAPL  261218P00150000')).toEqual({ root: 'AAPL', expiry: '2026-12-18', right: 'P', strike: 150 })
    expect(parseOcc('SPY261218C00512500')).toEqual({ root: 'SPY', expiry: '2026-12-18', right: 'C', strike: 512.5 })
    expect(parseOcc('AAPL')).toBeUndefined()
    expect(parseOcc(undefined)).toBeUndefined()
  })
})

describe('createUsdRateLookup', () => {
  it('uses the nearest cached rate on or before the date, else the earliest later one, across bases', () => {
    const usdRate = createUsdRateLookup(fixture().fxRates)
    expect(usdRate('USD', '2020-01-01')).toBe(1)
    expect(usdRate('HKD', '2026-11-05')).toBeCloseTo(1 / 7.8)
    expect(usdRate('HKD', '2026-12-05')).toBeCloseTo(1.1 / 8.58)
    expect(usdRate('SGD', '2025-01-01')).toBeCloseTo(1 / 1.3)
    expect(usdRate('SGD', '2026-12-05')).toBeCloseTo(1 / 1.3)
    expect(usdRate('JPY', '2026-12-05')).toBeUndefined()
  })
})

describe('TRANSACTIONS section', () => {
  const lines = section(formatActivitySections(fixture(), exportedAt), 'TRANSACTIONS')

  it('has a title, a header line and newest-first rows within the window', () => {
    expect(lines[0]).toBe('TRANSACTIONS (16; 2026-10-26 to 2026-12-10; newest first)')
    expect(lines[1]).toBe(
      'trade_date | account/broker | type | symbol | quantity | price | currency | gross_amount | fees | net_amount | fx_rate_to_usd | note'
    )
    const dates = lines.slice(2).map((line) => line.split(' | ')[0])
    expect(dates).toEqual([...dates].sort().reverse())
    expect(dates.every((date) => date >= '2026-10-26' && date <= '2026-12-10')).toBe(true)
    for (const line of lines.slice(1)) expect(line.split(' | ')).toHaveLength(12)
  })

  it('formats stock fills with signed quantity, cash flows and exchange-local trade dates', () => {
    expect(rowFor(lines, 'BUY', 'AAPL')).toEqual([
      '2026-12-09',
      'tiger',
      'BUY',
      'AAPL',
      '10',
      '150.1',
      'USD',
      '-1501',
      '1',
      '-1502',
      '',
      '',
    ])
    expect(rowFor(lines, 'SELL', 'MSFT').slice(0, 10)).toEqual([
      '2026-12-02',
      'tiger',
      'SELL',
      'MSFT',
      '-1',
      '400',
      'USD',
      '400',
      '0',
      '400',
    ])
    expect(rowFor(lines, 'BUY', '700')).toEqual(expect.arrayContaining(['2026-11-05', 'HKD', '-30000', '0.12820513']))
  })

  it('labels option fills as opens or closes and uses the OCC symbol', () => {
    expect(rowFor(lines, 'AAPL  261218P00150000')).toEqual([
      '2026-11-20',
      'tiger',
      'OPTION_OPEN',
      'AAPL  261218P00150000',
      '-2',
      '1.5',
      'USD',
      '300',
      '1.3',
      '298.7',
      '',
      'OPT',
    ])
    // Expired, no longer held, and older fills show the history covers it: opened inside the recorded history.
    const expired = rowFor(lines, 'AAPL  261120C00250000')
    expect(expired[2]).toBe('OPTION_OPEN')
    expect(expired[11]).toContain('remaining position removed: expired 2026-11-20')
    // Legacy fill without a contract: open/close is not guessed.
    const legacy = rowFor(lines, 'NVDA')
    expect(legacy[2]).toBe('OPTION_TRADE')
    expect(legacy[7]).toBe('-200')
    expect(legacy[11]).toContain('underlying NVDA')
    expect(legacy[11]).toContain('open/close unknown: contract not recorded')
    expect(legacy[11]).toContain('multiplier assumed 100')
  })

  it('maps cash ledger entries to the requested types without duplicating stored fills', () => {
    expect(rowFor(lines, 'FEE', 'Platform Fee').slice(7, 10)).toEqual(['0', '0.99', '-0.99'])
    expect(rowFor(lines, 'FEE', 'rebate: Campaign Subsidy').slice(7, 10)).toEqual(['2', '0', '2'])
    expect(rowFor(lines, 'DEPOSIT', 'SGD').slice(7, 11)).toEqual(['5000', '0', '5000', '0.76923077'])
    expect(rowFor(lines, 'WITHDRAWAL')[9]).toBe('-200')
    expect(rowFor(lines, 'TRANSFER')[9]).toBe('-300')
    expect(rowFor(lines, 'FX_CONVERSION')[6]).toBe('SGD')
    expect(rowFor(lines, 'INTEREST')[9]).toBe('-4.5')
    expect(rowFor(lines, 'EXPIRY')[11]).toBe('Option Expiration')
    expect(rowFor(lines, 'OTHER')[11]).toBe('unclassified broker entry: Weird   Thing')
    expect(rowFor(lines, 'BUY', 'SPY')[11]).toBe('from cash ledger; no fill recorded')
    expect(lines.filter((line) => line.includes('-1501'))).toHaveLength(1)
    expect(lines.join('\n')).not.toMatch(/DIVIDEND|private-|fill-|ledger-/)
  })
})

describe('TRANSACTIONS review fixes', () => {
  const empty: ActivityExportData = { positions: [], brokerageTransactions: [], fundDetails: [], fxRates: [] }
  const transactions = (data: ActivityExportData) => section(formatActivitySections(data, exportedAt), 'TRANSACTIONS')

  it('keeps a ledger trade unless that specific trade is stored as a fill', () => {
    const lines = transactions({
      ...empty,
      brokerageTransactions: [
        fill({ symbol: 'AAPL', quantity: 5, price: 100, executedAt: '2026-10-01T15:00:00.000Z' }),
      ],
      fundDetails: [
        ledger({
          rawType: 'Trade',
          classifiedType: 'TRADE',
          symbol: 'AAPL',
          action: 'BUY',
          amount: -1000,
          businessDate: '2026-11-12',
        }),
      ],
    })
    expect(rowFor(lines, 'BUY', 'AAPL', '2026-11-12')[11]).toBe('from cash ledger; no fill recorded')
  })

  it('drops a ledger trade matched to a fill a day apart, one ledger row per fill', () => {
    const lines = transactions({
      ...empty,
      brokerageTransactions: [
        fill({ symbol: 'AAPL', quantity: 5, price: 100, executedAt: '2026-11-12T20:30:00.000Z' }),
      ],
      fundDetails: [
        ledger({
          id: 'trade-a',
          rawType: 'Trade',
          classifiedType: 'TRADE',
          symbol: 'AAPL',
          action: 'BUY',
          amount: -500,
          businessDate: '2026-11-13',
        }),
        ledger({
          id: 'trade-b',
          rawType: 'Trade',
          classifiedType: 'TRADE',
          symbol: 'AAPL',
          action: 'BUY',
          amount: -400,
          businessDate: '2026-11-13',
        }),
      ],
    })
    expect(lines.filter((line) => line.includes('from cash ledger'))).toHaveLength(1)
    expect(rowFor(lines, 'from cash ledger; no fill recorded')[7]).toBe('-400')
  })

  it('keeps a ledger trade whose amount does not agree with the same-day fill', () => {
    const lines = transactions({
      ...empty,
      brokerageTransactions: [
        fill({ symbol: 'AAPL', quantity: 1, price: 200, executedAt: '2026-11-12T15:00:00.000Z' }),
      ],
      fundDetails: [
        ledger({
          id: 'big',
          rawType: 'Trade',
          classifiedType: 'TRADE',
          symbol: 'AAPL',
          action: 'BUY',
          amount: -2000,
          businessDate: '2026-11-12',
        }),
      ],
    })
    expect(rowFor(lines, 'from cash ledger; no fill recorded')[7]).toBe('-2000')
    expect(rowFor(lines, 'BUY', 'AAPL', '-200')[0]).toBe('2026-11-12')
  })

  it('does not assume a zero starting position for net-zero fills when an earlier holding could have been removed', () => {
    const closeThenOpen = [
      fill({
        id: 'sell',
        secType: 'OPT',
        identifier: 'AAPL  261120C00250000',
        action: 'SELL',
        quantity: 1,
        price: 1,
        executedAt: '2026-11-03T15:00:00.000Z',
      }),
      fill({
        id: 'buy',
        secType: 'OPT',
        identifier: 'AAPL  261120C00250000',
        action: 'BUY',
        quantity: 1,
        price: 1,
        executedAt: '2026-11-04T15:00:00.000Z',
      }),
    ]
    const expired = transactions({ ...empty, brokerageTransactions: closeThenOpen })
    expect(expired.filter((line) => line.includes('OPTION_TRADE'))).toHaveLength(2)
    expect(expired.join('\n')).not.toMatch(/OPTION_OPEN|OPTION_CLOSE/)

    // Not expired, not held and no lifecycle entry: nothing could have removed an earlier holding.
    const live = closeThenOpen.map((f) => ({ ...f, identifier: 'AAPL  270115C00250000' }))
    const liveLines = transactions({ ...empty, brokerageTransactions: live })
    expect(rowFor(liveLines, '-1')[2]).toBe('OPTION_OPEN')
    expect(rowFor(liveLines, 'OPTION_CLOSE')[4]).toBe('1')
  })

  it('uses an assignment ledger entry to explain an option removed before expiry', () => {
    const putSale = fill({
      secType: 'OPT',
      identifier: 'AAPL  261218P00150000',
      action: 'SELL',
      quantity: 1,
      price: 2,
      executedAt: '2026-11-20T15:00:00.000Z',
    })
    const olderFill = fill({ symbol: 'MSFT', executedAt: '2026-08-01T15:00:00.000Z' })
    const assignment = ledger({
      rawType: 'Option Assignment',
      classifiedType: 'UNKNOWN',
      symbol: 'AAPL',
      businessDate: '2026-11-25',
    })

    const assigned = rowFor(
      transactions({ ...empty, brokerageTransactions: [putSale, olderFill], fundDetails: [assignment] }),
      'AAPL  261218P00150000'
    )
    expect(assigned[2]).toBe('OPTION_OPEN')
    expect(assigned[11]).toContain('remaining position removed: assignment recorded 2026-11-25')

    const unexplained = rowFor(
      transactions({ ...empty, brokerageTransactions: [putSale, olderFill] }),
      'AAPL  261218P00150000'
    )
    expect(unexplained[2]).toBe('OPTION_TRADE')
    expect(unexplained[11]).toContain('open/close unknown')

    const noHistory = rowFor(
      transactions({ ...empty, brokerageTransactions: [putSale], fundDetails: [assignment] }),
      'AAPL  261218P00150000'
    )
    expect(noHistory[2]).toBe('OPTION_TRADE')
  })

  it('leaves the symbol blank on cash events unless it is a known instrument', () => {
    const lines = transactions({
      ...empty,
      positions: [position({ symbol: 'AAPL', quantity: 1 })],
      fundDetails: [
        ledger({
          rawType: 'Funds Transfer In',
          classifiedType: 'TRANSFER_IN',
          symbol: 'FUNDS TRANSFER IN',
          amount: 100,
          businessDate: '2026-11-12',
        }),
        ledger({
          rawType: 'SEC Fee',
          classifiedType: 'FEE',
          symbol: 'AAPL',
          amount: -0.02,
          businessDate: '2026-11-13',
        }),
      ],
    })
    expect(rowFor(lines, 'TRANSFER')[3]).toBe('')
    expect(lines.join('\n')).not.toContain('FUNDS TRANSFER IN |')
    expect(rowFor(lines, 'FEE')[3]).toBe('AAPL')
  })
})

describe('DISTRIBUTIONS section', () => {
  const output = formatActivitySections(fixture(), exportedAt)
  const lines = section(output, 'DISTRIBUTIONS (')

  it('lists one row per payment with paired withholding tax, newest first', () => {
    expect(lines).toEqual([
      'DISTRIBUTIONS (3; 2025-11-10 to 2026-12-10; newest first)',
      'pay_date | symbol | gross_amount | withholding_tax | net_amount | currency',
      '2026-11-16 | O | 10 | 3 | 7 | USD',
      '2026-11-14 | AAPL | 24 | 7.2 | 16.8 | USD',
      '2025-12-01 | D05 | 50 | 0 | 50 | SGD',
    ])
  })

  it('adds per-symbol monthly net totals and a USD portfolio total per month', () => {
    expect(section(output, 'DISTRIBUTIONS MONTHLY NET BY SYMBOL')).toEqual([
      'DISTRIBUTIONS MONTHLY NET BY SYMBOL (newest first)',
      'month | symbol | currency | net_amount',
      '2026-11 | AAPL | USD | 16.8',
      '2026-11 | O | USD | 7',
      '2025-12 | D05 | SGD | 50',
    ])
    expect(section(output, 'DISTRIBUTIONS MONTHLY PORTFOLIO TOTAL')).toEqual([
      'DISTRIBUTIONS MONTHLY PORTFOLIO TOTAL (USD, newest first)',
      'month | net_amount_usd | note',
      '2026-11 | 23.8 | ',
      '2025-12 | 38.46153846 | ',
    ])
  })

  it('keeps same-day dividends for one symbol as separate payments', () => {
    const data: ActivityExportData = {
      positions: [],
      brokerageTransactions: [],
      fxRates: [],
      fundDetails: [
        ledger({ id: 'regular', symbol: 'AAPL', amount: 24, businessDate: '2026-11-14' }),
        ledger({ id: 'special', symbol: 'AAPL', amount: 100, businessDate: '2026-11-14' }),
        ledger({
          id: 'tax-regular',
          symbol: 'AAPL',
          rawType: 'Dividend Tax',
          classifiedType: 'DIVIDEND_TAX',
          amount: -7.2,
          businessDate: '2026-11-14',
        }),
        ledger({
          id: 'tax-special',
          symbol: 'AAPL',
          rawType: 'Dividend Tax',
          classifiedType: 'DIVIDEND_TAX',
          amount: -30,
          businessDate: '2026-11-14',
        }),
      ],
    }
    const output = formatActivitySections(data, exportedAt)
    expect(section(output, 'DISTRIBUTIONS (').slice(2)).toEqual([
      '2026-11-14 | AAPL | 100 | 30 | 70 | USD',
      '2026-11-14 | AAPL | 24 | 7.2 | 16.8 | USD',
    ])
    expect(section(output, 'DISTRIBUTIONS MONTHLY NET BY SYMBOL')[2]).toBe('2026-11 | AAPL | USD | 86.8')
  })

  it('pairs a withholding refund with the payment it corrects, not a later untaxed one', () => {
    const data: ActivityExportData = {
      positions: [],
      brokerageTransactions: [],
      fxRates: [],
      fundDetails: [
        ledger({ id: 'nov', symbol: 'O', amount: 76, businessDate: '2026-11-30' }),
        ledger({
          id: 'nov-tax',
          symbol: 'O',
          rawType: 'Dividend Tax',
          classifiedType: 'DIVIDEND_TAX',
          amount: -6,
          businessDate: '2026-11-30',
        }),
        ledger({
          id: 'refund',
          symbol: 'O',
          rawType: 'Dividend Tax',
          classifiedType: 'DIVIDEND_TAX',
          amount: 3,
          businessDate: '2026-12-01',
        }),
        ledger({ id: 'dec', symbol: 'O', amount: 100, businessDate: '2026-12-04' }),
      ],
    }
    const output = formatActivitySections(data, exportedAt)
    expect(section(output, 'DISTRIBUTIONS (').slice(2)).toEqual([
      '2026-12-04 | O | 100 | 0 | 100 | USD',
      '2026-11-30 | O | 76 | 3 | 73 | USD',
    ])
    expect(section(output, 'DISTRIBUTIONS MONTHLY NET BY SYMBOL').slice(2)).toEqual([
      '2026-12 | O | USD | 100',
      '2026-11 | O | USD | 73',
    ])
  })

  it('flags months whose currencies have no cached FX rate instead of guessing', () => {
    const data = { ...fixture(), fxRates: [] }
    expect(section(formatActivitySections(data, exportedAt), 'DISTRIBUTIONS MONTHLY PORTFOLIO TOTAL')).toContain(
      '2025-12 | 0 | excludes SGD (no cached FX rate)'
    )
  })
})

describe('OPEN OPTIONS section', () => {
  it('lists open contracts by expiry with mark, basis and assignment cash', () => {
    expect(section(formatActivitySections(fixture(), exportedAt), 'OPEN OPTIONS')).toEqual([
      'OPEN OPTIONS (3; as of 2026-12-10)',
      'symbol | side | contracts | strike | expiry | cost_basis | current_mark | cash_required_if_assigned',
      'AAPL  261218P00150000 | short | 2 | 150 | 2026-12-18 | -300 | 0.5 | 30000',
      'TSLA  261218C00300000 | long | 1 | 300 | 2026-12-18 | 300 | unknown | n/a (long)',
      'AAPL  270115C00200000 | short | 1 | 200 | 2027-01-15 | -200 | 0.5 | 0 (covered call; delivers shares)',
    ])
  })

  it('flags uncovered short calls', () => {
    const data = fixture()
    data.positions[0].quantity = 40
    const lines = section(formatActivitySections(data, exportedAt), 'OPEN OPTIONS')
    expect(lines[4]).toContain('unknown (call short 60 shares at assignment)')
  })
})

describe('empty activity', () => {
  it('writes "none" for every empty section instead of omitting it', () => {
    const output = formatActivitySections(
      { positions: [], brokerageTransactions: [], fundDetails: [], fxRates: [] },
      exportedAt
    )
    for (const title of [
      'TRANSACTIONS (0;',
      'DISTRIBUTIONS (0;',
      'DISTRIBUTIONS MONTHLY NET BY SYMBOL',
      'DISTRIBUTIONS MONTHLY PORTFOLIO TOTAL',
      'OPEN OPTIONS (0;',
    ]) {
      const lines = section(output, title)
      expect(lines).toHaveLength(3)
      expect(lines[2]).toBe('none')
    }
  })

  it('omits columns Lokfi does not store', () => {
    const output = formatActivitySections(fixture(), exportedAt).join('\n')
    expect(output).not.toMatch(/settle_date|ex_date|shares_held|per_share_amount|classification/)
  })
})
