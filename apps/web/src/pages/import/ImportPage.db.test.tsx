import 'fake-indexeddb/auto'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import Dexie from 'dexie'
import { beforeEach, expect, it, vi } from 'vitest'
import { db } from '../../lib/db/db'
import { dumpTables, loadSyntheticProfile } from '../../test/syntheticProfile'
import { ImportPage } from './ImportPage'

vi.mock('../../lib/workers/usePdfWorker', () => ({ usePdfWorker: () => ({ parsePdf: vi.fn() }) }))

const CSV = `Date,Description,Amount
2026-06-20,EXAMPLE CAFE,-8.00
2026-06-20,EXAMPLE CAFE,-8.00
2026-06-21,UNKNOWN PLACE,-3.50`

beforeEach(async () => {
  await db.delete()
  await db.open()
  await loadSyntheticProfile(db)
})

async function importCsv() {
  const file = new File([CSV], 'statement.csv', { type: 'text/csv' })
  file.text = async () => CSV
  const { unmount } = render(<ImportPage />)
  fireEvent.change(screen.getByLabelText('Upload CSV or PDF files'), { target: { files: [file] } })
  const button = await screen.findByRole('button', { name: 'Import All' })
  await waitFor(() => expect(button).toBeEnabled())
  fireEvent.click(button)
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Import All' })).not.toBeInTheDocument())
  unmount()
}

const imported = async () =>
  (await db.transactions.toArray())
    .filter((t) => !t.id.startsWith('bank-'))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ importedAt: _importedAt, ...rest }) => rest)

it('imports a statement, applies rules, and keeps manual categories on a second import', async () => {
  const before = await dumpTables(db)
  await importCsv()

  const first = await imported()
  // Two identical purchases on one day are both genuine and both kept.
  expect(first.map((t) => [t.description, t.transactionValue, t.category]).sort()).toEqual([
    ['EXAMPLE CAFE', -8, 'cat_food'],
    ['EXAMPLE CAFE', -8, 'cat_food'],
    ['UNKNOWN PLACE', -3.5, undefined],
  ])

  await db.transactions.update(first[0].id, { manualCategory: 'cat_custom' })
  await importCsv()
  expect(await imported()).toEqual([{ ...first[0], manualCategory: 'cat_custom' }, ...first.slice(1)])

  // Importing a bank statement changes nothing but bank transactions.
  const after = await dumpTables(db)
  expect({ ...after, transactions: null }).toEqual({ ...before, transactions: null })
})

it('drops missing category IDs independently before applying rules on reimport', async () => {
  await importCsv()
  const rows = await imported()
  const cafe = rows.find((t) => t.description === 'EXAMPLE CAFE')!
  const unknown = rows.find((t) => t.description === 'UNKNOWN PLACE')!
  await db.transactions.update(cafe.id, { manualCategory: 'deleted', category: 'cat_shopping' })
  await db.transactions.update(unknown.id, { manualCategory: 'cat_custom', category: 'deleted' })

  await importCsv()

  const matched = await db.transactions.get(cafe.id)
  expect(matched?.manualCategory).toBeUndefined()
  expect(matched?.category).toBe('cat_food')
  const manual = await db.transactions.get(unknown.id)
  expect(manual?.manualCategory).toBe('cat_custom')
  expect(manual?.category).toBeUndefined()
})

it('does not restore a category deleted concurrently with a reimport', async () => {
  await importCsv()
  const { id } = (await imported()).find((t) => t.description === 'UNKNOWN PLACE')!
  await db.transactions.update(id, { manualCategory: 'cat_custom' })

  // Queue an independent write as soon as the reimport starts reading existing rows.
  const bulkGet = db.transactions.bulkGet.bind(db.transactions)
  let deletion: Promise<void> | undefined
  const read = vi.spyOn(db.transactions, 'bulkGet').mockImplementationOnce((ids) => {
    const pending = bulkGet(ids)
    deletion = Dexie.ignoreTransaction(() =>
      db.transaction('rw', db.transactions, db.categories, async () => {
        await db.categories.delete('cat_custom')
        await db.transactions.update(id, { manualCategory: undefined })
      })
    )
    return pending
  })
  try {
    await importCsv()
    expect(deletion).toBeDefined()
    await deletion
    expect((await db.transactions.get(id))?.manualCategory).toBeUndefined()
  } finally {
    read.mockRestore()
  }
})
