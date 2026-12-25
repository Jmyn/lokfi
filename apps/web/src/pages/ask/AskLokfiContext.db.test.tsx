import 'fake-indexeddb/auto'
import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, it } from 'vitest'
import { db } from '../../lib/db/db'
import { AskLokfiProvider, useAskLokfiWorkspace } from './AskLokfiContext'

it('removes deleted categories from workspace filters while Transactions is unmounted', async () => {
  await db.delete()
  await db.open()
  await db.categories.add({ id: 'pets', name: 'Pets', color: '#abcdef', isIncome: false })
  const { result } = renderHook(useAskLokfiWorkspace, { wrapper: AskLokfiProvider })
  await waitFor(() => expect(result.current.backupRevision).toBeNull())
  act(() => {
    result.current.setTransactionFilters((filters) => ({
      ...filters,
      categoryId: 'pets',
      excludedCategoryIds: ['pets', 'cat_transport', '__uncategorised__'],
      description: 'Cafe',
    }))
  })
  expect(result.current.transactionFilters.categoryId).toBe('pets')
  const before = result.current.transactionFilters
  await act(async () => {
    await db.categories.delete('pets')
  })
  await waitFor(() => expect(result.current.transactionFilters.categoryId).toBe(''))
  expect(result.current.transactionFilters.excludedCategoryIds).toEqual(['cat_transport', '__uncategorised__'])
  expect(result.current.transactionFilters.description).toBe('Cafe')

  // Ask Lokfi Undo restores a snapshot after the live category query has already updated.
  act(() => result.current.setTransactionFilters(before))
  expect(result.current.transactionFilters.categoryId).toBe('')
  expect(result.current.transactionFilters.excludedCategoryIds).toEqual(['cat_transport', '__uncategorised__'])
  act(() => result.current.setTransactionFilters({ ...before, categoryIds: ['pets'] }))
  expect(result.current.transactionFilters.categoryIds).toBeUndefined()
  act(() => result.current.setTransactionFilters({ ...before, categoryIds: [] }))
  expect(result.current.transactionFilters.categoryIds).toEqual([])
})
