import { useLiveQuery } from 'dexie-react-hooks'
import { Pencil, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { getBackupRestoreRevision } from '../../lib/db/backup'
import { db } from '../../lib/db/db'
import { type DbCategory, defaultCategories } from '../../lib/db/seedCategories'
import { DeleteCategoryDialog } from './DeleteCategoryDialog'

const defaultIds = new Set(defaultCategories.map((category) => category.id))

export function CategoriesPage() {
  const usage = useLiveQuery(async () => {
    const counts = new Map<string, number>()
    await db.transactions.each(({ manualCategory, category }) => {
      const id = manualCategory ?? category
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
    })
    return counts
  }, [])
  const categories = useLiveQuery(async () => {
    const [all, backupRevision] = await db.transaction('r', db.categories, db.settings, () =>
      Promise.all([db.categories.toArray(), getBackupRestoreRevision(db)])
    )
    all.sort((a, b) => a.name.localeCompare(b.name))
    return {
      backupRevision,
      custom: all.filter(({ id }) => !defaultIds.has(id)),
      defaults: all.filter(({ id }) => defaultIds.has(id)),
    }
  }, [])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<{ category: DbCategory; backupRevision: string | null } | null>(null)

  return (
    <div className="mx-auto max-w-3xl px-4 py-10 text-gray-900 dark:text-gray-100 sm:px-6">
      <h1 className="font-serif text-2xl">Categories</h1>
      <p className="mt-1 mb-6 text-sm text-gray-500 dark:text-gray-400">
        Rename, recolour or delete categories you created. Renaming or changing a colour keeps all assignments.
      </p>
      {deleting && <DeleteCategoryDialog {...deleting} onClose={() => setDeleting(null)} />}
      <h2 id="custom-categories" className="mb-2 text-sm font-semibold">
        Your categories
      </h2>
      <ul
        aria-labelledby="custom-categories"
        className="rounded-xl border text-sm"
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
      >
        {!categories ? (
          <li className="p-5">Loading categories…</li>
        ) : categories.custom.length === 0 ? (
          <li className="p-5">
            You have no custom categories yet. To create one, type a new name in the category picker on a transaction
            and choose Create.
          </li>
        ) : (
          categories.custom.map((category) => (
            <li
              key={category.id}
              className="flex items-center gap-3 border-b px-4 py-3 last:border-0"
              style={{ borderColor: 'var(--border)' }}
            >
              {editingId === category.id ? (
                <CategoryForm
                  category={category}
                  backupRevision={categories.backupRevision}
                  onClose={() => setEditingId(null)}
                />
              ) : (
                <>
                  <CategoryLabel category={category} count={usage && (usage.get(category.id) ?? 0)} />
                  <button
                    type="button"
                    aria-label={`Edit ${category.name}`}
                    title="Edit"
                    className="rounded-lg p-2.5 hover:bg-gray-100 disabled:opacity-40 dark:hover:bg-gray-800"
                    style={{ color: 'var(--accent-text)' }}
                    disabled={editingId !== null}
                    onClick={() => setEditingId(category.id)}
                  >
                    <Pencil size={16} />
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${category.name}`}
                    title="Delete"
                    className="rounded-lg p-2.5 text-red-600 hover:bg-red-50 disabled:opacity-40 dark:text-red-400 dark:hover:bg-red-950"
                    disabled={editingId !== null}
                    onClick={() => setDeleting({ category, backupRevision: categories.backupRevision })}
                  >
                    <Trash2 size={16} />
                  </button>
                </>
              )}
            </li>
          ))
        )}
      </ul>
      {categories && categories.defaults.length > 0 && (
        <>
          <div className="mt-8 mb-2 flex items-center gap-2">
            <h2 id="default-categories" className="text-sm font-semibold">
              Default categories
            </h2>
            <span className="text-xs text-gray-500 dark:text-gray-400">Read-only</span>
          </div>
          <ul
            aria-labelledby="default-categories"
            className="rounded-xl border text-sm"
            style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
          >
            {categories.defaults.map((category) => (
              <li
                key={category.id}
                className="flex items-center gap-3 border-b px-4 py-3 last:border-0"
                style={{ borderColor: 'var(--border)' }}
              >
                <CategoryLabel category={category} count={usage && (usage.get(category.id) ?? 0)} />
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

function CategoryLabel({ category, count }: { category: DbCategory; count: number | undefined }) {
  return (
    <>
      <span className="size-3 shrink-0 rounded-full" style={{ backgroundColor: category.color }} />
      <div className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <span className="min-w-0 break-words font-medium">{category.name}</span>
        {count !== undefined && (
          <span className="shrink-0 text-xs tabular-nums text-gray-500 dark:text-gray-400">
            {count.toLocaleString()} {count === 1 ? 'transaction' : 'transactions'}
          </span>
        )}
      </div>
    </>
  )
}

function selectName(input: HTMLInputElement | null) {
  input?.select()
}

function CategoryForm({
  category,
  backupRevision,
  onClose,
}: {
  category: DbCategory
  backupRevision: string | null
  onClose: () => void
}) {
  const [original] = useState({ ...category, backupRevision })
  const [draft, setDraft] = useState(category.name)
  const [color, setColor] = useState(category.color)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const name = draft.trim()
  const nameChanged = name !== original.name
  const colorChanged = color !== original.color

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (!name || saving || (!nameChanged && !colorChanged)) return
    setSaving(true)
    try {
      const message = await db.transaction('rw', db.categories, db.settings, async () => {
        if ((await getBackupRestoreRevision(db)) !== original.backupRevision) {
          return 'A backup was restored. Cancel and reopen the category to edit it.'
        }
        const current = await db.categories.get(original.id)
        if (
          !current ||
          (nameChanged && current.name !== original.name) ||
          (colorChanged && current.color !== original.color)
        ) {
          return 'This category changed elsewhere. Cancel and reopen it to see the latest changes.'
        }
        if (nameChanged) {
          const matches = await db.categories.where('name').equalsIgnoreCase(name).toArray()
          if (matches.some((match) => match.id !== original.id)) return 'A category with this name already exists.'
        }
        await db.categories.update(original.id, {
          ...(nameChanged && { name }),
          ...(colorChanged && { color }),
        })
      })
      if (message) setError(message)
      else onClose()
    } catch {
      setError('Could not save the category. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={save} className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className="relative mr-2 size-3 shrink-0 rounded-full hover:ring-2 focus-within:ring-2 ring-offset-2"
          style={{ backgroundColor: color }}
        >
          <input
            type="color"
            aria-label="Category colour"
            title="Choose category colour"
            value={color}
            disabled={saving}
            onChange={(event) => setColor(event.target.value)}
            className="absolute -inset-3 size-9 cursor-pointer opacity-0"
          />
        </span>
        <input
          ref={selectName}
          aria-label="Category name"
          value={draft}
          disabled={saving}
          onChange={(event) => {
            setDraft(event.target.value)
            setError('')
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') onClose()
          }}
          className="min-w-0 flex-auto rounded-lg border bg-transparent px-3 py-2"
          style={{ borderColor: 'var(--border)' }}
        />
        <button type="button" disabled={saving} onClick={onClose} className="rounded-lg px-3 py-2">
          Cancel
        </button>
        <button
          type="submit"
          disabled={saving || !name || (!nameChanged && !colorChanged)}
          className="rounded-lg px-4 py-2 font-medium text-white disabled:opacity-50"
          style={{ backgroundColor: 'var(--accent)' }}
        >
          Save
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </form>
  )
}
