import 'fake-indexeddb/auto'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it } from 'vitest'
import { buildBackupPayload, importBackupPayload } from '../../lib/db/backup'
import { db } from '../../lib/db/db'
import { defaultCategories } from '../../lib/db/seedCategories'
import { CategoriesPage } from './CategoriesPage'

const category = { id: 'custom', name: 'Pets', color: '#abcdef', isIncome: false }

beforeEach(async () => {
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
  await waitFor(() => expect(screen.getByText(name).previousElementSibling).toHaveStyle({ backgroundColor: '#123abc' }))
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
