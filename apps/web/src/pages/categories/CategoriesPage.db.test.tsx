import 'fake-indexeddb/auto'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it } from 'vitest'
import { buildBackupPayload, importBackupPayload } from '../../lib/db/backup'
import { db } from '../../lib/db/db'
import { defaultCategories } from '../../lib/db/seedCategories'
import { CategoriesPage } from './CategoriesPage'

const category = { id: 'custom', name: 'Pets', color: '#abcdef', isIncome: false }

beforeEach(async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
  await db.delete()
  await db.open()
  await db.categories.add(category)
  render(<CategoriesPage />)
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Pets' }))
})

it('lists defaults below custom categories without edit controls', () => {
  fireEvent.click(screen.getByText('Cancel'))
  const [custom, defaults] = screen.getAllByRole('list')
  expect(within(custom).getByText('Pets')).toBeInTheDocument()
  expect(defaults).toHaveAccessibleName('Default categories')
  for (const { name } of defaultCategories) expect(within(defaults).getByText(name)).toBeInTheDocument()
  expect(within(defaults).queryByRole('button')).toBeNull()
})

const base = {
  source: 'ocbc',
  accountNo: 'test',
  description: 'Cafe',
  transactionValue: -12,
  date: '2026-01-01',
  importedAt: '2026-01-02T12:00:00Z',
}

it('counts each transaction once under its displayed category and updates after reassignment', async () => {
  fireEvent.click(screen.getByText('Cancel'))
  const pets = within(screen.getByText('Pets').closest('li')!)
  const home = within(screen.getByText('Home').closest('li')!)
  await pets.findByText('0 transactions')
  await act(async () => {
    await db.transactions.bulkAdd([
      { ...base, id: '1', hash: '1', manualCategory: 'custom', category: 'cat_home' },
      { ...base, id: '2', hash: '2', category: 'cat_home' },
      { ...base, id: '3', hash: '3' },
    ])
  })
  await pets.findByText('1 transaction')
  expect(home.getByText('1 transaction')).toBeInTheDocument()
  await act(async () => {
    await db.transactions.update('1', { manualCategory: undefined })
  })
  await home.findByText('2 transactions')
  expect(pets.getByText('0 transactions')).toBeInTheDocument()
})

it('uncategorises transactions showing the deleted category and preserves other manual assignments', async () => {
  fireEvent.click(screen.getByText('Cancel'))
  await act(async () => {
    await db.transactions.bulkAdd([
      { ...base, id: '1', hash: '1', manualCategory: 'custom', category: 'cat_home' },
      { ...base, id: '2', hash: '2', manualCategory: 'cat_home', category: 'custom' },
      { ...base, id: '3', hash: '3', manualCategory: 'custom', category: 'custom' },
      { ...base, id: '4', hash: '4', category: 'custom' },
    ])
  })
  await screen.findByText('3 transactions')
  for (const id of ['custom', 'cat_home']) {
    await db.rules.add({ id, name: id, category: id, priority: 1, conditions: [], createdAt: base.importedAt })
    await db.budgets.add({ id, categoryId: id, monthlyLimit: 100, updatedAt: base.importedAt })
  }
  const button = await screen.findByRole('button', { name: 'Delete Pets' })
  fireEvent.click(button)
  const dialog = await screen.findByRole('dialog', { name: 'Delete “Pets”?' })
  expect((await within(dialog).findByText('Transactions affected')).nextElementSibling).toHaveTextContent('4')
  fireEvent.click(within(dialog).getByText('Cancel'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(await db.categories.get('custom')).toBeDefined()
  fireEvent.click(button)
  await screen.findByText('Transactions affected')
  fireEvent.click(screen.getByText('Delete permanently'))
  await waitFor(() => expect(button.isConnected).toBe(false))
  await waitFor(() => expect(screen.getAllByText('0 transactions')).toHaveLength(defaultCategories.length - 1))
  expect(await db.categories.get('custom')).toBeUndefined()
  expect(await db.rules.toCollection().primaryKeys()).toEqual(['cat_home'])
  expect(await db.budgets.toCollection().primaryKeys()).toEqual(['cat_home'])
  expect(await db.transactions.toArray()).toEqual([
    { ...base, id: '1', hash: '1' },
    { ...base, id: '2', hash: '2', manualCategory: 'cat_home' },
    { ...base, id: '3', hash: '3' },
    { ...base, id: '4', hash: '4' },
  ])
})

it('stops deletion if a different rule replaces the previewed rule', async () => {
  fireEvent.click(screen.getByText('Cancel'))
  const rule = { id: 'old', name: 'Pets', category: category.id, priority: 1, conditions: [], createdAt: '2026-01-01' }
  await db.rules.add(rule)
  fireEvent.click(screen.getByRole('button', { name: 'Delete Pets' }))
  await screen.findByText('Rules deleted')
  await db.rules.delete(rule.id)
  await db.rules.add({ ...rule, id: 'replacement' })
  fireEvent.click(screen.getByText('Delete permanently'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was deleted')
  expect(await db.categories.get(category.id)).toEqual(category)
  expect(await db.rules.get('replacement')).toBeDefined()
})

it('stops deletion if a budget is added while the dialog is open', async () => {
  fireEvent.click(screen.getByText('Cancel'))
  fireEvent.click(screen.getByRole('button', { name: 'Delete Pets' }))
  await screen.findByText('Budgets deleted')
  await db.budgets.add({ id: 'new', categoryId: category.id, monthlyLimit: 50, updatedAt: '2026-01-01' })
  fireEvent.click(screen.getByText('Delete permanently'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was deleted')
  expect(await db.categories.get(category.id)).toEqual(category)
  expect(await db.budgets.get('new')).toBeDefined()
})

it.each(['PETS', '  Pet care  '])('renames the existing category in place to %s', async (value) => {
  fireEvent.change(screen.getByLabelText('Category name'), { target: { value } })
  fireEvent.click(screen.getByText('Save'))
  await screen.findByRole('button', { name: `Edit ${value.trim()}` })
  expect(await db.categories.get(category.id)).toEqual({ ...category, name: value.trim() })
})

it.each(['Pets', 'Pet care'])('saves a new colour with the name %s', async (name) => {
  fireEvent.change(screen.getByLabelText('Category colour'), { target: { value: '#123abc' } })
  fireEvent.change(screen.getByLabelText('Category name'), { target: { value: name } })
  fireEvent.click(screen.getByText('Save'))
  await waitFor(() =>
    expect(screen.getByText(name).parentElement?.previousElementSibling).toHaveStyle({ backgroundColor: '#123abc' })
  )
  fireEvent.click(await screen.findByRole('button', { name: `Edit ${name}` }))
  expect(screen.getByLabelText('Category colour')).toHaveValue('#123abc')
  expect(await db.categories.get(category.id)).toEqual({ ...category, name, color: '#123abc' })
})

it.each([
  ['Category name', 'Cats'],
  ['Category colour', '#123abc'],
])('rejects a pending %s edit after an identical backup is restored', async (label, value) => {
  const backup = await buildBackupPayload(db)
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
  await act(async () => {
    await importBackupPayload(db, backup)
  })
  fireEvent.click(screen.getByText('Save'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/backup was restored/i)
  expect(await db.categories.get(category.id)).toEqual(category)
})

it('preserves a concurrent rename when saving only the colour', async () => {
  await db.categories.update(category.id, { name: 'Vet' })
  fireEvent.change(screen.getByLabelText('Category colour'), { target: { value: '#123abc' } })
  fireEvent.click(screen.getByText('Save'))
  await screen.findByRole('button', { name: 'Edit Vet' })
  expect(await db.categories.get(category.id)).toEqual({ ...category, name: 'Vet', color: '#123abc' })
})

it('does not overwrite a concurrent change to the same field', async () => {
  await db.categories.update(category.id, { name: 'Vet' })
  fireEvent.change(screen.getByLabelText('Category name'), { target: { value: 'Cats' } })
  fireEvent.click(screen.getByText('Save'))
  expect(await screen.findByRole('alert')).toHaveTextContent('changed elsewhere')
  expect((await db.categories.get(category.id))?.name).toBe('Vet')
})

it('protects built-in names, rejects blanks and discards cancelled edits', async () => {
  expect(screen.queryByRole('button', { name: 'Edit Transport' })).toBeNull()
  fireEvent.change(screen.getByLabelText('Category colour'), { target: { value: '#123abc' } })
  const input = screen.getByLabelText('Category name')
  fireEvent.change(input, { target: { value: '  ' } })
  expect(screen.getByText('Save')).toBeDisabled()
  fireEvent.change(input, { target: { value: ' transport ' } })
  fireEvent.click(screen.getByText('Save'))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByText('Cancel'))
  expect(screen.getByText('Pets')).toBeInTheDocument()
  expect(await db.categories.get(category.id)).toEqual(category)
})
