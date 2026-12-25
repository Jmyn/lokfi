import 'fake-indexeddb/auto'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { db } from '../../lib/db/db'
import { RuleEditorModal } from './RuleEditorModal'
import { RulesPage } from './RulesPage'

beforeEach(async () => {
  await db.delete()
  await db.open()
  await db.transactions.bulkAdd(
    [-501, -500, -499.99, 500, -500].map((transactionValue, i) => ({
      id: String(i),
      hash: String(i),
      source: 'ocbc',
      accountNo: '1234',
      description: i === 4 ? 'Other' : 'Payment XX',
      transactionValue,
      date: '2026-01-01',
      importedAt: '2026-01-02',
    }))
  )
})

it('uses the same tie-break in simulation and on save, then falls back or clears on edit and deletion', async () => {
  const first = {
    id: 'a',
    name: 'Older rule',
    category: 'cat_food',
    priority: 1,
    createdAt: '2026-01-01',
    conditions: [{ field: 'description' as const, operation: 'contains' as const, value: 'xx' }],
  }
  await db.rules.bulkAdd([
    first,
    { ...first, id: 'b', name: 'Newer rule', category: 'cat_income', createdAt: '2026-01-02' },
  ])
  await db.transactions.update('1', { manualCategory: 'cat_transfer' })
  render(<RulesPage />)
  await screen.findByText('Newer rule')
  fireEvent.change(screen.getByPlaceholderText('e.g. GRABFOOD'), { target: { value: 'Payment XX' } })
  fireEvent.click(screen.getByText('Run'))
  expect(screen.getByText('Older rule', { selector: 'strong' })).toBeInTheDocument()

  fireEvent.click(screen.getAllByTitle('Edit rule')[1])
  fireEvent.click(screen.getByText('Save Rule'))
  await waitFor(async () => expect((await db.transactions.get('0'))?.category).toBe('cat_food'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  fireEvent.click(screen.getAllByTitle('Edit rule')[1])
  fireEvent.change(screen.getByDisplayValue('xx'), { target: { value: 'other' } })
  fireEvent.click(screen.getByText('Save Rule'))
  await waitFor(async () => expect((await db.transactions.get('0'))?.category).toBe('cat_income'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
  try {
    fireEvent.click(screen.getAllByTitle('Delete rule')[0])
    await waitFor(async () => expect((await db.transactions.get('0'))?.category).toBeUndefined())
    expect(await db.transactions.get('1')).toMatchObject({ manualCategory: 'cat_transfer' })
    expect((await db.transactions.get('4'))?.category).toBe('cat_food')
  } finally {
    confirm.mockRestore()
  }
})

it.each([
  ['Greater than', 'gt', ['2', '3']],
  ['Greater than or equal to', 'gte', ['1', '2', '3']],
  ['Less than', 'lt', ['0']],
  ['Less than or equal to', 'lte', ['0', '1']],
  ['Equals', 'equals', ['1']],
  ['Between', 'between', ['1', '2']],
] as const)('previews and saves Description AND Amount %s', async (label, operation, ids) => {
  const onClose = vi.fn()
  const { unmount } = render(
    <RuleEditorModal
      draft={{
        name: 'Payment',
        category: 'cat_food',
        priority: 1,
        conditions: [{ field: 'description', operation: 'contains', value: 'xx' }],
      }}
      onClose={onClose}
    />
  )
  fireEvent.click(screen.getByText('Add Condition'))
  fireEvent.change(screen.getAllByDisplayValue('Description')[1], { target: { value: 'transactionValue' } })
  const select = screen.getByRole('option', { name: 'Greater than' }).parentElement!
  if (operation !== 'gt') fireEvent.change(select, { target: { value: operation } })
  expect(select).toHaveDisplayValue(label)
  const [, amount, upper] = screen.getAllByRole('spinbutton')
  fireEvent.change(amount, { target: { value: '-500.00' } })
  if (operation === 'between') {
    expect(screen.queryByText(/matching transaction/i)).toBeNull()
    fireEvent.change(upper, { target: { value: '-499.99' } })
  }
  await screen.findByText(new RegExp(`^${ids.length} matching transaction`))
  fireEvent.click(screen.getByText('Save Rule'))
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  const [rule] = await db.rules.toArray()
  expect(rule.conditions[1]).toEqual({
    field: 'transactionValue',
    operation,
    value: operation === 'between' ? [-500, -499.99] : -500,
  })
  expect(await db.transactions.filter((t) => t.category === 'cat_food').primaryKeys()).toEqual(ids)
  unmount()
  render(<RuleEditorModal rule={rule} onClose={onClose} />)
  await screen.findByText(new RegExp(`^${ids.length} matching transaction`))
  if (operation === 'between') {
    expect(screen.getByLabelText('From')).toHaveValue(-500)
    expect(screen.getByLabelText('To')).toHaveValue(-499.99)
  }
})
