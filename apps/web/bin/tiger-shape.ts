/**
 * Prints the structure of Tiger's asset and position responses without any of
 * the values, so the output can be shared: field names, types, a short list of
 * category codes, and yes/no answers about how the amounts relate. It never
 * prints amounts, quantities, symbols, account numbers or error text, and it
 * writes no files.
 */

import { classifyFundType, extractSymbolFromDesc } from '../src/lib/brokerage/tiger/tiger-adapter'
import type { TigerHttpClient } from '../src/lib/brokerage/tiger/tiger-http-client'
import type {
  TigerAsset,
  TigerFundDetail,
  TigerPosition,
  TigerPrimeAsset,
  TigerPrimeAssetSegment,
} from '../src/lib/brokerage/tiger/tiger-types'

/** Only these fields have their values printed, and only when they look like a short code. */
const CODE_FIELDS = new Set(['category', 'currency', 'secType', 'consolidatedSegTypes'])
const CODE = /^[A-Za-z]{1,8}$/

/** Map each field path to the set of types (or codes) seen there */
export function collectShape(value: unknown, path = 'data', shape = new Map<string, Set<string>>()) {
  const add = (type: string) => shape.set(path, (shape.get(path) ?? new Set()).add(type))
  const field = path.split('.').at(-1)?.replace('[]', '') ?? ''
  if (Array.isArray(value)) {
    add(value.length === 0 ? 'empty array' : 'array')
    for (const item of value) collectShape(item, `${path}[]`, shape)
  } else if (value !== null && typeof value === 'object') {
    add('object')
    for (const [key, child] of Object.entries(value)) {
      // A key with digits could be an account number or a contract
      collectShape(child, `${path}.${/^[A-Za-z_]+$/.test(key) ? key : '<hidden key>'}`, shape)
    }
  } else if (typeof value === 'string' && CODE_FIELDS.has(field) && CODE.test(value)) {
    add(`"${value}"`)
  } else {
    add(value === null ? 'null' : typeof value)
  }
  return shape
}

const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, Math.abs(b) * 0.005)

function yesNo(values: Array<boolean | undefined>): string {
  const known = values.filter((value) => value !== undefined)
  if (known.length === 0) return 'cannot tell'
  if (known.every(Boolean)) return 'yes'
  return known.some(Boolean) ? 'for some' : 'no'
}

export function checkPrimeSegment(segment: TigerPrimeAssetSegment): Array<[string, string]> {
  const { cashBalance, grossPositionValue, netLiquidation, unrealizedPL, currencyAssets } = segment
  const converted = currencyAssets?.map((asset) =>
    asset.cashBalance === undefined || asset.forexRate === undefined ? undefined : asset.cashBalance * asset.forexRate
  )
  const sum = converted?.every((amount) => amount !== undefined)
    ? converted.reduce<number>((total, amount) => total + (amount ?? 0), 0)
    : undefined
  const has = (...values: Array<number | undefined>) => values.every((value) => value !== undefined)
  return [
    [
      'cashBalance = sum of currencyAssets',
      yesNo([sum !== undefined && cashBalance !== undefined ? near(sum, cashBalance) : undefined]),
    ],
    [
      'netLiquidation = cashBalance + grossPositionValue',
      yesNo([
        has(cashBalance, grossPositionValue, netLiquidation)
          ? near(cashBalance! + grossPositionValue!, netLiquidation!)
          : undefined,
      ]),
    ],
    [
      'netLiquidation = cashBalance + unrealizedPL',
      yesNo([
        has(cashBalance, unrealizedPL, netLiquidation)
          ? near(cashBalance! + unrealizedPL!, netLiquidation!)
          : undefined,
      ]),
    ],
  ]
}

export function checkPositions(positions: TigerPosition[]): Array<[string, string]> {
  const quantity = (p: TigerPosition) => p.positionQty ?? p.position / 10 ** (p.positionScale ?? 0)
  return [
    ['marketValue present', yesNo(positions.map((p) => typeof p.marketValue === 'number'))],
    ['positionQty present', yesNo(positions.map((p) => typeof p.positionQty === 'number'))],
    [
      'positionQty = position',
      yesNo(positions.map((p) => (p.positionQty == null ? undefined : p.positionQty === p.position))),
    ],
    [
      'marketValue = positionQty x latestPrice x multiplier',
      yesNo(
        positions.map((p) =>
          p.marketValue == null || p.latestPrice == null
            ? undefined
            : near(quantity(p) * p.latestPrice * (p.multiplier ?? 1), p.marketValue)
        )
      ),
    ],
    [
      'marketValue is negative for shorts',
      yesNo(positions.filter((p) => quantity(p) < 0 && p.marketValue).map((p) => (p.marketValue as number) < 0)),
    ],
  ]
}

/** Entry types are Tiger's own labels, printed only when they look like plain words. */
const LABEL = /^[A-Za-z][A-Za-z /&()-]{1,40}$/

export function checkFundDetails(entries: TigerFundDetail[], account: string): Array<[string, string]> {
  const content = (e: TigerFundDetail) => [e.type, e.desc, e.amount, e.currency, e.businessDate].join('|')
  const traded = new Set(entries.filter((e) => e.type === 'Trade').map((e) => extractSymbolFromDesc(e.desc)))
  const fees = entries.filter((e) => classifyFundType(e.type) === 'FEE')
  return [
    ['entry types', [...new Set(entries.map((e) => (LABEL.test(e.type ?? '') ? e.type : '?')))].sort().join(', ')],
    ['every entry names an account', yesNo(entries.map((e) => !!e.account))],
    [
      'the named account is the requested one',
      yesNo(entries.map((e) => (e.account ? String(e.account) === account : undefined))),
    ],
    [
      'identical entries exist',
      entries.length === 0 ? 'cannot tell' : new Set(entries.map(content)).size < entries.length ? 'yes' : 'no',
    ],
    [
      'fees name the symbol of a trade',
      yesNo(fees.map((e) => (traded.size === 0 ? undefined : traded.has(extractSymbolFromDesc(e.desc))))),
    ],
  ]
}

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)

export async function printShape(
  client: Pick<TigerHttpClient, 'execute'>,
  account: string,
  print: (line: string) => void = console.log
): Promise<void> {
  const isGlobal = /^D?U/i.test(account)
  print('Tiger response structure (no amounts, quantities, symbols or account numbers)')
  print(`Account type by ID format: ${isGlobal ? 'Global' : 'Standard or paper'}`)

  const responses = new Map<string, unknown>()
  const requests: Array<[name: string, method: string, extra?: Record<string, unknown>]> = [
    ['assets', 'assets'],
    ['prime_assets', 'prime_assets', { base_currency: 'USD' }],
    ['positions', 'positions'],
    ['fund positions', 'positions', { sec_type: 'FUND' }],
    [
      'fund details',
      'fund_details',
      { fund_type: 'ALL', seg_types: ['SEC'], start_date: daysAgo(365), end_date: daysAgo(-1), limit: 100, start: 0 },
    ],
  ]
  for (const [name, method, extra] of requests) {
    print(`\n== ${name} ==`)
    try {
      const data = await client.execute<unknown>({
        method,
        bizContent: JSON.stringify({ account, ...extra }),
      })
      responses.set(name, data)
      for (const [path, types] of collectShape(data)) print(`${path}: ${[...types].sort().join(' | ')}`)
    } catch (error) {
      const code = (error as { code?: unknown }).code
      print(`request failed (${typeof code === 'number' ? `code ${code}` : 'no response code'})`)
    }
  }

  print('\n== checks ==')
  const segments = (responses.get('prime_assets') as TigerPrimeAsset | undefined)?.segments ?? []
  for (const segment of segments) {
    const name = CODE.test(segment.category) ? segment.category : '?'
    for (const [label, answer] of checkPrimeSegment(segment)) print(`segment ${name}: ${label}: ${answer}`)
  }
  const overall = (responses.get('assets') as { items?: TigerAsset[] } | undefined)?.items?.[0]?.cashValue
  const securitiesCash = segments.find((segment) => segment.category === 'S')?.cashBalance
  print(
    `assets cashValue = prime securities cashBalance: ${yesNo([
      overall === undefined || securitiesCash === undefined ? undefined : near(overall, securitiesCash),
    ])}`
  )

  const list = (name: string): TigerPosition[] => {
    const raw = responses.get(name) as { items?: TigerPosition[] } | TigerPosition[] | undefined
    return Array.isArray(raw) ? raw : (raw?.items ?? [])
  }
  const securities = list('positions')
  const funds = list('fund positions')
  const rates = new Map(segments.flatMap((s) => s.currencyAssets ?? []).map((a) => [a.currency, a.forexRate]))
  for (const [category, held] of [
    ['S', securities],
    ['F', funds],
  ] as const) {
    const gross = segments.find((segment) => segment.category === category)?.grossPositionValue
    const values = held.map((p) => (p.marketValue ?? Number.NaN) * (rates.get(p.currency ?? 'USD') ?? Number.NaN))
    const sum = values.reduce((total, amount) => total + amount, 0)
    const answer = gross === undefined || Number.isNaN(sum) ? undefined : near(sum, gross)
    print(`segment ${category}: grossPositionValue = its listed holdings: ${yesNo([answer])}`)
  }
  const entries = (responses.get('fund details') as { items?: TigerFundDetail[] } | undefined)?.items ?? []
  for (const [label, answer] of checkFundDetails(entries, account)) print(`fund details: ${label}: ${answer}`)
  const cnh = segments.flatMap((s) => s.currencyAssets ?? []).filter((asset) => asset.currency === 'CNH')
  print(`CNH cash is zero: ${yesNo(cnh.map((asset) => asset.cashBalance === 0))}`)

  const positions = [...securities, ...funds]
  for (const type of [...new Set(positions.map((p) => p.secType))].sort()) {
    const name = CODE.test(type) ? type : '?'
    for (const [label, answer] of checkPositions(positions.filter((p) => p.secType === type))) {
      print(`${name} positions: ${label}: ${answer}`)
    }
  }
}
