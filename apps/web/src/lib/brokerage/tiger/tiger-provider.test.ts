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

describe('fetchFundDetails', () => {
  it('fails when a later page is missing rather than returning part of the history', async () => {
    const provider = providerAnswering(({ bizContent }) =>
      JSON.parse(bizContent).start === 0 ? { items: [], pageCount: 2 } : null
    )
    await expect(provider.fetchFundDetails(new Date('2026-01-01'))).rejects.toThrow('page 2 of 2')
  })
})
