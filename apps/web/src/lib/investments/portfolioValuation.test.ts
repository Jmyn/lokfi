import type { BrokerageAccount, BrokeragePosition } from '@lokfi/brokerage-core'
import { describe, expect, it } from 'vitest'
import { type PortfolioExportData, formatPortfolioExport } from './exportPortfolio'
import { buildObservation } from './observations'
import { describeValuationIssue, valuePortfolio, valuePosition } from './portfolioValuation'

const NOW = new Date('2026-12-23T12:00:00.000Z')
const RATES = { SGD: 1.25, HKD: 8 }

const position = (overrides: Partial<BrokeragePosition>): BrokeragePosition => ({
  id: `${overrides.symbol ?? 'DEMO'}_${overrides.identifier ?? ''}`,
  source: 'tiger',
  symbol: 'DEMO',
  secType: 'STK',
  currency: 'USD',
  quantity: 1,
  avgCost: 1,
  updatedAt: NOW.toISOString(),
  ...overrides,
})

const cash = (
  currency: string,
  segType: string | undefined,
  cashBalance: number | undefined,
  overrides: Partial<BrokerageAccount> = {}
): BrokerageAccount => ({
  id: `tiger_${currency}_${segType ?? ''}`,
  source: 'tiger',
  currency,
  segType,
  cashBalance,
  updatedAt: NOW.toISOString(),
  ...overrides,
})

const value = (
  positions: BrokeragePosition[],
  accounts: BrokerageAccount[],
  options: Partial<Parameters<typeof valuePortfolio>[0]> = {}
) => valuePortfolio({ positions, accounts, currency: 'USD', fxRates: RATES, asOf: NOW, ...options })

const kinds = (result: ReturnType<typeof valuePortfolio>) => result.issues.map((issue) => issue.kind)

describe('cash selection', () => {
  it('counts an overall debit of 100 once when SEC repeats it and FUT is zero', () => {
    const result = value([], [cash('USD', undefined, -100), cash('USD', 'SEC', -100), cash('USD', 'FUT', 0)])
    expect(result).toMatchObject({ total: -100, cash: -100, complete: true, issues: [] })
  })

  it('adds separate segments when there is no overall balance', () => {
    const result = value([], [cash('USD', 'SEC', 300), cash('USD', 'FUT', 50), cash('USD', 'FUND', 0)])
    expect(result).toMatchObject({ total: 350, complete: true, issues: [] })
  })

  it('uses the overall balance when the securities segment is absent or unknown', () => {
    expect(value([], [cash('USD', undefined, 500), cash('USD', 'FUT', 0)]).total).toBe(500)
    expect(value([], [cash('USD', undefined, 500), cash('USD', 'SEC', undefined)]).total).toBe(500)
  })

  it('keeps currencies separate and converts each one', () => {
    const result = value([], [cash('USD', 'SEC', 100), cash('SGD', 'SEC', 250), cash('HKD', 'SEC', -80)])
    expect(result.total).toBeCloseTo(100 + 200 - 10)
    expect(result.subtotals.map((s) => [s.currency, s.cash])).toEqual([
      ['HKD', -80],
      ['SGD', 250],
      ['USD', 100],
    ])
  })

  it('never merges the balances of two brokers', () => {
    const result = value([], [cash('USD', 'SEC', 100), cash('USD', undefined, 40, { source: 'cdc' })])
    expect(result.total).toBe(140)
  })

  it('says where the counted cash is held, and the parts add up to it', () => {
    const result = value(
      [],
      [
        cash('USD', undefined, 350),
        cash('USD', 'SEC', 300),
        cash('USD', 'FUND', 50),
        cash('USD', 'FUT', 0),
        cash('SGD', 'SEC', -25),
        cash('CNH', 'SEC', 7),
        cash('USD', undefined, 40, { source: 'cdc' }),
      ]
    )
    expect(result.cashParts).toEqual([
      { source: 'cdc', segType: undefined, currency: 'USD', amount: 40, converted: 40 },
      { source: 'tiger', segType: 'SEC', currency: 'USD', amount: 300, converted: 300 },
      { source: 'tiger', segType: 'FUND', currency: 'USD', amount: 50, converted: 50 },
      { source: 'tiger', segType: 'SEC', currency: 'SGD', amount: -25, converted: -20 },
      { source: 'tiger', segType: 'SEC', currency: 'CNH', amount: 7, converted: null },
    ])
    expect(result.cashParts.reduce((sum, part) => sum + (part.converted ?? 0), 0)).toBe(result.cash)
  })

  it('reports money invested in funds without counting it as cash', () => {
    const result = value(
      [
        position({ symbol: 'A', secType: 'FUND', marketValue: 400 }),
        position({ symbol: 'B', secType: 'FUND', marketValue: 100 }),
        position({ symbol: 'C', marketValue: 70 }),
      ],
      [cash('USD', 'SEC', 30), cash('USD', 'FUND', 0)]
    )
    expect(result).toMatchObject({ total: 600, cash: 30 })
    expect(result.fundParts).toEqual([
      { source: 'tiger', segType: undefined, currency: 'USD', amount: 500, converted: 500 },
    ])
  })

  it('treats zero as known and an absent balance as missing', () => {
    expect(value([], [cash('USD', 'SEC', 0)])).toMatchObject({ total: 0, complete: true })
    expect(value([], [cash('USD', 'SEC', undefined)])).toMatchObject({ total: 0, complete: false })
    expect(kinds(value([], [cash('USD', 'SEC', 10), cash('USD', 'FUT', undefined)]))).toEqual(['missing_cash'])
    expect(kinds(value([position({ marketValue: 10 })], []))).toEqual(['missing_cash'])
  })

  it('flags overall and segment balances that disagree', () => {
    const result = value([], [cash('USD', undefined, 500), cash('USD', 'SEC', 400)])
    expect(result.total).toBe(400)
    expect(result.complete).toBe(true)
    expect(result.issues).toEqual([{ kind: 'cash_mismatch', source: 'tiger', currency: 'USD', difference: -100 }])
  })
})

describe('position values', () => {
  it('values a long/short vertical once, without applying the multiplier again', () => {
    const legs = [
      position({ secType: 'OPT', quantity: 1, multiplier: 100, marketValue: 500 }),
      position({ secType: 'OPT', quantity: -1, multiplier: 100, marketValue: -200 }),
    ]
    expect(value(legs, [cash('USD', 'SEC', 0)]).total).toBe(300)
  })

  it('subtracts a short position even when its value arrives unsigned', () => {
    expect(valuePosition(position({ quantity: -1, marketValue: 200 }))).toBe(-200)
  })

  it('values a future at its open profit or loss, not its notional', () => {
    const future = position({ secType: 'FUT', quantity: 1, multiplier: 50, marketValue: 300_000, unrealizedPnl: -750 })
    expect(valuePosition(future)).toBe(-750)
    expect(valuePosition({ ...future, unrealizedPnl: undefined })).toBeNull()
  })

  it('leaves out a missing mark instead of using cost, but accepts a mark of zero', () => {
    const held = [
      position({ symbol: 'GOOD', marketValue: 100 }),
      position({ symbol: 'NOMARK', quantity: 10, avgCost: 50 }),
      position({ symbol: 'WORTHLESS', marketValue: 0 }),
    ]
    const result = value(held, [cash('USD', 'SEC', 0)])
    expect(result).toMatchObject({ total: 100, complete: false })
    expect(result.issues).toEqual([{ kind: 'missing_mark', source: 'tiger', symbols: ['NOMARK'] }])
  })
})

describe('exchange rates', () => {
  it('leaves out and flags a currency without a rate', () => {
    const result = value([position({ marketValue: 100 })], [cash('USD', 'SEC', 5), cash('CNH', 'SEC', 700)])
    expect(result).toMatchObject({ total: 105, complete: false, issues: [{ kind: 'missing_fx', currency: 'CNH' }] })
  })

  it('does not need a rate for a zero balance', () => {
    expect(value([], [cash('USD', 'SEC', 5), cash('NZD', 'SEC', 0)])).toMatchObject({ total: 5, complete: true })
  })

  it('never adds different currencies together when showing original amounts', () => {
    const accounts = [cash('USD', 'SEC', 100), cash('SGD', 'SEC', 100)]
    expect(value([], accounts, { currency: 'Original' })).toMatchObject({ total: null, cash: null, complete: true })
    expect(value([], accounts.slice(0, 1), { currency: 'Original', fxRates: null }).total).toBe(100)
  })
})

describe('checks against the broker', () => {
  const held = [position({ marketValue: 1000 })]

  it('accepts a small difference and flags a larger one', () => {
    expect(value(held, [cash('USD', 'SEC', 100, { netLiquidation: 1103 })]).issues).toEqual([])
    expect(value(held, [cash('USD', 'SEC', 100, { netLiquidation: 1000 })]).issues).toEqual([
      { kind: 'broker_mismatch', source: 'tiger', currency: 'USD', difference: 100 },
    ])
  })

  it('compares all currencies and segments with the sum of segment totals', () => {
    const accounts = [
      cash('USD', 'SEC', 100, { netLiquidation: 1300 }),
      cash('SGD', 'SEC', 250),
      cash('USD', 'FUT', 40, { netLiquidation: 40 }),
    ]
    expect(value(held, accounts)).toMatchObject({ total: 1340, issues: [] })
  })

  it('flags data older than 72 hours without calling it incomplete', () => {
    const since = '2026-12-20T11:00:00.000Z'
    const result = value([position({ marketValue: 1, updatedAt: since })], [cash('USD', 'SEC', 0)])
    expect(result).toMatchObject({ complete: true, issues: [{ kind: 'stale', source: 'tiger', since }] })
  })
})

it('describes issues in plain language', () => {
  expect(describeValuationIssue({ kind: 'missing_mark', source: 'tiger', symbols: ['A', 'B', 'C', 'D', 'E'] })).toBe(
    'Not included: A, B, C and 2 more (no price from Tiger)'
  )
  expect(describeValuationIssue({ kind: 'missing_fx', currency: 'CNH' })).toBe(
    'Not included: CNH amounts (no exchange rate)'
  )
})

describe('one synthetic portfolio on every surface', () => {
  const positions = [
    position({ symbol: 'STOCK', quantity: 10, avgCost: 90, marketValue: 1000 }),
    position({ symbol: 'SPREAD', identifier: 'LONG', secType: 'OPT', multiplier: 100, marketValue: 500 }),
    position({
      symbol: 'SPREAD',
      identifier: 'SHORT',
      secType: 'OPT',
      quantity: -1,
      multiplier: 100,
      marketValue: -200,
    }),
    position({ symbol: 'NOMARK', quantity: 2, avgCost: 50 }),
  ]
  const accounts = [
    cash('USD', undefined, -100),
    cash('USD', 'SEC', -100),
    cash('USD', 'FUT', 0),
    cash('SGD', 'SEC', 250),
    cash('CNH', 'SEC', 70),
  ]

  /** The calculation used before issue #41, kept only to document the change */
  const oldTotal = () => {
    const convert = (amount: number, currency: string) => amount / ((RATES as Record<string, number>)[currency] ?? 1)
    return (
      positions.reduce((sum, p) => sum + convert(p.marketValue ?? p.quantity * p.avgCost, p.currency), 0) +
      accounts.reduce((sum, a) => sum + convert(a.cashBalance ?? 0, a.currency), 0)
    )
  }

  it('changes the total from 1,470 to 1,400', () => {
    // Old: 1300 + 100 cost for NOMARK - 200 for the debit counted twice + 200 SGD cash + 70 CNH read as USD
    expect(oldTotal()).toBeCloseTo(1470)
    // New: 1300 - 100 debit counted once + 200 SGD cash, with NOMARK and CNH flagged
    expect(value(positions, accounts).total).toBeCloseTo(1400)
  })

  it('gives the overview, history and export the same total and gaps', () => {
    const overview = value(positions, accounts)
    expect(kinds(overview)).toEqual(['missing_mark', 'missing_fx'])

    const at = NOW.toISOString()
    const history = buildObservation({
      sources: ['tiger'],
      runs: [
        {
          id: 'run',
          source: 'tiger',
          mode: 'incremental',
          startedAt: at,
          finishedAt: at,
          status: 'complete',
          failedCategories: [],
        },
      ],
      positions,
      accounts,
      bucketBySecurity: new Map(),
      fx: { base: 'USD', date: '2026-12-22', rates: RATES },
    })?.observation
    expect(history).toMatchObject({ status: 'partial', valuationVersion: 2, subtotals: overview.subtotals })
    expect(history?.issues?.map(({ kind }) => kind)).toEqual(expect.arrayContaining(kinds(overview)))
    // CNH has no rate, so there is no complete total to record
    expect(history?.nav).toEqual({})

    // The text export has no total, so read its lines the way its notes instruct
    const data: PortfolioExportData = {
      positions,
      accounts,
      extensions: [],
      buckets: [],
      assignments: [],
      syncLogs: [],
      brokerageTransactions: [],
      fundDetails: [],
      fxRates: [],
    }
    const text = formatPortfolioExport(data, NOW)
    const marks = [...text.matchAll(/ {2}Market value: (.+)/g)].map((match) => match[1])
    expect(marks.filter((mark) => mark === 'Unavailable')).toHaveLength(1)
    const exportedPositions = marks
      .filter((mark) => mark !== 'Unavailable')
      .reduce((sum, mark) => sum + Number(mark), 0)
    const exportedCash = [...text.matchAll(/tiger \/ (\w+)\n {2}Segment: (.+)\n {2}Cash balance: (.+)/g)]
      .filter(([, , segment]) => !segment.startsWith('Overall'))
      .reduce<Record<string, number>>((sums, [, currency, , amount]) => {
        sums[currency] = (sums[currency] ?? 0) + Number(amount)
        return sums
      }, {})
    for (const { currency, positions: held, cash: balance } of overview.subtotals) {
      expect(exportedCash[currency]).toBe(balance)
      if (currency === 'USD') expect(exportedPositions).toBe(held)
    }
  })
})
