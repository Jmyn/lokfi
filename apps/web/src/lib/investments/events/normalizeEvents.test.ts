import type { BrokerageFundDetail, BrokerageTransaction, FundDetailType } from '@lokfi/brokerage-core'
import { describe, expect, it } from 'vitest'
import type { DbPortfolioEvent, DbPortfolioEventOverride } from '../../db/portfolioHistory'
import { normalizeEvents } from './normalizeEvents'

const fill = (id: string, extra: Partial<BrokerageTransaction> = {}): BrokerageTransaction => ({
  id: `tiger_${id}`,
  source: 'tiger',
  orderId: id,
  symbol: 'AAA',
  action: 'BUY',
  quantity: 10,
  price: 100,
  currency: 'USD',
  commission: 2,
  secType: 'STK',
  executedAt: '2026-06-10T15:00:00.000Z',
  ...extra,
})

const entry = (
  id: string,
  classifiedType: FundDetailType,
  amount: number,
  extra: Partial<BrokerageFundDetail> = {}
): BrokerageFundDetail => ({
  id: `tiger_fund_${id}`,
  source: 'tiger',
  rawType: classifiedType,
  classifiedType,
  amount,
  currency: 'USD',
  businessDate: '2026-06-10',
  segType: 'SEC',
  ...extra,
})

const bought = (id: string, amount: number, extra: Partial<BrokerageFundDetail> = {}) =>
  entry(id, 'TRADE', amount, { symbol: 'AAA', action: 'BUY', ...extra })

const run = (
  transactions: BrokerageTransaction[],
  fundDetails: BrokerageFundDetail[],
  overrides: DbPortfolioEventOverride[] = []
) => normalizeEvents({ transactions, fundDetails, overrides })

const cashOf = (events: DbPortfolioEvent[]) => events.reduce((sum, e) => sum + (e.netAmount ?? 0), 0)
const questions = (events: DbPortfolioEvent[]) => events.flatMap((e) => (e.review ?? []).map((r) => r.kind))
const get = (events: DbPortfolioEvent[], id: string) => events.find((e) => e.id === id)

describe('a trade and its cash entries', () => {
  it('is one event, linked to both records', () => {
    const { events, links } = run([fill('1')], [bought('1', -1000)])
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      id: 'trade:tiger_1',
      type: 'BUY',
      accountId: 'tiger:SEC',
      securityKey: 'STK:AAA',
      quantity: 10,
      netAmount: -1000,
      amountSource: 'broker',
      settledOn: '2026-06-10',
    })
    expect(links).toEqual([
      { eventId: 'trade:tiger_1', recordTable: 'brokerageTransactions', recordId: 'tiger_1' },
      { eventId: 'trade:tiger_1', recordTable: 'brokerageFundDetails', recordId: 'tiger_fund_1' },
    ])
  })

  it.each([
    ['separate fee entries', -1000, [-1.5, -0.5]],
    ['a fee inside the entry', -1002, []],
  ])('counts the commission once with %s', (_case, amount, fees) => {
    const rows = fees.map((fee, i) => entry(`fee${i}`, 'FEE', fee, { symbol: 'AAA' }))
    const { events } = run([fill('1')], [bought('1', amount), ...rows])
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ netAmount: -1002, fees: 2 })
  })

  it('counts the commission of a sale once when it was taken from the proceeds', () => {
    const { events } = run(
      [fill('1', { action: 'SELL' })],
      [entry('1', 'TRADE', 998, { symbol: 'AAA', action: 'SELL' })]
    )
    expect(events).toMatchObject([{ quantity: -10, netAmount: 998, fees: 2 }])
  })

  it('keeps fees apart, but still counts them once, when two trades could own them', () => {
    const { events } = run(
      [fill('1'), fill('2', { quantity: 5 })],
      [bought('1', -1000), bought('2', -500), entry('fee', 'FEE', -4, { symbol: 'AAA' })]
    )
    expect(events.map((e) => e.type)).toEqual(['BUY', 'BUY', 'FEE'])
    expect(cashOf(events)).toBe(-1504)
  })

  it('joins several cash postings of one fill', () => {
    const { events, links } = run([fill('1')], [bought('1', -300), bought('2', -700)])
    expect(events).toMatchObject([{ quantity: 10, netAmount: -1000 }])
    expect(links).toHaveLength(3)
    expect(questions(events)).toEqual([])
  })

  it('shares one cash posting between partial fills', () => {
    const { events } = run([fill('1', { quantity: 4 }), fill('2', { quantity: 6, price: 101 })], [bought('1', -1006)])
    expect(events.map((e) => [e.quantity, e.netAmount])).toEqual([
      [4, -400],
      [6, -606],
    ])
    expect(questions(events)).toEqual([])
  })

  it('keeps identical genuine trades apart', () => {
    const { events } = run([fill('1'), fill('2')], [bought('1', -1000), bought('2', -1000)])
    expect(events.map((e) => [e.id, e.netAmount])).toEqual([
      ['trade:tiger_1', -1000],
      ['trade:tiger_2', -1000],
    ])
    expect(questions(events)).toEqual([])
  })

  it('never joins records that only share amount and date', () => {
    const { events } = run(
      [fill('1', { symbol: 'BBB' }), fill('2')],
      [bought('1', -1000), entry('d', 'TRANSFER_OUT', -1000)]
    )
    expect(get(events, 'trade:tiger_2')?.amountSource).toBe('broker')
    expect(get(events, 'trade:tiger_1')?.amountSource).toBe('estimate')
    expect(get(events, 'cash:tiger_fund_d')).toMatchObject({ type: 'TRANSFER_OUT', netAmount: -1000 })
  })

  it('takes an entry with the same amount that was booked days later', () => {
    const { events } = run([fill('1')], [bought('1', -1000, { businessDate: '2026-06-13' })])
    expect(events).toMatchObject([{ quantity: 10, netAmount: -1000, settledOn: '2026-06-13' }])
    expect(events[0].cashMoves).toEqual([{ at: '2026-06-13', amount: -1000 }])
    expect(questions(events)).toEqual([])
  })

  it('asks when two equal trades could own an entry booked days later', () => {
    const { events } = run([fill('1'), fill('2')], [bought('1', -1000, { businessDate: '2026-06-13' })])
    expect(events).toHaveLength(3)
    expect(questions(events)).toContain('possible_same_trade')
  })

  it('joins the legs of an option combination, bought and sold', () => {
    const spread = fill('m', { secType: 'MLEG', quantity: 2, price: -0.4 })
    const { events, links } = run(
      [spread],
      [bought('1', -120), entry('2', 'TRADE', 200, { symbol: 'AAA', action: 'SELL' })]
    )
    expect(events).toMatchObject([{ id: 'trade:tiger_m', netAmount: 80, amountSource: 'broker' }])
    expect(links).toHaveLength(3)
    expect(questions(events)).toEqual([])
  })

  it('keeps a combination apart from an entry the user separated from it', () => {
    const spread = fill('m', { secType: 'MLEG', quantity: 2, price: -0.4 })
    const legs = [bought('1', -120), entry('2', 'TRADE', 200, { symbol: 'AAA', action: 'SELL' })]
    const separate: DbPortfolioEventOverride = {
      id: 'o',
      eventId: 'trade:tiger_m',
      changes: {},
      decision: 'separate',
      records: [
        { recordTable: 'brokerageTransactions', recordId: 'tiger_m', key: '' },
        { recordTable: 'brokerageFundDetails', recordId: 'tiger_fund_1', key: '' },
      ],
      createdAt: '2026-06-20T00:00:00.000Z',
    }
    const { events } = run([spread], legs, [separate])
    expect(get(events, 'cash:tiger_fund_1')).toMatchObject({ netAmount: -120 })
    expect(get(events, 'cash:tiger_fund_2')).toMatchObject({ netAmount: 200 })
  })

  it('uses the multiplier of an option and recognises a full contract name', () => {
    const identifier = 'AAA   261218C00150000'
    const { events } = run(
      [fill('1', { secType: 'OPT', identifier, quantity: 1, price: 3, action: 'SELL', commission: 1 })],
      [entry('1', 'TRADE', 300, { symbol: 'AAA261218C00150000', action: 'SELL' })]
    )
    expect(events).toMatchObject([{ securityKey: 'OPT:AAA', identifier, quantity: -1, netAmount: 300 }])
  })

  it('estimates the cash until the entry arrives, then asks', () => {
    expect(run([fill('1')], []).events).toMatchObject([{ netAmount: -1002, amountSource: 'estimate' }])
    const around = [
      entry('a', 'DEPOSIT_WITHDRAWAL', 5000, { businessDate: '2026-06-01' }),
      entry('b', 'DIVIDEND', 5, { symbol: 'AAA', businessDate: '2026-06-20' }),
    ]
    expect(questions(run([fill('1')], around).events)).toEqual(['no_cash_entry'])
  })

  it('leaves units unknown for a cash entry without a fill', () => {
    const { events } = run([], [bought('1', -1000)])
    expect(events[0].quantity).toBeUndefined()
    expect(events[0]).toMatchObject({ type: 'BUY', symbol: 'AAA', netAmount: -1000 })
    expect(questions(events)).toEqual(['no_fill'])
  })
})

describe('a fill and a cash entry with different amounts', () => {
  const records = [[fill('1')], [bought('1', -950)]] as const
  const decide = (decision: 'same_trade' | 'separate', key = 'x'): DbPortfolioEventOverride => ({
    id: 'o',
    eventId: 'trade:tiger_1',
    changes: {},
    decision,
    records: [
      { recordTable: 'brokerageTransactions', recordId: 'tiger_1', key },
      { recordTable: 'brokerageFundDetails', recordId: 'tiger_fund_1', key },
    ],
    createdAt: '2026-06-20T00:00:00.000Z',
  })

  it('counts the cash once and asks', () => {
    const { events } = run([...records[0]], [...records[1]])
    expect(cashOf(events)).toBe(-950)
    expect(events.map((e) => [e.id, questions([e])])).toEqual([
      ['trade:tiger_1', ['possible_same_trade']],
      ['cash:tiger_fund_1', []],
    ])
  })

  it('becomes one event, or two, as the user decides', () => {
    const same = run([...records[0]], [...records[1]], [decide('same_trade')]).events
    expect(same).toMatchObject([{ quantity: 10, netAmount: -950 }])
    const separate = run([...records[0]], [...records[1]], [decide('separate')]).events
    expect(cashOf(separate)).toBe(-1952)
    expect(questions([...same, ...separate])).toEqual([])
  })
})

describe('a fill with several cash entries that do not add up', () => {
  const parts = [bought('1', -400), bought('2', -300)]
  const joined = (extra: Partial<BrokerageFundDetail> = {}) => {
    const { events } = run(
      [fill('1')],
      [bought('1', -400, extra), parts[1]],
      [
        {
          id: 'o',
          eventId: 'trade:tiger_1',
          changes: {},
          decision: 'same_trade',
          records: [
            { recordTable: 'brokerageTransactions', recordId: 'tiger_1', key: '' },
            { recordTable: 'brokerageFundDetails', recordId: 'tiger_fund_1', key: '' },
            { recordTable: 'brokerageFundDetails', recordId: 'tiger_fund_2', key: '' },
          ],
          createdAt: '2026-06-20T00:00:00.000Z',
        },
      ]
    )
    return events
  }

  it('is one question about all of them', () => {
    const { events } = run([fill('1')], parts)
    expect(get(events, 'trade:tiger_1')?.review?.map((r) => r.record?.recordId)).toEqual([
      'tiger_fund_1',
      'tiger_fund_2',
    ])
    expect(questions(events)).toHaveLength(2)
    expect(cashOf(events)).toBe(-700)
  })

  it('leaves out entries that would exceed its amount or could belong to another fill', () => {
    const { events } = run([fill('1')], [bought('1', -900), bought('2', -300)])
    expect(get(events, 'trade:tiger_1')?.review).toHaveLength(1)
    expect(get(events, 'cash:tiger_fund_2')?.review).toEqual([{ kind: 'no_fill' }])

    const two = run([fill('1'), fill('2', { quantity: 20 })], parts).events
    expect(two.map((e) => e.review?.length ?? 0).sort()).toEqual([0, 0, 1, 1])
  })

  it('does not decide how other entries count when the user joins trades', () => {
    const [fills, entries, answers] = [1, 2, 3].reduce(
      ([f, e, o], i) => {
        const on = { symbol: `S${i}`, businessDate: '2026-06-13' }
        const records = [
          { recordTable: 'brokerageTransactions' as const, recordId: `tiger_${i}`, key: '' },
          { recordTable: 'brokerageFundDetails' as const, recordId: `tiger_fund_${i}`, key: '' },
        ]
        return [
          [...f, fill(`${i}`, { symbol: `S${i}` })],
          [...e, bought(`${i}`, -500, { ...on, repeatIds: [`r${i}`] })],
          [
            ...o,
            {
              id: `o${i}`,
              eventId: `trade:tiger_${i}`,
              changes: {},
              decision: 'same_trade' as const,
              records,
              createdAt: '2026-06-20T00:00:00.000Z',
            },
          ],
        ]
      },
      [[], [], []] as [BrokerageTransaction[], BrokerageFundDetail[], DbPortfolioEventOverride[]]
    )
    const { events } = run(fills, [...entries, entry('fee', 'FEE', -1, { repeatIds: ['fee2'] })], answers)
    expect(cashOf(events)).toBe(-3001)
    expect(questions(events)).toEqual(['repeated_entry'])
  })

  it('stays joined, and takes a repeat found later only if that completes the amount', () => {
    expect(joined()).toMatchObject([{ quantity: 10, netAmount: -700 }])
    expect(cashOf(joined({ repeatIds: ['tiger_fund_1b'] }))).toBe(-700)
    const { events } = run([fill('1')], [bought('1', -350, { repeatIds: ['x'] }), parts[1]])
    expect(events).toMatchObject([{ netAmount: -1000 }])
  })
})

describe('identical cash entries the broker could not tell apart', () => {
  const fee = entry('1', 'FEE', -1, { repeatIds: ['tiger_fund_2'] })
  it('are counted once with a question', () => {
    const { events } = run([], [fee])
    expect(cashOf(events)).toBe(-1)
    expect(questions(events)).toEqual(['repeated_entry'])
  })

  it('are all counted when the user says so', () => {
    const { events } = run(
      [],
      [fee],
      [
        {
          id: 'o',
          eventId: 'cash:tiger_fund_1',
          changes: {},
          decision: 'count_all',
          records: [{ recordTable: 'brokerageFundDetails', recordId: 'tiger_fund_1', key: '' }],
          createdAt: '',
        },
      ]
    )
    expect(events.map((e) => e.id)).toEqual(['cash:tiger_fund_1', 'cash:tiger_fund_2'])
    expect(questions(events)).toEqual([])
  })

  it('are used when the amount of one fill needs them', () => {
    const { events } = run([fill('1')], [bought('1', -500, { repeatIds: ['tiger_fund_1b'] })])
    expect(events).toMatchObject([{ quantity: 10, netAmount: -1000 }])
    expect(questions(events)).toEqual([])
  })

  it('are never used once the user has counted the entry once', () => {
    const half = bought('1', -500, { repeatIds: ['tiger_fund_1b'] })
    const once: DbPortfolioEventOverride = {
      id: 'o',
      eventId: 'cash:tiger_fund_1',
      changes: {},
      reviewed: ['repeated_entry'],
      records: [{ recordTable: 'brokerageFundDetails', recordId: 'tiger_fund_1', key: '' }],
      createdAt: '2026-06-20T00:00:00.000Z',
    }
    const { events } = run([fill('1')], [half], [once])
    expect(cashOf(events)).toBe(-500)
    expect(questions(events)).toEqual(['possible_same_trade'])
  })

  it.each([
    ['real', -250],
    ['copies', -1000],
  ])('need more than one trade with many repeats to be taken as %s', (_case, amount) => {
    const { events } = run(
      [fill('1')],
      [
        bought('1', amount, { repeatIds: ['b', 'c', 'd'] }),
        entry('fee', 'FEE', -100, { symbol: undefined, repeatIds: ['e'] }),
      ]
    )
    expect(cashOf(events)).toBe(-1100)
    expect(get(events, 'cash:tiger_fund_fee')?.review).toEqual([{ kind: 'repeated_entry' }])
  })

  describe('of other kinds follow what the trades show', () => {
    const fills = ['1', '2', '3'].map((id) => fill(id, { symbol: `S${id}` }))
    const trades = (amount: number) =>
      fills.map((f, i) => bought(`${i}`, amount, { symbol: f.symbol, repeatIds: [`tiger_fund_${i}b`] }))
    const fee = entry('fee', 'FEE', -1, { symbol: undefined, repeatIds: ['tiger_fund_feeb'] })
    const answered: DbPortfolioEventOverride = {
      id: 'o',
      eventId: 'cash:tiger_fund_fee',
      changes: {},
      reviewed: ['repeated_entry'],
      records: [{ recordTable: 'brokerageFundDetails', recordId: 'tiger_fund_fee', key: '' }],
      createdAt: '2026-06-20T00:00:00.000Z',
    }

    it('real, if fills need them', () => {
      const { events } = run(fills, [...trades(-500), fee])
      expect(cashOf(events)).toBe(-3002)
      expect(questions(events)).toEqual([])
    })

    it('copies, if fills are complete without them', () => {
      const { events } = run(fills, [...trades(-1000), fee])
      expect(cashOf(events)).toBe(-3001)
      expect(questions(events)).toEqual([])
    })

    it('but an earlier answer wins', () => {
      expect(cashOf(run(fills, [...trades(-500), fee], [answered]).events)).toBe(-3001)
    })

    it('unclear, with too little evidence', () => {
      const { events } = run(fills.slice(1), [...trades(-500).slice(1), fee])
      expect(cashOf(events)).toBe(-2001)
      expect(questions(events)).toEqual(['repeated_entry'])
    })
  })

  describe('of payments', () => {
    const fills = ['1', '2', '3'].map((id) => fill(id, { symbol: `S${id}` }))
    /** Three trades that need their repeats: 3000 paid */
    const trades = fills.map((f, i) => bought(`${i}`, -500, { symbol: f.symbol, repeatIds: [`tiger_fund_${i}b`] }))
    const deposit = entry('dep', 'DEPOSIT_WITHDRAWAL', 5000, { repeatIds: ['tiger_fund_dep2'] })
    const refund = entry('ref', 'DIVIDEND_TAX', 20, { symbol: 'S1', repeatIds: ['tiger_fund_ref2'] })
    const balance = (amount: number, date = '2026-06-10') => ({ source: 'tiger', currency: 'USD', date, amount })
    const withBalance = (details: BrokerageFundDetail[], ...balances: ReturnType<typeof balance>[]) =>
      normalizeEvents({ transactions: fills, fundDetails: [...trades, ...details], overrides: [], balances })
    const repeatsOf = ({ links }: ReturnType<typeof normalizeEvents>, id: string) =>
      links.filter((link) => link.recordId === id).map(({ repeats }) => repeats)

    it.each([
      ['deposit', deposit],
      ['tax refund', refund],
    ])('keep a repeated %s open, although trades show that repeats are real', (_name, payment) => {
      const result = run(fills, [...trades, payment])
      expect(cashOf(result.events)).toBe(-3000 + payment.amount)
      expect(questions(result.events)).toEqual(['repeated_entry'])
      expect(repeatsOf(result, payment.id)).toEqual([{ sent: 2, counted: 1, reason: 'open' }])
      expect(repeatsOf(result, 'tiger_fund_1')).toEqual([{ sent: 2, counted: 2, reason: 'amount' }])
    })

    it('do not drop a repeated deposit because trades show copies', () => {
      const copies = trades.map((trade) => ({ ...trade, amount: -1000 }))
      expect(questions(run(fills, [...copies, deposit]).events)).toEqual(['repeated_entry'])
    })

    it('count all if only then the whole ledger adds up to the balance', () => {
      const result = withBalance([deposit, refund], balance(-3000 + 10000 + 40))
      expect(cashOf(result.events)).toBe(7040)
      expect(questions(result.events)).toEqual([])
      expect(repeatsOf(result, deposit.id)).toEqual(Array(2).fill({ sent: 2, counted: 2, reason: 'balance' }))
    })

    it('count once if the whole ledger adds up without them', () => {
      const result = withBalance([deposit, refund], balance(-3000 + 5000 + 20))
      expect(cashOf(result.events)).toBe(2020)
      expect(questions(result.events)).toEqual([])
      expect(repeatsOf(result, deposit.id)).toEqual([{ sent: 2, counted: 1, reason: 'balance' }])
    })

    it.each([
      ['only one of them fits', [balance(-3000 + 10000 + 20)]],
      ['the balance has another reason to differ', [balance(7040.03)]],
      ['two balances disagree', [balance(7040), balance(2020, '2026-06-11')]],
      ['the balance is from before the entries', [balance(7040, '2026-06-09')]],
    ])('stay open if %s', (_name, balances) => {
      const { events } = withBalance([deposit, refund], ...balances)
      expect(questions(events)).toEqual(['repeated_entry', 'repeated_entry'])
    })

    it('stay open if they cancel out, so the balance fits either way', () => {
      const back = entry('out', 'DEPOSIT_WITHDRAWAL', -5000, { repeatIds: ['tiger_fund_out2'] })
      expect(questions(withBalance([deposit, back], balance(-3000)).events)).toHaveLength(2)
    })

    describe('of which other combinations reach the same balance', () => {
      const payment = (id: string, type: FundDetailType, amount: number) =>
        entry(id, type, amount, { symbol: 'S1', repeatIds: [`tiger_fund_${id}2`] })
      const start = entry('start', 'DEPOSIT_WITHDRAWAL', 1000, { businessDate: '2026-06-01' })
      const mixed = [payment('d', 'DEPOSIT_WITHDRAWAL', 100), payment('v', 'DIVIDEND', 100)]
      const tax = payment('t', 'DIVIDEND_TAX', -100)
      const ledger = (details: BrokerageFundDetail[], amount: number, overrides: DbPortfolioEventOverride[] = []) =>
        normalizeEvents({ transactions: [], fundDetails: [start, ...details], overrides, balances: [balance(amount)] })

      it('stay open, because one repeat alone would explain it too', () => {
        // 1100 without repeats. All three give 1200, but so does only the deposit or only the dividend.
        const { events, links } = ledger([...mixed, tax], 1200)
        expect(questions(events)).toEqual(['repeated_entry', 'repeated_entry', 'repeated_entry'])
        expect(cashOf(events)).toBe(1100)
        expect(links.filter(({ repeats }) => repeats).map(({ repeats }) => repeats?.reason)).toEqual(
          Array(3).fill('open')
        )
      })

      it('are open only where the combinations differ', () => {
        // With or without the dividend and its tax, the repeated 7 is needed.
        const result = ledger([payment('v', 'DIVIDEND', 100), tax, payment('x', 'DIVIDEND', 7)], 1014)
        expect(questions(result.events)).toEqual(['repeated_entry', 'repeated_entry'])
        expect(repeatsOf(result, 'tiger_fund_x')).toEqual(Array(2).fill({ sent: 2, counted: 2, reason: 'balance' }))
      })

      it('are settled once an answer leaves a single combination', () => {
        const answer: DbPortfolioEventOverride = {
          id: 'o',
          eventId: 'cash:tiger_fund_d',
          changes: {},
          decision: 'count_all',
          records: [{ recordTable: 'brokerageFundDetails', recordId: 'tiger_fund_d', key: '' }],
          createdAt: '2026-06-20T00:00:00.000Z',
        }
        const { events } = ledger(mixed, 1400, [answer])
        expect(cashOf(events)).toBe(1400)
        expect(questions(events)).toEqual([])
      })

      it('stay open if there are too many of them to tell', () => {
        const many = Array.from({ length: 13 }, (_, i) => payment(`m${i}`, 'DIVIDEND', 2 ** i))
        expect(questions(ledger(many, 1000 + 2 * 8191).events)).toHaveLength(13)
      })
    })

    it('follow an answer, whatever the balance shows', () => {
      const answer: DbPortfolioEventOverride = {
        id: 'o',
        eventId: `cash:${deposit.id}`,
        changes: {},
        reviewed: ['repeated_entry'],
        records: [{ recordTable: 'brokerageFundDetails', recordId: deposit.id, key: '' }],
        createdAt: '2026-06-20T00:00:00.000Z',
      }
      const once = normalizeEvents({
        transactions: fills,
        fundDetails: [...trades, deposit],
        overrides: [answer],
        balances: [balance(7000)],
      })
      expect(cashOf(once.events)).toBe(2000)
      expect(repeatsOf(once, deposit.id)).toEqual([{ sent: 2, counted: 1, reason: 'user' }])
      const all = run(fills, [...trades, deposit], [{ ...answer, decision: 'count_all' }])
      expect(cashOf(all.events)).toBe(7000)
      expect(questions(all.events)).toEqual([])
    })

    it('keep a repeat that the user corrected when it counted as its own event', () => {
      const corrected: DbPortfolioEventOverride = {
        id: 'o',
        eventId: 'cash:tiger_fund_dep2',
        changes: { netAmount: 4000 },
        records: [{ recordTable: 'brokerageFundDetails', recordId: deposit.id, key: '' }],
        createdAt: '2026-06-20T00:00:00.000Z',
      }
      const { events } = run(fills, [...trades, deposit], [corrected])
      expect(get(events, 'cash:tiger_fund_dep2')).toBeDefined()
      expect(questions(events)).toEqual([])
    })
  })

  it('need no question when a second fill explains the repeat', () => {
    const { events } = run([fill('1'), fill('2')], [bought('1', -1000, { repeatIds: ['tiger_fund_2'] })])
    expect(cashOf(events)).toBe(-2000)
    expect(questions(events)).toEqual([])
  })
})

describe('cash entries that are not trades', () => {
  it('keeps a tax refund as its own positive event', () => {
    const { events } = run(
      [],
      [
        entry('1', 'DIVIDEND', 100, { symbol: 'AAA' }),
        entry('2', 'DIVIDEND_TAX', -30, { symbol: 'AAA' }),
        entry('3', 'DIVIDEND_TAX', 30, { symbol: 'AAA' }),
      ]
    )
    expect(events.map((e) => [e.type, e.securityKey, e.netAmount, e.taxes])).toEqual([
      ['DIVIDEND', 'STK:AAA', 100, undefined],
      ['DIVIDEND_TAX', 'STK:AAA', -30, 30],
      ['DIVIDEND_TAX', 'STK:AAA', 30, -30],
    ])
  })

  it('classifies transfers, deposits, interest and corporate actions, and asks about the rest', () => {
    const { events } = run(
      [],
      [
        entry('1', 'TRANSFER_IN', 500, { symbol: 'FUNDS TRANSFER IN' }),
        entry('2', 'DEPOSIT_WITHDRAWAL', -200),
        entry('3', 'UNKNOWN', -3, { rawType: 'Margin Interest' }),
        entry('4', 'UNKNOWN', 12, { rawType: 'Stock Split Cash' }),
        entry('5', 'UNKNOWN', 1, { rawType: 'Something New' }),
      ]
    )
    expect(events.map((e) => e.type)).toEqual(['TRANSFER_IN', 'WITHDRAWAL', 'INTEREST', 'CORPORATE_ACTION', 'UNKNOWN'])
    expect(events[0].symbol).toBeUndefined()
    expect(questions(events)).toEqual(['unclassified'])
    expect(cashOf(events)).toBe(310)
  })

  it.each([
    ['Consolidated Audit Trail Fee', -1, 'FEE'],
    ['Transaction Levy', -1, 'FEE'],
    ['Stamp Duty', -1, 'FEE'],
    ['Custody Fee Gst', -1, 'FEE'],
    ['Financing Tnterest', -1, 'INTEREST'],
    ['Order Rebate', 1, 'REBATE'],
    ['Withdraw', -1, 'WITHDRAWAL'],
    ['Odd Transfer', 1, 'UNKNOWN'],
  ])('knows what %s is from its name', (rawType, amount, type) => {
    expect(run([], [entry('1', 'UNKNOWN', amount, { rawType })]).events).toMatchObject([{ type, netAmount: amount }])
  })

  it('joins a fee with a newer name to its trade', () => {
    const fee = entry('2', 'UNKNOWN', -0.5, { rawType: 'Exchange Fee', symbol: 'AAA' })
    expect(run([fill('1')], [bought('1', -1000), fee]).events).toMatchObject([{ netAmount: -1000.5, fees: 0.5 }])
  })

  it('pairs both legs of each conversion', () => {
    const { events } = run(
      [],
      [
        entry('1', 'CURRENCY_EXCHANGE', -1000),
        entry('2', 'CURRENCY_EXCHANGE', 1300, { currency: 'SGD' }),
        entry('3', 'CURRENCY_EXCHANGE', -100),
        entry('4', 'CURRENCY_EXCHANGE', 131, { currency: 'SGD' }),
      ]
    )
    expect(events.map((e) => e.groupId)).toEqual([
      'cash:tiger_fund_1',
      'cash:tiger_fund_1',
      'cash:tiger_fund_3',
      'cash:tiger_fund_3',
    ])
    expect(events[0].fxRate).toBeCloseTo(1.3)
    expect(events[1].fxRate).toBeCloseTo(1 / 1.3)
  })

  const exchange = (...legs: Array<[currency: string, amount: number]>) =>
    run(
      [],
      legs.map(([currency, amount], i) => entry(`${i}`, 'CURRENCY_EXCHANGE', amount, { currency }))
    ).events
  const partners = (events: DbPortfolioEvent[]) =>
    events
      .filter((e) => (e.netAmount ?? 0) < 0)
      .map((e) => {
        const other = events.find((o) => o !== e && o.groupId && o.groupId === e.groupId)
        return [e.currency, e.netAmount, other?.currency, other?.netAmount]
      })

  it('pairs conversions between three currencies on one day', () => {
    const events = exchange(['USD', 1000], ['USD', 400], ['HKD', -7800], ['SGD', -520])
    expect(partners(events)).toEqual([
      ['HKD', -7800, 'USD', 1000],
      ['SGD', -520, 'USD', 400],
    ])
    expect(questions(events)).toEqual([])
    expect(partners(exchange(['SGD', 1300], ['USD', 100], ['HKD', -780], ['USD', -1000]))).toEqual([
      ['HKD', -780, 'USD', 100],
      ['USD', -1000, 'SGD', 1300],
    ])
  })

  it('asks when more than one pairing is possible', () => {
    const events = exchange(['USD', 100], ['USD', 105], ['HKD', -800], ['SGD', -135])
    expect(questions(events)).toEqual(Array(4).fill('unpaired_conversion'))
  })

  it('asks about a conversion with one leg', () => {
    expect(questions(run([], [entry('1', 'CURRENCY_EXCHANGE', -1000)]).events)).toEqual(['unpaired_conversion'])
  })
})

describe('options', () => {
  const put = 'AAA   260619P00050000'
  const shortPut = fill('put', {
    secType: 'OPT',
    identifier: put,
    action: 'SELL',
    quantity: 2,
    price: 1,
    commission: 0,
    executedAt: '2026-05-01T15:00:00.000Z',
  })
  const assigned = entry('a', 'UNKNOWN', 0, { rawType: 'Option Assignment', symbol: 'AAA', businessDate: '2026-06-19' })

  it.each([
    [
      'a fill',
      [fill('s', { quantity: 200, price: 50, commission: 0, executedAt: '2026-06-19T20:00:00.000Z' })],
      [] as BrokerageFundDetail[],
    ],
    ['a cash entry', [], [bought('s', -10000, { businessDate: '2026-06-19' })]],
  ])('pairs an assignment with the shares from %s', (_case, fills, entries) => {
    const { events } = run([shortPut, ...fills], [assigned, ...entries])
    const assignment = get(events, 'cash:tiger_fund_a')
    const shares = events.find((e) => e.type === 'BUY')
    expect(assignment).toMatchObject({ type: 'OPTION_ASSIGNMENT', identifier: put, quantity: 2, netAmount: 0 })
    expect(shares).toMatchObject({ securityKey: 'STK:AAA', quantity: 200, price: 50, netAmount: -10000 })
    expect(shares?.groupId).toBe(assignment?.groupId)
    expect(questions([assignment!, shares!])).toEqual([])
  })

  it('asks when no share trade fits', () => {
    expect(get(run([shortPut], [assigned]).events, 'cash:tiger_fund_a')?.review).toEqual([{ kind: 'unclear_option' }])
  })

  it('closes the contract on expiry', () => {
    const { events } = run([shortPut], [{ ...assigned, rawType: 'Option Expired', businessDate: '2026-06-20' }])
    expect(get(events, 'cash:tiger_fund_a')).toMatchObject({ type: 'OPTION_EXPIRY', identifier: put, quantity: 2 })
  })
})

describe('an option closed at price 0', () => {
  const identifier = 'AAA   260619P00050000'
  const close = fill('c', {
    secType: 'OPT',
    identifier,
    quantity: 2,
    price: 0,
    commission: 0,
    executedAt: '2026-06-19T21:00:00.000Z',
  })
  const later = entry('z', 'DIVIDEND', 1, { symbol: 'ZZZ', businessDate: '2026-07-30' })

  it('expired, which needs no cash entry', () => {
    expect(get(run([close], [later]).events, 'trade:tiger_c')).toEqual(
      expect.objectContaining({ type: 'OPTION_EXPIRY', identifier, quantity: 2, netAmount: 0 })
    )
    expect(questions(run([close], [later]).events)).toEqual([])
  })

  it('was assigned if a share trade fits the strike and size exactly', () => {
    const { events } = run([close], [bought('s', -10000, { businessDate: '2026-06-22' }), later])
    const [option, shares] = [get(events, 'trade:tiger_c'), get(events, 'cash:tiger_fund_s')]
    expect(option).toMatchObject({ type: 'OPTION_ASSIGNMENT', quantity: 2, netAmount: 0 })
    expect(shares).toMatchObject({ securityKey: 'STK:AAA', quantity: 200, price: 50, netAmount: -10000 })
    expect(shares?.groupId).toBe(option?.groupId)
    expect(questions(events)).toEqual([])
  })

  const paid = (id: string, extra: Partial<BrokerageFundDetail> = {}) =>
    bought(id, -10000, { businessDate: '2026-06-19', ...extra })

  it('takes only shares in the currency of the option', () => {
    const { events } = run(
      [close],
      [paid('sgd', { currency: 'SGD' }), paid('usd', { businessDate: '2026-06-22' }), later]
    )
    expect(get(events, 'cash:tiger_fund_usd')).toMatchObject({ quantity: 200, groupId: 'trade:tiger_c' })
    const other = get(events, 'cash:tiger_fund_sgd')
    expect(other?.review).toEqual([{ kind: 'no_fill' }])
    expect(other?.quantity).toBeUndefined()
  })

  it('stays a question when two share trades fit', () => {
    const { events } = run([close], [paid('1'), paid('2', { businessDate: '2026-06-22' }), later])
    expect(questions(events)).toEqual(['unclear_option', 'no_fill', 'no_fill'])
    expect(get(events, 'trade:tiger_c')).toMatchObject({ quantity: 2, netAmount: 0 })
  })

  it('stays a question when one share trade fits two options', () => {
    const other = { ...close, id: 'tiger_d', identifier: 'AAA   260618P00050000' }
    const { events } = run([close, other], [paid('1'), later])
    expect(questions(events)).toEqual(['unclear_option', 'unclear_option', 'no_fill'])
  })

  it('pairs equal options with equal share trades one to one', () => {
    const { events } = run([close, { ...close, id: 'tiger_d' }], [paid('1'), paid('2'), later])
    expect(questions(events)).toEqual([])
    expect(new Set(events.flatMap((e) => e.groupId ?? [])).size).toBe(2)
  })

  it.each([
    ['another amount', bought('s', -9900, { businessDate: '2026-06-22' })],
    ['the other side', entry('s', 'TRADE', 10000, { symbol: 'AAA', action: 'SELL', businessDate: '2026-06-22' })],
  ])('is not joined to a share trade with %s', (_case, shares) => {
    const { events } = run([close], [shares, later])
    expect(get(events, 'trade:tiger_c')?.type).toBe('OPTION_EXPIRY')
    expect(get(events, 'cash:tiger_fund_s')).toMatchObject({ review: [{ kind: 'no_fill' }] })
  })
})

describe('Crypto.com', () => {
  const at = '2026-06-10T03:00:00.000Z'
  const trade = fill('x', {
    id: 'cdc_t1',
    source: 'cdc',
    symbol: 'BTC_USD',
    quantity: 0.1,
    price: 50000,
    commission: 5,
    secType: 'CRYPTO',
    executedAt: at,
  })
  const journal = (id: string, type: FundDetailType, amount: number, extra: Partial<BrokerageFundDetail> = {}) =>
    entry(id, type, amount, {
      id: `cdc_fund_${id}`,
      source: 'cdc',
      symbol: 'BTC',
      contractName: 'BTC_USD',
      businessDate: at,
      segType: undefined,
      ...extra,
    })

  it.each([
    ['by trade ID', { tradeId: 't1' }],
    ['by moment, for older entries', {}],
  ])('uses journal entries as evidence only, found %s', (_case, extra) => {
    const { events, links } = run(
      [trade],
      [journal('1', 'TRADE', -5000, { action: 'BUY', quantity: 0.1, ...extra }), journal('2', 'FEE', -5, extra)]
    )
    expect(events).toMatchObject([{ securityKey: 'CRYPTO:BTC', quantity: 0.1, netAmount: -5005, fees: 5 }])
    expect(links).toHaveLength(3)
  })

  it('takes a fee paid in the token from the units', () => {
    const { events } = run([trade], [journal('1', 'FEE', -5, { contractName: 'BTC', quantity: 0.0001, tradeId: 't1' })])
    expect(events).toMatchObject([{ quantity: 0.0999, netAmount: -5000, fees: 5 }])
  })

  it('recognises rewards in tokens and in dollars', () => {
    const reward = { rawType: 'SOFT_STAKE_REWARD', quantity: 0.06 }
    const { events } = run(
      [],
      [
        journal('1', 'UNKNOWN', 0.06, { ...reward, symbol: 'ONE', contractName: 'ONE' }),
        journal('2', 'UNKNOWN', 0.06, { ...reward, symbol: 'USD', contractName: 'USD' }),
        journal('3', 'UNKNOWN', 5, { rawType: 'SUPERCHARGER_REWARD', quantity: 0.0001, contractName: 'BTC' }),
      ]
    )
    expect(events.map((e) => [e.type, e.securityKey, e.quantity, e.netAmount, e.inKindValue])).toEqual([
      // The amount repeats the number of units, so the value is not known
      ['DIVIDEND', 'CRYPTO:ONE', 0.06, 0, undefined],
      ['DIVIDEND', undefined, undefined, 0.06, undefined],
      ['DIVIDEND', 'CRYPTO:BTC', 0.0001, 0, 5],
    ])
    expect(questions(events)).toEqual([])
  })

  it('counts a transfer from the app once when the wallet lists it too', () => {
    const moved = (id: string, amount: number) =>
      journal(id, 'UNKNOWN', amount, {
        rawType: amount < 0 ? 'OFFCHAIN_WITHDRAWAL' : 'OFFCHAIN_DEPOSIT',
        contractName: 'BTC',
        quantity: Math.abs(amount),
      })
    const wallet = journal('dep_1', 'DEPOSIT_WITHDRAWAL', 0.5, {
      rawType: 'DEPOSIT',
      contractName: 'BTC',
      quantity: 0.5,
    })
    const { events, links } = run([], [moved('1', 0.5), moved('2', 0.5), moved('3', -0.2), wallet])
    expect(events.map((e) => [e.id, e.type, e.quantity])).toEqual([
      ['cash:cdc_fund_dep_1', 'DEPOSIT', 0.5],
      ['cash:cdc_fund_2', 'TRANSFER_IN', 0.5],
      ['cash:cdc_fund_3', 'TRANSFER_OUT', -0.2],
    ])
    expect(links).toHaveLength(4)
  })

  it('records token transfers and rewards as units, without cash', () => {
    const { events } = run(
      [],
      [
        journal('1', 'TRANSFER_IN', 25000, { contractName: 'BTC', quantity: 0.5 }),
        journal('2', 'DIVIDEND', 0, { contractName: 'BTC staking reward', quantity: 0.01 }),
        journal('3', 'TRANSFER_IN', 800, { symbol: 'USD', contractName: 'USD', quantity: 800 }),
      ]
    )
    expect(events.map((e) => [e.securityKey, e.quantity, e.netAmount, e.inKindValue])).toEqual([
      ['CRYPTO:BTC', 0.5, 0, 25000],
      ['CRYPTO:BTC', 0.01, 0, undefined],
      [undefined, undefined, 800, undefined],
    ])
  })
})

it('gives the same result whatever the order of the records', () => {
  const fills = [fill('1'), fill('2'), fill('3', { quantity: 5 })]
  const entries = [bought('1', -1000), bought('2', -1000), bought('3', -200), bought('4', -300)]
  expect(run([...fills].reverse(), [...entries].reverse())).toEqual(run(fills, entries))
})
