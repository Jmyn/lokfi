import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TigerProvider } from './tiger-provider'

function providerAnswering(execute: (request: { method: string; bizContent: string }) => unknown) {
  const provider = new TigerProvider({ config: { tigerId: 't', privateKey: 'k', account: 'a' } })
  ;(provider as unknown as { client: unknown }).client = { execute: async (r: never) => execute(r) }
  return provider
}

beforeEach(() => {
  vi.spyOn(console, 'debug').mockImplementation(() => {})
})

describe('fetchPositions', () => {
  const raw = { symbol: 'AAA', secType: 'STK', currency: 'USD', position: 1, averageCost: 10 }

  it.each([[[raw]], [{ items: [raw] }]])('reads %j', async (response) => {
    expect((await providerAnswering(() => response).fetchPositions()).map((p) => p.symbol)).toEqual(['AAA'])
  })

  it.each([[[]], [{ items: [] }]])('accepts %j as no holdings', async (response) => {
    expect(await providerAnswering(() => response).fetchPositions()).toEqual([])
  })

  it.each([[null], [{}], [{ items: null }], ['busy']])(
    'rejects %j instead of reporting no holdings',
    async (response) => {
      await expect(providerAnswering(() => response).fetchPositions()).rejects.toThrow('unexpected positions response')
    }
  )
})

describe('fetchTransactions', () => {
  const yesterday = new Date(Date.now() - 86_400_000)
  const order = { id: 1, symbol: 'AAA', secType: 'STK', action: 'BUY', currency: 'USD', status: 'Filled' }
  const filled = { ...order, filledQuantity: 1, totalQuantity: 1, avgFillPrice: 10, latestTime: Date.now() }

  it.each([[null], [{}], [{ items: null }], ['busy']])(
    'fails when a page after the first is %j',
    async (secondPage) => {
      const provider = providerAnswering(({ bizContent }) =>
        JSON.parse(bizContent).page_token ? secondPage : { items: [filled], nextPageToken: 'next' }
      )
      await expect(provider.fetchTransactions(yesterday)).rejects.toThrow('unexpected trades response')
    }
  )

  it('returns the trades of every page', async () => {
    const provider = providerAnswering(({ bizContent }) =>
      JSON.parse(bizContent).page_token
        ? { items: [{ ...filled, id: 2, avgFillPrice: 11 }] }
        : { items: [filled], nextPageToken: 'next' }
    )
    expect((await provider.fetchTransactions(yesterday)).map((t) => t.price)).toEqual([10, 11])
  })
})

describe('fetchAccount', () => {
  const answering = (assets: unknown, prime: unknown = {}) =>
    providerAnswering(({ method }) => (method === 'assets' ? assets : prime))

  it.each([[null], [{}], [{ items: null }], [{ items: [] }]])('rejects %j', async (response) => {
    await expect(answering(response).fetchAccount()).rejects.toThrow('no account balances')
  })

  it('leaves out balances without a cash value instead of reporting zero', async () => {
    const segments = [
      { category: 'S', cashValue: 0 },
      { category: 'C', netLiquidation: 5 },
    ]
    const accounts = await answering({ items: [{ currency: 'USD', segments }] }).fetchAccount()
    expect(accounts.map((a) => [a.id, a.cashBalance])).toEqual([['tiger_USD_S', 0]])
  })
})

describe('fetchFundDetails', () => {
  it('fails when the first page cannot be read', async () => {
    await expect(providerAnswering(() => ({})).fetchFundDetails(new Date('2026-01-01'))).rejects.toThrow(
      'unexpected fund details response'
    )
  })

  it('fails when a later page is missing rather than returning part of the history', async () => {
    const provider = providerAnswering(({ bizContent }) =>
      JSON.parse(bizContent).start === 0 ? { items: [], pageCount: 2 } : null
    )
    await expect(provider.fetchFundDetails(new Date('2026-01-01'))).rejects.toThrow('page 2 of 2')
  })
})
