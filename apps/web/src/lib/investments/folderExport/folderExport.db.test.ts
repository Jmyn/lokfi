import 'fake-indexeddb/auto'
import type { Table } from 'dexie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadExportFixture } from '../../../test/exportFixture'
import { FakeDirectory, interrupted, letDatabaseStoreFolders } from '../../../test/fakeDirectory'
import { buildBackupPayload, importBackupPayload, normalizeBackupForImport } from '../../db/backup'
import { db } from '../../db/db'
import { createHistoryExport, createJsonExport } from '../jsonExport'
import { type FolderAccess, allEvents, readFolder } from '../jsonExport/sampleReader'
import {
  exportToFolder,
  getFolderExport,
  turnOffFolderExport,
  turnOnFolderExport,
  updateFolderExport,
} from './folderExport'

const DAY_1 = '2026-12-24T09:00:00.000Z'
const DAY_1_LATER = '2026-12-24T15:00:00.000Z'
const DAY_2 = '2026-12-25T09:00:00.000Z'
const names = (date: string, suffix = '') => [
  `lokfi-portfolio-${date}${suffix}.json`,
  `lokfi-portfolio-${date}${suffix}.txt`,
]
const history = (date: string, suffix = '') => `lokfi-portfolio-history-${date}${suffix}.json`

let folder: FakeDirectory
let restoreClone: () => void

const at = (time: string) => vi.setSystemTime(new Date(time))
const state = async () => (await getFolderExport(db))!
const problem = async () => (await state()).problem?.kind
const parse = (name: string) => JSON.parse(folder.files.get(name)!)

/** What a sync leaves behind: a run, and a snapshot of the stored holdings */
async function finishSync(time: string, status: 'complete' | 'partial' | 'failed' = 'complete') {
  at(time)
  const id = `private-run-${time}`
  const categories = { complete: [], partial: ['transactions'], failed: ['positions', 'account'] }[status]
  await db.brokerageSyncRuns.add({
    id,
    source: 'tiger',
    mode: 'incremental',
    startedAt: time,
    finishedAt: time,
    status,
    failedCategories: categories as never[],
  })
  // Without new holdings, no snapshot is recorded
  if (status === 'failed') return
  const last = await db.portfolioObservations.get('observation:private-2')
  await db.portfolioObservations.add({
    ...last!,
    id: `observation:${id}`,
    capturedAt: time,
    syncRunIds: [id],
    sources: [{ source: 'tiger', syncRunId: id, status, pricedAt: time }],
  })
  for (const table of [db.portfolioObservationPositions, db.portfolioObservationCash] as Table[]) {
    const rows = await table.where('observationId').equals('observation:private-2').toArray()
    await table.bulkAdd(rows.map((row) => ({ ...row, observationId: `observation:${id}` })))
  }
}

async function sync(time: string, status?: 'complete' | 'partial' | 'failed') {
  await finishSync(time, status)
  await exportToFolder(db)
}

/** A listing of two files a page, which hands out raw bytes, as a cloud drive does */
function access(files: Map<string, string> = folder.files) {
  const opened: string[] = []
  const reader: FolderAccess = {
    list: async (page = '0') => {
      const all = [...files.keys()]
      const end = Number(page) + 2
      return { names: all.slice(Number(page), end), ...(end < all.length && { next: String(end) }) }
    },
    open: async (name) => {
      opened.push(name)
      return new TextEncoder().encode(files.get(name)!)
    },
  }
  return { ...reader, opened }
}

/** Everything the profile has, to compare a reader's result with */
async function everyEvent() {
  const { months } = JSON.parse((await createHistoryExport(db)).text)
  return months.flatMap((month: { events: unknown[] }) => month.events)
}

async function expectComplete() {
  const result = await readFolder(access())
  expect(result.gaps).toEqual([])
  const byId = (rows: Array<{ id: string }>) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1))
  expect(byId(allEvents(result.store))).toEqual(byId(await everyEvent()))
  return result
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  restoreClone = letDatabaseStoreFolders()
  folder = new FakeDirectory()
  await db.delete()
  await db.open()
  await loadExportFixture(db)
})

afterEach(() => {
  restoreClone()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('turning it on and off', () => {
  it('writes nothing until the user turns it on, and nothing after it is off', async () => {
    await sync(DAY_1)
    expect(await getFolderExport(db)).toBeNull()
    await turnOnFolderExport(db, folder.asHandle(), 7)
    expect(folder.names).toEqual([])
    await turnOffFolderExport(db)
    await sync(DAY_2)
    expect(folder.names).toEqual([])
  })

  it('writes nothing while paused, or when the files contain more than the user agreed to', async () => {
    await turnOnFolderExport(db, folder.asHandle(), 7)
    const { id } = await state()
    await updateFolderExport(db, id, { paused: true })
    await sync(DAY_1)
    await updateFolderExport(db, id, { paused: false, scope: 0 })
    await sync(DAY_1_LATER)
    expect(folder.names).toEqual([])
  })

  it('stops in the middle when it is turned off or moved to another folder', async () => {
    await turnOnFolderExport(db, folder.asHandle(), 7)
    const other = new FakeDirectory('Other')
    folder.beforeCommit = () => turnOnFolderExport(db, other.asHandle(), 7)
    await sync(DAY_1)
    expect(folder.names).toEqual([history('2026-12-24')])
    expect(await state()).toMatchObject({ ownExports: [] })
    expect((await state()).history).toBeUndefined()
  })

  it('is not part of a backup and survives a restore', async () => {
    await turnOnFolderExport(db, folder.asHandle(), 7)
    const backup = await buildBackupPayload(db)
    expect(JSON.stringify(backup)).not.toContain('Lokfi exports')
    await importBackupPayload(db, normalizeBackupForImport(backup))
    expect((await state()).directory.name).toBe('Lokfi exports')
  })
})

describe('saving after a sync', () => {
  beforeEach(() => turnOnFolderExport(db, folder.asHandle(), 7))

  it('starts with a history file and a matching pair of one read, the JSON last', async () => {
    await sync(DAY_1)
    const [json, text] = names('2026-12-24')
    expect(folder.written).toEqual([history('2026-12-24'), text, json])
    const same = await createJsonExport(db, new Date(DAY_1))
    expect(folder.files.get(json)).toBe(same.json.text)
    expect(folder.files.get(text)).toBe(same.text.text)
    expect(parse(history('2026-12-24')).export.exportedAt).toBe(DAY_1)
    expect(await state()).toMatchObject({ lastSaved: { exportedAt: DAY_1, files: [text, json] } })
    expect(await problem()).toBeUndefined()
    expect(await expectComplete()).toMatchObject({ current: { name: json }, matchingText: text, skipped: [] })
  })

  it('saves each snapshot once, unless the user asks again', async () => {
    await sync(DAY_1)
    folder.written = []
    await exportToFolder(db)
    expect(folder.written).toEqual([])
    at(DAY_1_LATER)
    await exportToFolder(db, { again: true })
    expect(folder.written).toEqual([...names('2026-12-24')].reverse())
  })

  it('replaces its own files of the same day and keeps those of other days', async () => {
    await sync(DAY_1)
    await sync(DAY_1_LATER)
    expect(folder.names).toEqual([...names('2026-12-24'), history('2026-12-24')])
    expect(parse(names('2026-12-24')[0]).export.exportedAt).toBe(DAY_1_LATER)
    await sync(DAY_2)
    expect(folder.names).toHaveLength(5)
    await expectComplete()
  })

  it.each(['partial', 'failed'] as const)(
    'keeps the last files after a %s sync and continues with the next',
    async (status) => {
      await sync(DAY_1)
      const before = new Map(folder.files)
      await sync(DAY_1_LATER, status)
      expect(folder.files).toEqual(before)
      expect(await problem()).toBe('sync_incomplete')
      // Asking again does not turn old data into new
      await exportToFolder(db, { again: true })
      expect(folder.files).toEqual(before)
      await sync(DAY_2)
      expect(await problem()).toBeUndefined()
      await expectComplete()
    }
  )

  it('does nothing without permission and catches up after it is given again', async () => {
    folder.permission = 'prompt'
    await sync(DAY_1)
    expect([folder.names, await problem()]).toEqual([[], 'permission'])
    folder.permission = 'denied'
    await exportToFolder(db)
    expect([folder.names, await problem()]).toEqual([[], 'permission'])
    folder.permission = 'granted'
    await exportToFolder(db)
    expect(await problem()).toBeUndefined()
    await expectComplete()
  })

  it('says when the folder is gone, or when permission ends during a write', async () => {
    folder.exists = false
    await sync(DAY_1)
    expect(await problem()).toBe('folder_missing')
    folder.exists = true
    folder.beforeCommit = () => {
      folder.permission = 'prompt'
      throw Object.assign(new Error(), { name: 'NotAllowedError' })
    }
    await exportToFolder(db)
    expect(await problem()).toBe('permission')
  })
})

describe('interrupted writes', () => {
  beforeEach(() => turnOnFolderExport(db, folder.asHandle(), 7))

  it.each([
    ['the text file', names('2026-12-24')[1]],
    ['the JSON file', names('2026-12-24')[0]],
  ])('keeps valid files when %s fails, and repairs the pair on retry', async (_what, name) => {
    await sync(DAY_1)
    const [json, text] = names('2026-12-24')
    const before = folder.files.get(name)
    folder.beforeCommit = (file) => (file === name ? interrupted() : undefined)
    await sync(DAY_1_LATER)

    expect(folder.files.get(name)).toBe(before)
    expect(await state()).toMatchObject({ lastSaved: { exportedAt: DAY_1 }, problem: { kind: 'write_failed' } })
    const reader = await readFolder(access())
    expect(reader.current?.file.export.exportedAt).toBe(DAY_1)
    expect(reader.matchingText).toBe(name === json ? null : text)

    folder.beforeCommit = () => {}
    await exportToFolder(db)
    expect(await problem()).toBeUndefined()
    expect(folder.names).toEqual([json, text, history('2026-12-24')])
    expect(await expectComplete()).toMatchObject({ current: { name: json }, matchingText: text })
  })

  it('leaves no empty file, says why a history file is needed, and fills one that a crash left', async () => {
    folder.beforeCommit = interrupted
    await sync(DAY_1)
    expect(folder.names).toEqual([])
    expect(await state()).toMatchObject({ historyDue: { reason: 'first' }, problem: { kind: 'write_failed' } })
    folder.files.set(history('2026-12-24'), '')
    folder.beforeCommit = () => {}
    await exportToFolder(db)
    expect(folder.names).toEqual([...names('2026-12-24'), history('2026-12-24')])
    expect((await state()).historyDue).toBeUndefined()
  })

  it('does not report a file as saved that reads back differently', async () => {
    const getFileHandle = folder.getFileHandle
    folder.getFileHandle = async (name, options) => {
      const handle = await getFileHandle(name, options)
      return options?.create
        ? { ...handle, getFile: async () => ({ ...(await handle.getFile()), text: async () => 'cut' }) }
        : handle
    }
    await sync(DAY_1)
    expect(await problem()).toBe('write_failed')
    expect((await state()).lastSaved).toBeUndefined()
  })

  it('remembers a history file that the user asked for until it is written', async () => {
    await sync(DAY_1)
    folder.beforeCommit = interrupted
    at(DAY_2)
    await exportToFolder(db, { again: true, withHistory: true })
    folder.beforeCommit = () => {}
    await exportToFolder(db, { again: true })
    expect(folder.names).toContain(history('2026-12-25'))
  })
})

describe('files that Lokfi did not write here', () => {
  it('keeps them and numbers its own, whatever they contain', async () => {
    const [json, text] = names('2026-12-24')
    // A text export downloaded by hand, and the files of another profile
    folder.files.set(text, 'LOKFI PORTFOLIO\nExported at: 2026-12-24T08:59:50.000Z\n')
    folder.files.set(history('2026-12-24'), 'something else')
    const before = new Map(folder.files)
    await turnOnFolderExport(db, folder.asHandle(), 7)
    await sync(DAY_1)
    for (const [name, contents] of before) expect(folder.files.get(name)).toBe(contents)
    expect(folder.names).toEqual(
      [
        json.replace('.json', ' (1).json'),
        text.replace('.txt', ' (1).txt'),
        text,
        history('2026-12-24'),
        history('2026-12-24', ' (1)'),
      ].sort()
    )
    const [ownJson, ownText] = names('2026-12-24', ' (1)')
    expect(parse(ownJson).textExport.filename).toBe(ownText)
    expect(await expectComplete()).toMatchObject({
      current: { name: ownJson },
      matchingText: ownText,
      otherTexts: [text],
      skipped: [{ name: history('2026-12-24') }],
    })

    // The next sync of the day replaces its own again
    await sync(DAY_1_LATER)
    expect(folder.names).toHaveLength(5)
    expect(parse(ownJson).export.exportedAt).toBe(DAY_1_LATER)
  })
})

describe('refreshing the history file', () => {
  beforeEach(async () => {
    await turnOnFolderExport(db, folder.asHandle(), 7)
    await sync(DAY_1)
    folder.written = []
  })
  const historyWritten = () => folder.written.filter((name) => name.includes('history'))

  it('waits for the interval', async () => {
    await sync('2026-12-30T09:00:00.000Z')
    expect(historyWritten()).toEqual([])
    await sync('2026-12-31T01:00:00.000Z')
    expect(historyWritten()).toEqual([history('2026-12-31')])
  })

  it('refreshes at once after a correction in a month that the current file leaves out', async () => {
    await db.brokerageFundDetails.update('private-entry-T5', { amount: -24000.5 })
    folder.beforeCommit = interrupted
    await sync(DAY_2)
    expect((await state()).historyDue).toEqual({ reason: 'months_changed', months: ['2026-02'] })
    folder.beforeCommit = () => {}
    await exportToFolder(db)
    expect(historyWritten()).toEqual([history('2026-12-25')])
    await expectComplete()
  })

  it('lets a reader notice that saving stopped after the history file', async () => {
    await db.brokerageFundDetails.update('private-entry-T5', { amount: -24000.5 })
    const [json, text] = names('2026-12-24')
    folder.beforeCommit = (name) => (name.includes('history') ? undefined : interrupted())
    await sync(DAY_2)
    // The events are already corrected, but the holdings are those of the day before
    const behind = await readFolder(access())
    expect(behind).toMatchObject({ gaps: [], current: { name: json }, matchingText: text, currentIsBehind: true })
    folder.beforeCommit = () => {}
    await exportToFolder(db)
    expect((await expectComplete()).currentIsBehind).toBe(false)
  })

  it('leaves no gap after months without an export', async () => {
    await updateFolderExport(db, (await state()).id, { historyEveryDays: 365 })
    const [example] = await db.brokerageFundDetails.where('id').equals('private-entry-M1').toArray()
    await db.brokerageFundDetails.add({ ...example, id: 'private-entry-M2', businessDate: '2027-02-03' })
    await sync('2027-04-20T01:00:00.000Z')
    expect(historyWritten()).toHaveLength(1)
    await expectComplete()
  })

  it('writes a new one when it was deleted or the codes changed', async () => {
    folder.files.delete(history('2026-12-24'))
    await sync(DAY_1_LATER)
    expect(historyWritten()).toEqual([history('2026-12-24')])
    // The files of the old codes stay, also those of the same day
    await db.exportIdentity.update('portfolio', { key: 'another-key' })
    at('2026-12-24T16:00:00.000Z')
    await exportToFolder(db, { again: true })
    expect(folder.names).toEqual(
      [
        ...names('2026-12-24'),
        ...names('2026-12-24', ' (1)'),
        history('2026-12-24'),
        history('2026-12-24', ' (1)'),
      ].sort()
    )
    await expectComplete()
  })
})

describe('reading the folder with nothing else', () => {
  beforeEach(() => turnOnFolderExport(db, folder.asHandle(), 7))

  it('goes through all pages and opens only exports', async () => {
    folder.files.set('lokfi-backup.json', '{"private":1}')
    folder.files.set('lokfi-portfolio-notes.json', '{}')
    folder.files.set('lokfi-portfolio-2026-12-01.json.crswap', '')
    await sync(DAY_1)
    const reader = access()
    const { current } = await readFolder(reader)
    expect(current).not.toBeNull()
    expect([...reader.opened].sort()).toEqual([...names('2026-12-24'), history('2026-12-24')])
  })

  it('goes by the time inside, not by the date in a name', async () => {
    // Already 25 December in Singapore, still the 24th in the name
    await sync('2026-12-24T17:00:00.000Z')
    await sync('2026-12-25T01:00:00.000Z')
    const [older, newer] = [names('2026-12-24')[0], names('2026-12-25')[0]]
    const swapped = new Map(folder.files)
    swapped.set(older, folder.files.get(newer)!).set(newer, folder.files.get(older)!)
    const { current, gaps } = await readFolder(access(swapped))
    expect(current).toMatchObject({ name: older, file: { export: { exportedAt: '2026-12-25T01:00:00.000Z' } } })
    expect(gaps).toEqual([])
  })

  it('reports a large history file that was cut, and the months it cannot fill', async () => {
    const example = (await db.brokerageFundDetails.get('private-entry-M1'))!
    await db.brokerageFundDetails.bulkAdd(
      Array.from({ length: 3000 }, (_, i) => ({
        ...example,
        id: `private-many-${i}`,
        amount: -1 - i / 100,
        businessDate: `2021-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      }))
    )
    await sync(DAY_1)
    const name = history('2026-12-24')
    expect(folder.files.get(name)!.length).toBeGreaterThan(1_000_000)
    await expectComplete()

    const cut = new Map(folder.files).set(name, folder.files.get(name)!.slice(0, 500_000))
    const result = await readFolder(access(cut))
    expect(result.skipped.map((file) => file.name)).toEqual([name])
    expect(result.gaps).toContain('2021-01')
    expect(result.current).not.toBeNull()
  })

  it('names the months for which a history file is too old', async () => {
    await sync(DAY_1)
    const old = folder.files.get(history('2026-12-24'))!
    await db.brokerageFundDetails.update('private-entry-T5', { amount: -24000.5 })
    await sync(DAY_2)
    const files = new Map(folder.files)
    files.delete(history('2026-12-25'))
    expect(files.get(history('2026-12-24'))).toBe(old)
    const { gaps, store } = await readFolder(access(files))
    expect(gaps).toEqual(['2026-02'])
    expect(allEvents(store).length).toBeLessThan((await everyEvent()).length)
  })
})
