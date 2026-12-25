import 'fake-indexeddb/auto'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { buildBackupPayload, importBackupPayload } from '../../lib/db/backup'
import { db } from '../../lib/db/db'
import { TransactionsPage } from './TransactionsPage'
import { defaultFilters } from './filterTypes'

vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: React.ReactNode }) => children }))
vi.mock('../ask/AskLokfiContext', () => ({
  useAskLokfiWorkspace: () => {
    const [transactionFilters, setTransactionFilters] = useState(defaultFilters)
    // Simulate a tab that has not yet received the restore notification.
    return { transactionFilters, setTransactionFilters, backupRevision: null }
  },
}))
vi.mock('./AiSuggestions', () => ({
  AiSuggestions: ({ children }: { children: () => React.ReactNode }) => children(),
}))

const pdf = {
  id: 'pdf',
  hash: 'pdf',
  source: 'ocbc-credit',
  accountNo: '****1234',
  description: 'CAFE',
  transactionValue: 12,
  date: '2026-01-01',
  importedAt: '2026-01-02T12:00:00Z',
}
const csv = { ...pdf, id: 'csv', hash: 'csv', source: 'ocbc', transactionValue: -12, manualCategory: 'cat_food' }

beforeEach(async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
  await db.delete()
  await db.open()
  await db.transactions.bulkAdd([pdf, csv, { ...pdf, id: 'second', hash: 'second', description: 'SHOP' }])
})

it('keeps brokerage accessible after deleting every transaction on the Bank tab', async () => {
  await db.brokerageTransactions.add({
    id: 'trade-1',
    source: 'tiger',
    orderId: '1',
    symbol: 'AAA',
    action: 'BUY',
    quantity: 1,
    price: 100,
    currency: 'USD',
    commission: 0,
    executedAt: '2026-01-05T15:00:00.000Z',
  })
  render(<TransactionsPage />)
  await screen.findByText(/BUY AAA/)
  fireEvent.click(screen.getByRole('button', { name: 'Bank' }))
  await screen.findByText('3 total')
  fireEvent.click(screen.getByLabelText('Select all bank transactions on this page'))
  fireEvent.click(screen.getByText('Delete selected'))
  fireEvent.click(screen.getByText('Delete permanently'))
  await screen.findByText('No transactions yet')
  fireEvent.click(screen.getByRole('button', { name: 'Brokerage' }))
  expect(await screen.findByText(/BUY AAA/)).toBeInTheDocument()
  await act(async () => {
    expect(await db.transactions.count()).toBe(0)
  })
})

it('allows cancellation and deletes only the filtered bank rows after confirmation', async () => {
  render(<TransactionsPage />)
  fireEvent.click(await screen.findByRole('button', { name: 'ocbc-credit' }))
  await screen.findByText('2 total')
  fireEvent.click(screen.getByLabelText('Select all bank transactions on this page'))
  fireEvent.click(screen.getByText('Delete selected'))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Delete 2 bank transactions?')).toBeInTheDocument()
  expect(dialog.getAllByText(/ocbc-credit.*Imported/)).toHaveLength(2)
  fireEvent.click(dialog.getByText('Cancel'))
  await act(async () => {
    expect(await db.transactions.count()).toBe(3)
  })
  fireEvent.click(screen.getByText('Delete selected'))
  fireEvent.click(screen.getByText('Delete permanently'))
  await screen.findByText('No transactions match your filters.')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(await db.transactions.toArray()).toEqual([csv])
  expect(screen.queryByText('Delete selected')).not.toBeInTheDocument()
})

const pets = { id: 'pets', name: 'Pets', color: '#abcdef', isIncome: false }

it('rejects a bulk category deleted after selection', async () => {
  await db.categories.add(pets)
  render(<TransactionsPage />)
  fireEvent.click(await screen.findByLabelText(/Select CAFE from ocbc-credit/))
  fireEvent.click(screen.getByText(/Pick a category/))
  fireEvent.click(await screen.findByRole('button', { name: 'Pets' }))
  await act(async () => {
    await db.categories.delete(pets.id)
  })
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  await screen.findByText(/Choose another category/)
  expect(await db.transactions.get(pdf.id)).toEqual(pdf)
  expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
})

it('rejects a suggested rule when its category was deleted in another tab', async () => {
  await db.categories.add(pets)
  render(<TransactionsPage />)
  fireEvent.click((await screen.findAllByText('+ Categorise'))[0])
  fireEvent.click(await screen.findByRole('button', { name: 'Pets' }))
  await screen.findByText(/Create Rule/)
  await act(async () => {
    await db.transactions.where('manualCategory').equals(pets.id).modify({ manualCategory: undefined })
    await db.categories.delete(pets.id)
  })
  fireEvent.click(screen.getByText(/Create Rule/))
  await screen.findByText(/No rule was created/)
  expect(await db.rules.count()).toBe(0)
})

it('bulk categorisation skips a selected row deleted before the write', async () => {
  render(<TransactionsPage />)
  fireEvent.click(await screen.findByLabelText(/Select CAFE from ocbc-credit/))
  fireEvent.click(screen.getByLabelText(/Select SHOP from ocbc-credit/))
  fireEvent.click(screen.getByText(/Pick a category/))
  fireEvent.click(await screen.findByRole('button', { name: 'Transport' }))

  const update = db.transactions.bulkUpdate.bind(db.transactions)
  const write = vi
    .spyOn(db.transactions, 'bulkUpdate')
    .mockImplementationOnce((changes) => db.transactions.delete(pdf.id).then(() => update(changes)))
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(screen.queryByText('Delete selected')).not.toBeInTheDocument())
    await screen.findByText('2 total')
    expect(await db.transactions.get(pdf.id)).toBeUndefined()
    expect((await db.transactions.get('second'))?.manualCategory).toBe('cat_transport')
    expect(await db.transactions.get(csv.id)).toEqual(csv)
  } finally {
    write.mockRestore()
  }
})

it('rejects a pending deletion after restoring an identical backup in another tab', async () => {
  const backup = await buildBackupPayload(db)
  const { unmount } = render(<TransactionsPage />)
  fireEvent.click(await screen.findByLabelText(/Select CAFE from ocbc-credit/))
  fireEvent.click(screen.getByText('Delete selected'))
  await act(async () => {
    await importBackupPayload(db, backup)
  })
  fireEvent.click(screen.getByText('Delete permanently'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/backup was restored/i)
  expect(screen.getByText('Delete permanently')).toBeDisabled()
  unmount()
  expect(await db.transactions.toArray()).toEqual(backup.transactions)
})

it('aborts the whole deletion if another import replaces a reviewed transaction', async () => {
  render(<TransactionsPage />)
  fireEvent.click(await screen.findByLabelText(/Select CAFE from ocbc-credit/))
  fireEvent.click(screen.getByLabelText(/Select SHOP from ocbc-credit/))
  fireEvent.click(screen.getByText('Delete selected'))
  await act(async () => {
    await db.transactions.update(pdf.id, { source: 'ocbc', importedAt: '2026-01-03T12:00:00Z' })
  })
  fireEvent.click(screen.getByText('Delete permanently'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was deleted')
  expect(await db.transactions.count()).toBe(3)
})
