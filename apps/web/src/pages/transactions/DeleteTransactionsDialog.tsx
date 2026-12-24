import { useEffect, useRef, useState } from 'react'
import { getBackupRestoreRevision } from '../../lib/db/backup'
import { type DbTransaction, db } from '../../lib/db/db'

interface Props {
  transactions: DbTransaction[]
  backupRevision: string | null
  onCancel: () => void
  onDeleted: () => void
}

export function DeleteTransactionsDialog({ transactions, backupRevision, onCancel, onDeleted }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])

  async function confirmDelete() {
    setSaving(true)
    try {
      const ids = transactions.map((txn) => txn.id)
      const result = await db.transaction('rw', db.transactions, db.settings, async () => {
        // A restore can replace the dataset with identical rows before this tab refreshes.
        if ((await getBackupRestoreRevision(db)) !== backupRevision) return 'restored'
        // Another import can replace an ID with a row from a different source.
        const current = await db.transactions.bulkGet(ids)
        const unchanged = transactions.every((txn, i) => {
          const row = current[i]
          return (
            row?.importedAt === txn.importedAt &&
            row.source === txn.source &&
            row.accountNo === txn.accountNo &&
            row.date === txn.date &&
            row.description === txn.description &&
            row.transactionValue === txn.transactionValue &&
            row.manualCategory === txn.manualCategory
          )
        })
        if (!unchanged) return 'changed'
        await db.transactions.bulkDelete(ids)
        return 'deleted'
      })
      if (result !== 'deleted') {
        const reason = result === 'restored' ? 'A backup was restored.' : 'The selection changed.'
        setError(`${reason} Nothing was deleted. Cancel and review the transactions again.`)
        return
      }
    } catch {
      setError('Could not delete transactions. Nothing was deleted. Cancel and try again.')
      return
    } finally {
      setSaving(false)
    }
    onDeleted()
  }

  const count = transactions.length
  return (
    <dialog
      ref={dialog}
      aria-labelledby="delete-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!saving) onCancel()
      }}
      className="m-auto w-full max-w-xl rounded-xl p-5 shadow-xl backdrop:bg-black/50 text-gray-900 dark:text-white"
      style={{ backgroundColor: 'var(--bg)' }}
    >
      <h2 id="delete-title" className="font-serif text-xl">
        Delete {count} bank transaction{count === 1 ? '' : 's'}?
      </h2>
      <p className="mt-2 text-sm">Check the source and import time before deleting. This cannot be undone.</p>
      <ul className="my-4 max-h-[45vh] overflow-auto divide-y divide-gray-400/30">
        {transactions.map((txn) => (
          <li key={txn.id} className="py-2 text-sm">
            <div className="flex justify-between gap-3">
              <span className="break-all">{txn.description}</span>
              <span className="font-mono">{txn.transactionValue.toFixed(2)}</span>
            </div>
            <p className="text-xs text-gray-600 dark:text-gray-300">
              {txn.date} · {txn.source} · {txn.accountNo} · Imported {new Date(txn.importedAt).toLocaleString()}
            </p>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-3 text-sm">
        <button disabled={saving} onClick={onCancel} className="rounded-full px-4 py-2">
          Cancel
        </button>
        <button
          disabled={saving || !!error}
          onClick={confirmDelete}
          className="rounded-full bg-red-600 px-4 py-2 font-medium text-white hover:bg-red-700 disabled:opacity-50"
        >
          {saving ? 'Deleting…' : 'Delete permanently'}
        </button>
      </div>
    </dialog>
  )
}
