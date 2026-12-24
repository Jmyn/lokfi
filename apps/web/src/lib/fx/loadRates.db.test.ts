import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'
import { db } from '../db/db'
import { loadRates } from './loadRates'

const respond = (byHost: Record<string, unknown>) =>
  vi.stubGlobal('fetch', async (url: string) => {
    const body = byHost[new URL(url).hostname]
    if (!body) throw new TypeError('Failed to fetch')
    return { ok: true, json: async () => body }
  })

beforeEach(async () => {
  await db.delete()
  await db.open()
})

it('records the provider and stores the rates', async () => {
  respond({ 'api.frankfurter.dev': { date: '2026-12-22', base: 'USD', rates: { SGD: 1.3 } } })
  const record = { date: '2026-12-22', base: 'USD', rates: { SGD: 1.3 }, provider: 'frankfurter.dev' }
  expect(await loadRates()).toEqual({ record, offline: false })
  expect(await db.fxRates.toArray()).toEqual([record])
})

it('reads the date of the second provider', async () => {
  respond({
    'open.er-api.com': {
      time_last_update_utc: 'Tue, 22 Dec 2026 00:00:01 +0000',
      base_code: 'USD',
      rates: { USD: 1, SGD: 1.3 },
    },
  })
  expect((await loadRates())?.record).toMatchObject({ date: '2026-12-22', provider: 'open.er-api.com' })
})

it('uses the newest stored rates when offline and ignores rows with an unreadable date', async () => {
  respond({})
  await db.fxRates.bulkAdd([
    { date: '2026-12-21', base: 'USD', rates: { SGD: 1.31 } },
    { date: '2026-12-18', base: 'USD', rates: { SGD: 1.32 } },
    { date: 'Fri, 27 Ma', base: 'USD', rates: { SGD: 9 } },
  ])
  expect(await loadRates()).toMatchObject({ record: { date: '2026-12-21' }, offline: true })
})

it('returns null when there are no rates at all', async () => {
  respond({})
  expect(await loadRates()).toBeNull()
})
