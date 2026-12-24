import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { BACKED_UP_TABLES, dumpTables, loadSyntheticProfile, syntheticProfile } from '../../test/syntheticProfile'
import {
  NOT_BACKED_UP,
  buildBackupPayload,
  importBackupPayload,
  normalizeBackupForImport,
  validateBackupShape,
} from './backup'
import { db } from './db'

/** Tables each backup version introduced, on top of the versions before it */
const TABLES_ADDED: Record<number, string[]> = {
  1: ['transactions', 'rules', 'categories', 'customParsers', 'budgets'],
  2: [
    'brokeragePositions',
    'brokeragePositionExtensions',
    'brokerageTransactions',
    'brokerageAccounts',
    'brokerageSyncLog',
    'brokerageCredentials',
  ],
  3: ['brokerageFundDetails'],
  4: ['portfolioBuckets', 'portfolioBucketAssignments'],
  5: ['portfolioSnapshots'],
  6: ['costBasisOverrides'],
  7: [
    'brokerageSyncRuns',
    'portfolioEvents',
    'portfolioEventLinks',
    'portfolioEventOverrides',
    'portfolioObservations',
    'portfolioObservationPositions',
    'portfolioObservationCash',
  ],
  8: ['strategies', 'strategyEntries', 'strategyOutsideBalances'],
}

function backupOfVersion(version: number) {
  const names = Object.entries(TABLES_ADDED)
    .filter(([added]) => Number(added) <= version)
    .flatMap(([, tables]) => tables)
  const tables = Object.fromEntries(names.map((name) => [name, syntheticRows(name)]))
  return { names, file: { version, exportedAt: '2026-07-01T00:00:00.000Z', ...tables } }
}

function syntheticRows(name: string): unknown[] {
  return structuredClone(syntheticProfile[name as keyof typeof syntheticProfile]) as unknown[]
}

/** Tables come back in key order, which is not the order the fixture lists rows in */
function sorted(rows: unknown[]): unknown[] {
  return [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

/** The path a downloaded file takes on its way back in */
async function restore(file: unknown) {
  const parsed = JSON.parse(JSON.stringify(file))
  expect(validateBackupShape(parsed)).toEqual({ valid: true })
  await importBackupPayload(db, normalizeBackupForImport(parsed))
}

beforeEach(async () => {
  await db.delete()
  await db.open()
})

describe('backup and restore against a real database', () => {
  it('restores every table into an empty profile and exports the same data again', async () => {
    await loadSyntheticProfile(db)
    const first = await buildBackupPayload(db)

    await db.delete()
    await db.open()
    await restore(first)

    const tables = await dumpTables(db)
    for (const name of BACKED_UP_TABLES) expect(sorted(tables[name]), name).toEqual(sorted(syntheticProfile[name]))
    const second = await buildBackupPayload(db)
    expect({ ...second, exportedAt: null }).toEqual({ ...first, exportedAt: null })
  })

  it('covers every table that is not left out on purpose', () => {
    const tables = db.tables.map((table) => table.name).filter((name) => !NOT_BACKED_UP.includes(name))
    expect([...BACKED_UP_TABLES].sort()).toEqual(tables.sort())
  })

  it('replaces what was there before instead of merging', async () => {
    await db.transactions.add({
      ...(syntheticRows('transactions')[0] as never as Parameters<typeof db.transactions.add>[0]),
      id: 'only-in-old-profile',
    })
    await restore(backupOfVersion(8).file)
    expect(await db.transactions.get('only-in-old-profile')).toBeUndefined()
  })

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('imports a version %i backup', async (version) => {
    await loadSyntheticProfile(db)
    const { names, file } = backupOfVersion(version)
    await restore(file)

    const tables = await dumpTables(db)
    for (const name of BACKED_UP_TABLES) {
      if (names.includes(name)) {
        expect(sorted(tables[name]), name).toEqual(sorted(syntheticProfile[name]))
      } else if (name === 'portfolioBuckets') {
        expect((tables[name] as { name: string }[]).map((b) => b.name).sort()).toEqual(['Cash', 'Growth', 'Income'])
      } else if (name === 'portfolioObservations' && names.includes('portfolioSnapshots')) {
        // Older backups with daily totals gain a legacy observation for each
        const legacy = syntheticProfile.portfolioObservations.filter(({ status }) => status === 'legacy')
        expect(tables[name], name).toEqual(legacy)
      } else {
        expect(tables[name], name).toEqual([])
      }
    }
  })

  it('leaves the current profile untouched when an import fails part-way', async () => {
    await loadSyntheticProfile(db)
    const before = await dumpTables(db)
    const { file } = backupOfVersion(8)
    // A repeated primary key in the last table fails after all others are written.
    const broken = {
      ...file,
      strategyOutsideBalances: [
        ...syntheticRows('strategyOutsideBalances'),
        ...syntheticRows('strategyOutsideBalances'),
      ],
    }

    await expect(restore(broken)).rejects.toThrow()
    expect(await dumpTables(db)).toEqual(before)
  })
})
