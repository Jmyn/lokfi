import { useEffect, useState } from 'react'
import { getBackupRestoreRevision } from '../../lib/db/backup'
import { db } from '../../lib/db/db'
import { type DbCategory, defaultCategories } from '../../lib/db/seedCategories'
import { DeleteDialog } from '../DeleteDialog'

interface Props {
  category: DbCategory
  backupRevision: string | null
  onClose: () => void
}

function links(id: string) {
  return {
    transactions: db.transactions.where('manualCategory').equals(id).or('category').equals(id),
    rules: db.rules.where('category').equals(id),
    budgets: db.budgets.where('categoryId').equals(id),
  }
}

async function previewDeletion(id: string) {
  const { transactions, rules, budgets } = links(id)
  // Dexie's OR query can interleave its two index scans differently on each read.
  const assignments: string[] = []
  const [, linkedRules, linkedBudgets] = await Promise.all([
    transactions.each(({ id, importedAt, manualCategory, category }) => {
      assignments.push(JSON.stringify([id, importedAt, manualCategory, category]))
    }),
    rules.toArray(),
    budgets.toArray(),
  ])
  return {
    counts: [assignments.length, linkedRules.length, linkedBudgets.length],
    snapshot: JSON.stringify([assignments.sort(), linkedRules, linkedBudgets]),
  }
}

export function DeleteCategoryDialog({ category, backupRevision, onClose }: Props) {
  const { id, name } = category
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewDeletion>>>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    db.transaction('r', db.transactions, db.rules, db.budgets, () => previewDeletion(id))
      .then(setPreview)
      .catch(() => setError('Could not load category details. Cancel and try again.'))
  }, [id])

  async function confirmDelete() {
    if (!preview || saving || defaultCategories.some((item) => item.id === id)) return
    setSaving(true)
    try {
      const message = await db.transaction(
        'rw',
        [db.categories, db.transactions, db.rules, db.budgets, db.settings],
        async () => {
          if ((await getBackupRestoreRevision(db)) !== backupRevision) return 'A backup was restored.'
          const current = await db.categories.get(id)
          const latest = await previewDeletion(id)
          if (current?.name !== name || latest.snapshot !== preview.snapshot) {
            return 'The category or its assignments changed.'
          }
          const { transactions, rules, budgets } = links(id)
          await transactions.modify((transaction) => {
            // Clear the stored rule assignment even when it was hidden by the deleted manual category.
            transaction.category = undefined
            if (transaction.manualCategory === id) transaction.manualCategory = undefined
          })
          await rules.delete()
          await budgets.delete()
          await db.categories.delete(id)
        }
      )
      if (message) {
        setError(`${message} Nothing was deleted. Cancel and review the category again.`)
        return
      }
    } catch {
      setError('Could not delete the category. Nothing was deleted. Cancel and try again.')
      return
    } finally {
      setSaving(false)
    }
    onClose()
  }

  return (
    <DeleteDialog
      title={`Delete “${name}”?`}
      saving={saving}
      error={error}
      disabled={!preview}
      onCancel={onClose}
      onConfirm={confirmDelete}
    >
      <p className="mt-2 text-sm">
        Transactions showing this category will become Uncategorised. Other manual assignments will stay in place. This
        cannot be undone.
      </p>
      {preview ? (
        <dl className="my-4 divide-y divide-gray-400/30">
          {['Transactions affected', 'Rules deleted', 'Budgets deleted'].map((label, index) => (
            <div key={label} className="flex justify-between gap-3 py-2 text-sm">
              <dt>{label}</dt>
              <dd className="font-mono">{preview.counts[index]}</dd>
            </div>
          ))}
        </dl>
      ) : (
        !error && <p className="my-4 text-sm">Checking assignments…</p>
      )}
    </DeleteDialog>
  )
}
