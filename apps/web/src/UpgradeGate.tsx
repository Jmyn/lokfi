import { Download } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { StorageManager } from './lib/db/StorageManager'
import { backUpBeforeUpgrade, isUpgradePending } from './lib/db/pendingUpgrade'
import { downloadJson } from './lib/downloadJson'

/**
 * Offers a backup before the database is upgraded. The upgrade itself happens
 * when `children` first use the database, so they render only afterwards.
 */
export function UpgradeGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<'checking' | 'ask' | 'ready'>('checking')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    isUpgradePending()
      .catch(() => false) // the app reports a database it cannot open itself
      .then((pending) => setState(pending ? 'ask' : 'ready'))
  }, [])

  async function handleBackUp() {
    setError(null)
    try {
      downloadJson(await backUpBeforeUpgrade(), 'lokfi-backup-before-update.json')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The backup failed.')
      return
    }
    setState('ready')
    await StorageManager.recordExportEvent()
  }

  if (state === 'checking') return null
  if (state === 'ready') return children

  return (
    <div className="min-h-screen flex items-center justify-center px-5" style={{ backgroundColor: 'var(--bg)' }}>
      <div
        className="max-w-md rounded-xl border p-6 space-y-4"
        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
      >
        <h1 className="font-serif text-xl text-gray-900 dark:text-white">Back up before updating</h1>
        <p className="text-sm text-gray-600 dark:text-gray-400">
          This version of Lokfi adds new tables to your local database. Your existing data stays as it is, but older
          versions of Lokfi cannot open the database afterwards. A backup lets you go back.
        </p>
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <button
            onClick={handleBackUp}
            className="inline-flex items-center gap-1.5 text-sm font-medium px-4 py-2 rounded-full text-white"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            <Download className="w-4 h-4" />
            Download backup and continue
          </button>
          <button
            onClick={() => setState('ready')}
            className="text-sm font-medium px-4 py-2 rounded-full border text-gray-700 dark:text-gray-300"
            style={{ borderColor: 'var(--border)' }}
          >
            Continue without backup
          </button>
        </div>
      </div>
    </div>
  )
}
