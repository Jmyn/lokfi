import { describe, expect, it } from 'vitest'
import { printShape } from '../../../../bin/tiger-shape'

const responses: Record<string, unknown> = {
  prime_assets: {
    accountId: '12345678',
    segments: [
      {
        category: 'S',
        currency: 'USD',
        cashBalance: 7198.59,
        grossPositionValue: -246,
        netLiquidation: 6952.59,
        currencyAssets: [
          { currency: 'USD', cashBalance: 6456.75, forexRate: 1 },
          { currency: 'HKD', cashBalance: 5800.29, forexRate: 0.1279 },
        ],
      },
    ],
  },
  positions: {
    items: [
      {
        account: '12345678',
        symbol: 'SECRET',
        name: 'Secret Holdings',
        secType: 'OPT',
        identifier: 'SECRET 270115P00050000',
        position: -2,
        positionQty: -2,
        latestPrice: 1.23,
        multiplier: 100,
        marketValue: -246,
        '12345678': 1,
      },
    ],
  },
  fund_details: {
    items: [
      { id: 1, account: '12345678', type: 'Trade', desc: 'Buy-SECRET', amount: -7198.59, businessDate: '2026-01-05' },
      { id: 2, account: '12345678', type: 'GST', desc: 'SECRET', amount: -1.23, businessDate: '2026-01-05' },
      { id: 3, account: '12345678', type: 'GST', desc: 'SECRET', amount: -1.23, businessDate: '2026-01-05' },
      { id: 4, account: '12345678', type: 'Ref 12345678', desc: 'x', amount: 1, businessDate: '2026-01-05' },
    ],
  },
}

describe('printShape', () => {
  it('prints field names and yes/no checks but none of the values', async () => {
    const lines: string[] = []
    const client = {
      execute: async <T>({ method }: { method: string }): Promise<T> => {
        if (!responses[method]) throw Object.assign(new Error('account 12345678 is not allowed'), { code: 1010 })
        return responses[method] as T
      },
    }
    await printShape(client, '12345678', (line) => lines.push(line))
    const output = lines.join('\n')

    expect(output).toContain('data.segments[].currencyAssets[].cashBalance: number')
    expect(output).toContain('data.segments[].category: "S"')
    expect(output).toContain('request failed (code 1010)')
    expect(output).toContain('segment S: cashBalance = sum of currencyAssets: yes')
    expect(output).toContain('segment S: grossPositionValue = its listed holdings: yes')
    expect(output).toContain('segment S: netLiquidation = cashBalance + grossPositionValue: yes')
    expect(output).toContain('OPT positions: marketValue = positionQty x latestPrice x multiplier: yes')
    expect(output).toContain('CNH cash is zero: cannot tell')
    expect(output).toContain('OPT positions: marketValue is negative for shorts: yes')
    expect(output).toContain('fund details: entry types: ?, GST, Trade')
    expect(output).toContain('fund details: every entry names an account: yes')
    expect(output).toContain('fund details: identical entries exist: yes')
    expect(output).toContain('fund details: fees name the symbol of a trade: yes')
    expect(output).not.toMatch(/\d{5}|SECRET|Secret|7198|6952|246|1\.23|0\.1279/)
  })
})
