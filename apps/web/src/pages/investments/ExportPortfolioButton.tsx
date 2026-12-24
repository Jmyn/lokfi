import { Download } from 'lucide-react'
import { useState } from 'react'
import { db } from '../../lib/db/db'
import { createPortfolioExport } from '../../lib/investments/exportPortfolio'
import { type ExportFile, createHistoryExport, createJsonExport } from '../../lib/investments/jsonExport'

interface ExportChoice {
  label: string
  description: string
  create: () => Promise<ExportFile[]>
}

const CHOICES = {
  text: {
    label: 'Text',
    description:
      'Download all investment holdings, cash, and targets as a text file for analysis or sharing. Nothing is uploaded.',
    create: async () => [await createPortfolioExport(db)],
  },
  json: {
    label: 'JSON for an AI agent',
    description:
      'Download everything in the text file plus your portfolio total, strategies, recent events and known data problems. Notes and account numbers are left out. Nothing is uploaded.',
    create: async () => [(await createJsonExport(db)).json],
  },
  history: {
    label: 'JSON history, all months',
    description:
      'Download every month of events and daily values. An AI agent needs this once at the start, and again when it reports a missing or changed month. Nothing is uploaded.',
    create: async () => [await createHistoryExport(db)],
  },
  both: {
    label: 'Text and JSON, same moment',
    description:
      'Download two files that show the same data. Your browser may ask you to allow several downloads. Nothing is uploaded.',
    create: async () => {
      const { text, json } = await createJsonExport(db)
      return [text, json]
    },
  },
} satisfies Record<string, ExportChoice>

type ChoiceKey = keyof typeof CHOICES

function download({ filename, text }: ExportFile) {
  const type = filename.endsWith('.json') ? 'application/json' : 'text/plain;charset=utf-8'
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  try {
    link.click()
  } finally {
    link.remove()
    // Allow the browser to begin consuming the download before releasing it.
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

export function ExportPortfolioButton({ syncing }: { syncing: boolean }) {
  const [choice, setChoice] = useState<ChoiceKey>('text')
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const disabled = syncing || exporting

  async function handleExport() {
    setExporting(true)
    setError(null)
    try {
      for (const file of await CHOICES[choice].create()) download(file)
    } catch {
      setError('Could not export your portfolio. Please try again.')
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="mb-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button
          type="button"
          onClick={handleExport}
          disabled={disabled}
          aria-describedby="portfolio-export-description"
          className="flex items-center gap-1.5 text-sm font-medium px-3 py-1.5 rounded-full border transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          style={{ borderColor: 'var(--border)' }}
        >
          <Download size={14} />
          {exporting ? 'Exporting...' : 'Export portfolio'}
        </button>
        <select
          aria-label="Export format"
          value={choice}
          onChange={(event) => {
            setChoice(event.target.value as ChoiceKey)
            setError(null)
          }}
          disabled={disabled}
          className="text-sm px-3 py-1.5 rounded-full border text-gray-900 dark:text-white disabled:opacity-50 disabled:cursor-not-allowed"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-sidebar)' }}
        >
          {Object.entries(CHOICES).map(([key, { label }]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <p id="portfolio-export-description" className="text-xs text-gray-500 dark:text-gray-400 basis-full">
          {syncing ? 'Export is available when syncing finishes.' : CHOICES[choice].description}
        </p>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  )
}
