import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../lib/db/db'
import {
  getFolderExport,
  turnOnFolderExport,
  updateFolderExport,
} from '../../lib/investments/folderExport/folderExport'
import { loadExportFixture } from '../../test/exportFixture'
import { FakeDirectory, letDatabaseStoreFolders } from '../../test/fakeDirectory'
import { ExportPortfolioButton } from './ExportPortfolioButton'
import { FolderExportPanel } from './FolderExportPanel'

let folder: FakeDirectory
let restoreClone: () => void
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))

beforeEach(async () => {
  restoreClone = letDatabaseStoreFolders()
  folder = new FakeDirectory()
  await db.delete()
  await db.open()
  await loadExportFixture(db)
  // The snapshot of the fixture, as a complete sync would have recorded it
  await db.brokerageSyncRuns.add({
    id: 'private-2',
    source: 'tiger',
    mode: 'full',
    startedAt: '2026-12-24T01:00:00.000Z',
    finishedAt: '2026-12-24T01:00:05.000Z',
    status: 'complete',
    failedCategories: [],
  })
  await db.portfolioObservations.update('observation:private-2', {
    sources: [{ source: 'tiger', syncRunId: 'private-2', status: 'complete' }],
  })
})

afterEach(() => {
  cleanup()
  restoreClone()
  window.showDirectoryPicker = undefined
  Reflect.deleteProperty(navigator, 'brave')
  vi.restoreAllMocks()
})

describe('without folder access', () => {
  it('explains the Brave setting, and other browsers get the manual export', async () => {
    render(<FolderExportPanel syncing={false} />)
    await click('Set up')
    expect(screen.getByText(/This browser cannot save to a folder/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Choose folder and turn on' })).toBeNull()
    cleanup()

    Object.assign(navigator, { brave: {} })
    render(<FolderExportPanel syncing={false} />)
    await click('Set up')
    expect(screen.getByText('brave://flags/#file-system-access-api')).toBeInTheDocument()
  })

  it('still exports by hand', async () => {
    const downloads: string[] = []
    Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download)
    })
    render(<ExportPortfolioButton syncing={false} />)
    await click('Export portfolio')
    await waitFor(() => expect(downloads).toEqual([expect.stringMatching(/^lokfi-portfolio-.*\.txt$/)]))
  })
})

describe('with folder access', () => {
  it('is off until a folder is chosen, then saves and can be paused, resumed and turned off', async () => {
    window.showDirectoryPicker = async () => folder.asHandle()
    render(<FolderExportPanel syncing={false} />)
    expect(await screen.findByText('Off', { exact: false })).toBeInTheDocument()
    await click('Set up')
    expect(folder.names).toEqual([])

    await click('Choose folder and turn on')
    await waitFor(() => expect(folder.written).toHaveLength(3))
    expect(await screen.findByText(/On, folder "Lokfi exports", last saved/)).toBeInTheDocument()

    await click('Pause')
    expect(await screen.findByText(/Paused, folder/)).toBeInTheDocument()
    await click('Resume')
    expect(await screen.findByText(/On, folder/)).toBeInTheDocument()
    await click('Turn off')
    await waitFor(async () => expect(await getFolderExport(db)).toBeNull())
    expect(folder.names).toHaveLength(3)
  })

  it('stays off when the picker is closed or permission is denied', async () => {
    const picker = vi.fn().mockRejectedValueOnce(Object.assign(new Error(), { name: 'AbortError' }))
    window.showDirectoryPicker = picker
    render(<FolderExportPanel syncing={false} />)
    await click('Set up')
    await click('Choose folder and turn on')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose folder and turn on' })).toBeEnabled())

    folder.permission = 'denied'
    picker.mockResolvedValueOnce(folder.asHandle())
    await click('Choose folder and turn on')
    await waitFor(() => expect(picker).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose folder and turn on' })).toBeEnabled())
    expect(await getFolderExport(db)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('asks for permission again with one click and then saves', async () => {
    window.showDirectoryPicker = async () => folder.asHandle()
    await turnOnFolderExport(db, folder.asHandle(), 7)
    await updateFolderExport(db, (await getFolderExport(db))!.id, {
      problem: { kind: 'permission', at: '2026-12-24T01:00:00.000Z' },
    })
    folder.permission = 'prompt'
    render(<FolderExportPanel syncing={false} />)
    await click('Allow and save')
    await waitFor(() => expect(folder.written).toHaveLength(3))
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })
})
