import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { beforeEach, describe, expect, it } from 'vitest'
import { syntheticProfile } from '../../test/syntheticProfile'
import { importBackupPayload, normalizeBackupForImport, validateBackupShape } from './backup'
import { db } from './db'
import { backUpBeforeUpgrade, isUpgradePending } from './pendingUpgrade'

/** The complete schema of database version 11, as released. Do not update it with the app. */
const V11_SCHEMA = {
  transactions: 'id, hash, source, accountNo, date, category, manualCategory, importedAt',
  rules: 'id, priority, category',
  categories: 'id, name',
  settings: 'key',
  customParsers: 'id, headerFingerprint, name, createdAt',
  budgets: 'id, categoryId',
  brokeragePositions: 'id',
  brokeragePositionExtensions: '[positionId+key], positionId',
  brokerageTransactions: 'id, orderId, source, symbol, executedAt',
  brokerageAccounts: 'id, source, currency',
  brokerageSyncLog: '++id, source, category, lastSyncAt, status',
  brokerageCredentials: 'id',
  fxRates: '[date+base]',
  brokerageFundDetails: 'id, source, classifiedType, symbol, businessDate',
  portfolioBuckets: 'id, sortOrder, name',
  portfolioBucketAssignments: 'securityKey, bucketId',
  portfolioSnapshots: 'date',
  costBasisOverrides: 'securityKey',
}

/** The tables version 12 added, as released. Do not update it with the app. */
const V12_SCHEMA = {
  ...V11_SCHEMA,
  brokerageSyncRuns: 'id, source, finishedAt',
  portfolioEvents: 'id, source, type, securityKey, occurredAt',
  portfolioEventLinks: '[eventId+recordTable+recordId], eventId, [recordTable+recordId]',
  portfolioEventOverrides: 'id, eventId',
  portfolioObservations: 'id, capturedAt, valuationDate, status',
  portfolioObservationPositions: '[observationId+positionId], observationId, securityKey',
  portfolioObservationCash: '[observationId+accountId], observationId',
}

/** The tables version 13 added, as released. Do not update it with the app. */
const V13_SCHEMA = {
  ...V12_SCHEMA,
  strategies: 'id',
  strategyEntries: 'id, groupId, date',
  strategyOutsideBalances: 'id, strategyId',
}

/** Leave a version 11 database on disk, with every table or only some filled, and return its rows. */
async function createV11Database(only?: (keyof typeof syntheticProfile)[]) {
  const old = new Dexie('lokfi')
  old.version(11).stores(V11_SCHEMA)
  await old.open()
  if (only) {
    for (const name of only) await old.table(name).bulkAdd(structuredClone(syntheticProfile[name]) as unknown[])
  } else {
    for (const table of old.tables) {
      await table.bulkAdd(
        structuredClone(syntheticProfile[table.name as keyof typeof syntheticProfile] ?? []) as unknown[]
      )
    }
    await old.table('settings').add({ key: 'preferredCurrency', value: 'SGD' })
    await old.table('fxRates').add({ date: '2026-06-01', base: 'USD', rates: { SGD: 1.3 } })
    // Two identical entries: the version 8 clean-up must not run again on them.
    const [entry] = syntheticProfile.brokerageFundDetails
    await old.table('brokerageFundDetails').add({ ...entry, id: 'tiger_fund_identical' })
  }
  const rows = Object.fromEntries(await Promise.all(old.tables.map(async (t) => [t.name, await t.toArray()])))
  old.close()
  return rows as Record<string, unknown[]>
}

async function storedVersion() {
  const stored = await new Dexie('lokfi').open()
  stored.close()
  return stored.verno
}

beforeEach(async () => {
  await db.delete()
})

it.each([
  { version: 12, schema: V12_SCHEMA, backup: 7 },
  { version: 13, schema: V13_SCHEMA, backup: 8 },
])('upgrades a version $version database without changing a row', async ({ version, schema, backup }) => {
  const old = new Dexie('lokfi')
  old.version(version).stores(schema)
  await old.open()
  const before: Record<string, unknown[]> = {}
  for (const table of old.tables) {
    await table.bulkAdd(
      structuredClone(syntheticProfile[table.name as keyof typeof syntheticProfile] ?? []) as unknown[]
    )
    before[table.name] = await table.toArray()
  }
  old.close()

  // The backup has the format that the old app reads and writes
  expect(await backUpBeforeUpgrade()).toMatchObject({ version: backup, portfolioEvents: before.portfolioEvents })
  await db.open()
  expect(db.verno).toBe(14)
  for (const table of db.tables) expect(await table.toArray(), table.name).toEqual(before[table.name] ?? [])
})

describe('upgrading a version 11 database', () => {
  it('keeps every existing row exactly as it was and adds empty tables', async () => {
    const before = await createV11Database()
    await db.open()

    expect(db.verno).toBe(14)
    for (const table of db.tables) expect(await table.toArray(), table.name).toEqual(before[table.name] ?? [])
    expect(db.tables.length).toBe(Object.keys(V11_SCHEMA).length + 11)
  })

  it('offers a backup first, without upgrading, that the old version can restore', async () => {
    const before = await createV11Database()
    expect(await isUpgradePending()).toBe(true)
    const backup = await backUpBeforeUpgrade()

    expect(await storedVersion()).toBe(11)
    // Version 6 is the format the version 11 app reads and writes.
    expect(backup.version).toBe(6)
    expect(backup).not.toHaveProperty('portfolioEvents')
    for (const [name, rows] of Object.entries(before)) {
      if (name !== 'settings' && name !== 'fxRates') expect(backup[name as 'transactions'], name).toEqual(rows)
    }

    expect(validateBackupShape(backup)).toEqual({ valid: true })
    await db.open()
    await importBackupPayload(db, normalizeBackupForImport(backup as unknown as Record<string, unknown>))
    expect(await db.brokerageFundDetails.toArray()).toEqual(before.brokerageFundDetails)
  })

  it.each([
    'brokerageAccounts',
    'budgets',
    'customParsers',
    'portfolioBuckets',
    'portfolioSnapshots',
    'costBasisOverrides',
  ] as const)('offers a backup when only %s has data', async (table) => {
    const before = await createV11Database([table])
    expect(before[table].length).toBeGreaterThan(0)
    expect(await isUpgradePending()).toBe(true)
    expect((await backUpBeforeUpgrade())[table]).toEqual(before[table])
  })

  it('does not ask on a new or already upgraded database', async () => {
    expect(await isUpgradePending()).toBe(false)
    expect(await Dexie.exists('lokfi')).toBe(false)
    await createV11Database()
    await db.open()
    expect(await isUpgradePending()).toBe(false)
  })
})
