/**
 * Works out what each strategy holds from its dated entries. Pure functions;
 * the rules are in docs/portfolio-strategies.md.
 */
import type { AssetRef, DbStrategyEntry, StrategyPlace } from '../../db/strategyRecords'
import { parseOcc } from '../exportPortfolioActivity'

export const UNIT_TOLERANCE = 1e-6
/** Half a cent: amounts are entered and reported in cents */
export const AMOUNT_TOLERANCE = 0.005

/** Sums of decimals pick up binary noise; far finer than any unit or amount */
export const tidy = (value: number) => Number(value.toFixed(10)) + 0

/** Only an option needs its contract; other identifiers repeat the symbol. */
export function holdingAsset(source: string, securityKey: string, identifier?: string): AssetRef {
  const contract = parseOcc(identifier) ? identifier?.replace(/\s+/g, ' ').trim() : undefined
  return { kind: 'holding', source, securityKey, ...(contract ? { identifier: contract } : {}) }
}

export function cashAsset(source: string, currency: string, segType?: string): AssetRef {
  return { kind: 'cash', source, ...(segType ? { segType } : {}), currency }
}

export const assetKey = (asset: AssetRef) =>
  asset.kind === 'cash'
    ? ['cash', asset.source, asset.segType ?? '', asset.currency].join('|')
    : ['holding', asset.source, asset.securityKey, asset.identifier ?? ''].join('|')

export const placeKey = (place: StrategyPlace) =>
  [place.strategyId, [...(place.holds ?? [])].sort().join('+'), place.heldByBroker ? 'broker' : ''].join('|')

/** What one place holds of one asset */
export interface PlaceBalance {
  asset: AssetRef
  measure: DbStrategyEntry['measure']
  currency?: string
  place: StrategyPlace
  /** Units are signed like the holding */
  quantity: number
}

/** An entry that takes more out of a place than there was */
export interface LedgerProblem {
  entry: DbStrategyEntry
  place: StrategyPlace
  /** What the place held at that point */
  held: number
}

export const compareEntries = (a: DbStrategyEntry, b: DbStrategyEntry) =>
  a.date.localeCompare(b.date) ||
  a.createdAt.localeCompare(b.createdAt) ||
  a.groupId.localeCompare(b.groupId) ||
  a.seq - b.seq

/** Apply all entries that were not undone, in order of date. */
export function replayEntries(entries: DbStrategyEntry[]): { balances: PlaceBalance[]; problem?: LedgerProblem } {
  const balances = new Map<string, PlaceBalance>()
  let problem: LedgerProblem | undefined

  const add = (entry: DbStrategyEntry, place: StrategyPlace, change: number, leaving: boolean) => {
    const { asset, measure, currency } = entry
    const key = [assetKey(asset), measure, placeKey(place)].join('|')
    const held = balances.get(key)?.quantity ?? 0
    const after = tidy(held + change)
    const tolerance = measure === 'units' ? UNIT_TOLERANCE : AMOUNT_TOLERANCE
    if (!problem && !isPossible(entry, held, after, leaving, tolerance, balances.values())) {
      problem = { entry, place, held }
    }
    if (Math.abs(after) <= (measure === 'units' ? 1e-9 : tolerance)) balances.delete(key)
    else balances.set(key, { asset, measure, currency, place, quantity: after })
  }

  for (const entry of entries.filter(({ deletedAt }) => !deletedAt).sort(compareEntries)) {
    if (entry.kind === 'split') {
      for (const balance of balances.values()) {
        if (balance.measure === 'units' && assetKey(balance.asset) === assetKey(entry.asset)) {
          balance.quantity = tidy(balance.quantity * (entry.ratio ?? 1))
        }
      }
      continue
    }
    if (entry.from) add(entry, entry.from, -entry.quantity, true)
    if (entry.to) add(entry, entry.to, entry.quantity, false)
  }
  return { balances: [...balances.values()], problem }
}

function isPossible(
  { asset, measure, quantity }: DbStrategyEntry,
  held: number,
  after: number,
  leaving: boolean,
  tolerance: number,
  others: Iterable<PlaceBalance>
): boolean {
  if (measure === 'amount') return after >= -tolerance
  if (leaving && held * quantity <= 0 && Math.abs(quantity) > tolerance) return false
  if (held !== 0) return held * after >= 0 || Math.abs(after) <= tolerance
  // One holding is either long or short, so a sale cannot open the opposite side of what others hold.
  return ![...others].some(
    (other) =>
      other.measure === 'units' && assetKey(other.asset) === assetKey(asset) && other.quantity * after < -tolerance
  )
}
