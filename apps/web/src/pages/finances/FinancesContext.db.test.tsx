import 'fake-indexeddb/auto'
import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, it } from 'vitest'
import { db } from '../../lib/db/db'
import { FinancesFilterProvider, useFinances } from './FinancesContext'

it.each([true, false])('reconciles live category deletion with all selected = %s', async (allSelected) => {
  await db.delete()
  await db.open()
  await db.categories.add({ id: 'pets', name: 'Pets', color: '#abcdef', isIncome: false })
  const ids = await db.categories.toCollection().primaryKeys()
  const selected = ids.filter((id) => allSelected || id !== 'cat_home')
  await db.settings.put({ key: 'dashboard-filters', value: JSON.stringify({ categoryIds: selected, accounts: ['a'] }) })
  const base = {
    source: 'ocbc' as const,
    accountNo: 'a',
    date: '2026-01-01',
    description: 'Cafe',
    transactionValue: -12,
    importedAt: '2026-01-02T12:00:00Z',
  }
  await db.transactions.bulkAdd([
    { ...base, id: '1', hash: '1', category: 'cat_home' },
    { ...base, id: '2', hash: '2' },
    { ...base, id: '3', hash: '3', category: 'cat_transport' },
  ])
  const { result } = renderHook(useFinances, { wrapper: FinancesFilterProvider })
  await waitFor(() => expect(result.current.filters.categoryIds).toEqual(selected))
  await act(async () => {
    await db.categories.delete('pets')
  })
  await waitFor(() => expect(result.current.categories).toHaveLength(ids.length - 1))
  expect(result.current.transactions.map((t) => t.id)).toEqual(allSelected ? ['1', '2', '3'] : ['3'])
  expect(result.current.filters.categoryIds).toEqual(selected.filter((id) => id !== 'pets'))
})
