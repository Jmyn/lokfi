import { useEffect, useState } from 'react'
import { loadRates } from './loadRates'

export interface UseFxRatesResult {
  rates: Record<string, number> | null
  lastUpdated: string | null
  loading: boolean
  error: string | null
}

/**
 * Hook to fetch and cache FX rates for a given base currency.
 * Uses Frankfurter API as primary source with fallback to open.er-api.com.
 * Caches results in IndexedDB to minimize API calls.
 *
 * @param base - Base currency code (default: USD)
 * @returns Object containing rates, lastUpdated timestamp, loading state, and error message
 */
export function useFxRates(base = 'USD'): UseFxRatesResult {
  const [state, setState] = useState<UseFxRatesResult>({
    rates: null,
    lastUpdated: null,
    loading: true,
    error: null,
  })

  useEffect(() => {
    let cancelled = false

    async function load() {
      const loaded = await loadRates(base).catch(() => null)
      if (cancelled) return
      if (!loaded) {
        setState({
          rates: null,
          lastUpdated: null,
          loading: false,
          error: 'FX rates unavailable. Showing original currencies.',
        })
        return
      }
      const { record, offline } = loaded
      setState({
        rates: record.rates,
        lastUpdated: record.date,
        loading: false,
        error: offline ? `Using cached rates from ${record.date}` : null,
      })
    }

    load()
    return () => {
      cancelled = true
    }
  }, [base])

  return state
}
