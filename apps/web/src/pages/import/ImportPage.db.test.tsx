import 'fake-indexeddb/auto'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { db } from '../../lib/db/db'
import { dumpTables, loadSyntheticProfile } from '../../test/syntheticProfile'
import { ImportPage } from './ImportPage'

vi.mock('../../lib/workers/usePdfWorker', () => ({ usePdfWorker: () => ({ parsePdf: vi.fn() }) }))

// Whole amounts on purpose: a CSV with decimals is picked up by the Generic PDF parser today.
const CSV = `Date,Description,Amount
2026-06-20,EXAMPLE CAFE,-8
2026-06-20,EXAMPLE CAFE,-8
2026-06-21,UNKNOWN PLACE,-3`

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
    ['UNKNOWN PLACE', -3, undefined],
  ])

  await db.transactions.update(first[0].id, { manualCategory: 'cat_custom' })
  await importCsv()
  expect(await imported()).toEqual([{ ...first[0], manualCategory: 'cat_custom' }, ...first.slice(1)])

  // Importing a bank statement changes nothing but bank transactions.
  const after = await dumpTables(db)
  expect({ ...after, transactions: null }).toEqual({ ...before, transactions: null })
})
