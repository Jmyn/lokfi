import { afterEach, describe, expect, it, vi } from 'vitest'
import { adaptPosition, adaptPrimeAsset } from './tiger-adapter'
import { TigerHttpClient, TigerHttpError } from './tiger-http-client'
import { TigerProvider } from './tiger-provider'
import type { TigerPrimeAsset } from './tiger-types'

// Shape taken from Tiger's published SDK, with synthetic amounts
const prime: TigerPrimeAsset = {
  accountId: '00000000',
  segments: [
    {
      category: 'S',
      currency: 'USD',
      cashBalance: 25,
      netLiquidation: 1025,
      currencyAssets: [
        { currency: 'USD', cashBalance: -100, forexRate: 1 },
        { currency: 'HKD', cashBalance: 1000, forexRate: 0.125 },
      ],
    },
    { category: 'C', currency: 'USD', cashBalance: 40, netLiquidation: 40 },
    { category: 'F', currency: 'USD', netLiquidation: 0, currencyAssets: [{ currency: 'SGD' } as never] },
  ],
}

const provider = (account: string) => new TigerProvider({ config: { tigerId: 'demo', privateKey: 'demo', account } })
const respond = (result: unknown) =>
  vi
    .spyOn(TigerHttpClient.prototype, 'execute')
    .mockImplementation(() => (result instanceof Error ? Promise.reject(result) : Promise.resolve(result)))

afterEach(() => vi.restoreAllMocks())

describe('adaptPrimeAsset', () => {
  it('stores each currency of each segment once, with missing cash left undefined', () => {
    const rows = adaptPrimeAsset(prime).map(({ id, segType, cashBalance, netLiquidation }) => [
      id,
      segType,
      cashBalance,
      netLiquidation,
    ])
    expect(rows).toEqual([
      ['tiger_USD_S', 'SEC', -100, 1025],
      ['tiger_HKD_S', 'SEC', 1000, undefined],
      ['tiger_USD_C', 'FUT', 40, 40],
      ['tiger_SGD_F', 'FUND', undefined, undefined],
      ['tiger_USD_F', 'FUND', 0, 0],
    ])
  })
})

describe('TigerProvider.fetchAccount', () => {
  it('reads Standard accounts from prime_assets', async () => {
    const execute = respond({ segments: prime.segments?.slice(0, 2) })
    expect(await provider('12345678').fetchAccount()).toHaveLength(3)
    expect(execute.mock.calls.map(([request]) => request.method)).toEqual(['prime_assets'])
  })

  it('reads Global accounts from assets', async () => {
    const execute = respond({
      items: [
        {
          account: 'U1',
          currency: 'USD',
          cashValue: -100,
          segments: [{ account: 'U1', category: 'S', cashValue: -100 }],
        },
      ],
    })
    const rows = await provider('U1234567').fetchAccount()
    expect(rows.map((row) => [row.id, row.cashBalance])).toEqual([
      ['tiger_USD', -100],
      ['tiger_USD_S', -100],
    ])
    expect(execute.mock.calls.map(([request]) => request.method)).toEqual(['assets'])
  })

  it.each([new TypeError('Failed to fetch'), new TigerHttpError(1010, 'no permission'), {}, { segments: [] }])(
    'fails instead of returning partial balances: %s',
    async (result) => {
      respond(result)
      await expect(provider('12345678').fetchAccount()).rejects.toThrow()
    }
  )
})

describe('TigerProvider.fetchPositions', () => {
  const stock = { symbol: 'STOCK', secType: 'STK', position: 1, averageCost: 1 }
  const fund = { symbol: 'FUND1', secType: 'FUND', position: 1, averageCost: 1 }
  const answer = (forFunds: () => Promise<unknown>) =>
    vi
      .spyOn(TigerHttpClient.prototype, 'execute')
      .mockImplementation(({ bizContent }) =>
        JSON.parse(bizContent).sec_type === 'FUND' ? forFunds() : Promise.resolve({ items: [stock] })
      )

  it('adds fund holdings, which Tiger only returns on request', async () => {
    answer(async () => ({ items: [stock, fund] }))
    expect((await provider('12345678').fetchPositions()).map((p) => p.symbol)).toEqual(['STOCK', 'FUND1'])
  })

  it('fails when funds cannot be read instead of dropping them', async () => {
    answer(async () => {
      throw new TypeError('Failed to fetch')
    })
    await expect(provider('12345678').fetchPositions()).rejects.toThrow('Failed to fetch')
  })

  it('makes one request for Global accounts', async () => {
    const execute = answer(async () => ({ items: [] }))
    expect(await provider('U1234567').fetchPositions()).toHaveLength(1)
    expect(execute).toHaveBeenCalledTimes(1)
  })
})

describe('adaptPosition quantity', () => {
  const raw = { account: 'demo', symbol: 'DEMO', secType: 'STK', averageCost: 100, position: 773, positionScale: 5 }

  it('uses the real quantity of a fractional holding', () => {
    expect(adaptPosition({ ...raw, positionQty: 0.00773 }).quantity).toBe(0.00773)
    expect(adaptPosition(raw).quantity).toBeCloseTo(0.00773)
  })
})

describe('cash details', () => {
  it('keeps what Tiger supplies and leaves the rest unknown', () => {
    const [sgd, usd] = adaptPrimeAsset({
      segments: [
        {
          category: 'S',
          currency: 'USD',
          lockedFunds: 0,
          initMargin: 40,
          currencyAssets: [
            { currency: 'SGD', cashBalance: 5 },
            { currency: 'USD', cashBalance: 100, cashAvailableForTrade: 80 },
          ],
        },
      ],
    })
    expect(usd).toMatchObject({ availableCash: 80, lockedCash: 0, initialMargin: 40 })
    expect(usd.cashInTransit).toBeUndefined()
    expect(usd.settledCash).toBeUndefined()
    // Segment amounts belong to the base currency only
    expect(sgd.initialMargin).toBeUndefined()
    expect(sgd.availableCash).toBeUndefined()
  })
})
