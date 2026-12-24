import type { FxRateRecord } from '../db/db'
import { db } from '../db/db'
import { getRates, isStale, storeRates } from './cache'
import { fetchFallbackRates } from './fallback-client'
import { fetchFrankfurterRates } from './frankfurter-client'

/**
 * The newest rates available: today's from the cache, then Frankfurter, then
 * open.er-api.com, then the newest cached ones, however old. Null when there
 * are none at all.
 */
export async function loadRates(base = 'USD'): Promise<{ record: FxRateRecord; offline: boolean } | null> {
  const cached = await getRates(new Date().toISOString().slice(0, 10), base)
  if (cached && !isStale(cached.date)) return { record: cached, offline: false }

  const providers = [
    { provider: 'frankfurter.dev', fetchRates: fetchFrankfurterRates },
    { provider: 'open.er-api.com', fetchRates: fetchFallbackRates },
  ]
  for (const { provider, fetchRates } of providers) {
    try {
      const { date, base: rateBase, rates } = await fetchRates(base)
      const record = { date, base: rateBase, rates, provider }
      await storeRates(record)
      return { record, offline: false }
    } catch {
      // Try the next source
    }
  }

  // Rows from before the fallback date was read correctly have dates like 'Fri, 27 Ma'
  const stored = await db.fxRates.filter((row) => row.base === base && /^\d{4}-\d{2}-\d{2}$/.test(row.date)).toArray()
  if (stored.length === 0) return null
  return { record: stored.reduce((a, b) => (a.date > b.date ? a : b)), offline: true }
}
