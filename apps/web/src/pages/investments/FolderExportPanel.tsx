import { useLiveQuery } from 'dexie-react-hooks'
import { FolderSync } from 'lucide-react'
import { useEffect, useState } from 'react'
import { db } from '../../lib/db/db'
import { askToWrite, folderSupport, pickDirectory } from '../../lib/investments/folderExport/directory'
import {
  EXPORT_SCOPE,
  type FolderExport,
  type FolderExportProblem,
  HISTORY_INTERVALS,
  type HistoryReason,
  exportToFolder,
  getFolderExport,
  isActive,
  turnOffFolderExport,
  turnOnFolderExport,
  updateFolderExport,
} from '../../lib/investments/folderExport/folderExport'
import { type ExportFile, createHistoryExport, createJsonExport } from '../../lib/investments/jsonExport'
import { border, buttonClass, muted } from './investmentUi'

const BRAVE_SETTING = 'brave://flags/#file-system-access-api'

const PROBLEMS: Record<FolderExportProblem, string> = {
  permission:
    'Your browser needs your permission to use the folder again. If it offers "Allow on every visit", choose that.',
  folder_missing: 'The folder was not found. Put it back, or choose another one.',
  sync_incomplete:
    'Nothing new was saved, because the last sync did not update everything. The files saved before are unchanged. Lokfi tries again after the next sync.',
  write_failed:
    'The files could not be saved. The ones saved before are still valid. Check that the disk has space and that no other program has the files open.',
}

const HISTORY_REASONS: Record<HistoryReason, string> = {
  first: 'the folder has none yet',
  new_codes: 'the codes in the files changed, for example after restoring a backup',
  file_missing: 'the last one is no longer in the folder',
  months_changed: 'older months changed',
  interval: 'the last one is old enough to be refreshed',
  requested: 'you asked for one',
}

const FILES = [
  { name: 'lokfi-portfolio-DATE.txt', contents: 'Holdings, cash, targets and recent activity as text.' },
  {
    name: 'lokfi-portfolio-DATE.json',
    contents:
      'The same moment for an AI agent, plus your total, strategies, recent events and known data problems. Notes and account numbers are left out.',
  },
  {
    name: 'lokfi-portfolio-history-DATE.json',
    contents:
      'Every month of events and daily values. Saved at the start, at the interval below, and sooner when older months change.',
  },
]

const time = (at: string) => new Date(at).toLocaleString()

export function FolderExportPanel({ syncing }: { syncing: boolean }) {
  const saved = useLiveQuery(() => getFolderExport(db), [])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (saved === undefined) return null

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch {
      setError('That did not work. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  const support = folderSupport()
  const needsAttention = saved && isActive(saved) && (saved.problem || support !== 'available')
  return (
    <section aria-label="Automatic export" className="mb-6 rounded-xl border px-4 py-3 text-sm" style={border}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-2">
          <FolderSync size={16} className="shrink-0" />
          <span>
            <span className="font-medium">Automatic export:</span> {summary(saved)}
          </span>
        </p>
        <button
          type="button"
          className={buttonClass}
          style={border}
          aria-expanded={open}
          onClick={() => setOpen((shown) => !shown)}
        >
          {open ? 'Close' : saved ? 'Manage' : 'Set up'}
        </button>
      </div>

      {needsAttention && (
        <Problem saved={saved} supported={support === 'available'} disabled={busy || syncing} run={run} />
      )}
      {error && (
        <p role="alert" className="mt-2 text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      {open && (
        <div className="mt-4 space-y-4 border-t pt-4" style={border}>
          {support !== 'available' && <Unsupported braveSetting={support === 'brave_setting'} />}
          {(support === 'available' || saved) && (
            <Settings saved={saved} supported={support === 'available'} disabled={busy || syncing} run={run} />
          )}
        </div>
      )}
    </section>
  )
}

function summary(saved: FolderExport | null): string {
  if (!saved) return 'Off'
  const folder = `folder "${saved.directory.name}"`
  const last = saved.lastSaved ? `last saved ${time(saved.lastSaved.exportedAt)}` : 'nothing saved yet'
  if (saved.scope !== EXPORT_SCOPE) return `Stopped until you agree to the new contents, ${folder}, ${last}`
  return `${saved.paused ? 'Paused' : 'On'}, ${folder}, ${last}`
}

interface ActionProps {
  supported: boolean
  disabled: boolean
  run: (action: () => Promise<unknown>) => Promise<void>
}

function Problem({ saved, supported, disabled, run }: ActionProps & { saved: FolderExport }) {
  const kind = saved.problem?.kind
  // The browser only asks for permission directly after a click, so this comes before anything else
  const retry = () =>
    run(async () => {
      if (await askToWrite(saved.directory)) await exportToFolder(db, { again: true })
    })
  return (
    <div role="status" className="mt-2 flex flex-wrap items-center gap-3 text-amber-700 dark:text-amber-400">
      <p className="basis-64 grow">
        {supported && kind ? PROBLEMS[kind] : 'This browser no longer lets Lokfi use folders, so nothing is saved.'}
      </p>
      {supported && kind !== 'sync_incomplete' && (
        <button type="button" className={buttonClass} style={border} disabled={disabled} onClick={retry}>
          {kind === 'permission' ? 'Allow and save' : 'Try again'}
        </button>
      )}
    </div>
  )
}

function Unsupported({ braveSetting }: { braveSetting: boolean }) {
  if (!braveSetting) {
    return (
      <p>
        This browser cannot save to a folder. Chrome, Edge and Brave on a computer can. Export portfolio above works in
        every browser.
      </p>
    )
  }
  return (
    <div className="space-y-2">
      <p>Brave can save to a folder, but this is turned off until you allow it once:</p>
      <ol className="list-decimal space-y-1 pl-5">
        <li>
          Copy <code className="select-all break-all">{BRAVE_SETTING}</code> into the address bar.
        </li>
        <li>Set "File System Access API" to Enabled.</li>
        <li>Choose Relaunch, then come back to this page.</li>
      </ol>
      <p className={muted}>
        This applies to all websites. Each one still has to ask you before it can open a file or folder. Without it, use
        Export portfolio above.
      </p>
    </div>
  )
}

function Settings({ saved, supported, disabled, run }: ActionProps & { saved: FolderExport | null }) {
  const [days, setDays] = useState(saved?.historyEveryDays ?? HISTORY_INTERVALS[0])
  const update = (changes: Parameters<typeof updateFolderExport>[2]) =>
    saved ? updateFolderExport(db, saved.id, changes) : Promise.resolve()

  const chooseFolder = () =>
    run(async () => {
      const directory = await pickDirectory()
      if (!directory || !(await askToWrite(directory))) return
      await turnOnFolderExport(db, directory, days)
      await exportToFolder(db)
    })
  const save = (request: Parameters<typeof exportToFolder>[1]) =>
    run(async () => {
      if (!saved) return
      if (await askToWrite(saved.directory)) await exportToFolder(db, request)
      else await update({ problem: { kind: 'permission', at: new Date().toISOString() } })
    })
  const resume = () =>
    run(async () => {
      if (!saved || !(await askToWrite(saved.directory))) return
      await update({ paused: false, scope: EXPORT_SCOPE })
      await exportToFolder(db)
    })

  return (
    <>
      <div className="space-y-2">
        <p>After each complete sync, Lokfi saves these files to a folder that you choose:</p>
        <ul className="space-y-1">
          {FILES.map(({ name, contents }) => (
            <li key={name}>
              <code>{name}</code> <span className={muted}>{contents}</span>
            </li>
          ))}
        </ul>
        <Preview disabled={disabled} run={run} />
      </div>

      <label className="flex flex-wrap items-center gap-2">
        Refresh the history file every
        <select
          value={days}
          onChange={(event) => {
            setDays(Number(event.target.value))
            void run(() => update({ historyEveryDays: Number(event.target.value) }))
          }}
          className="rounded border px-2 py-1 text-gray-900 dark:text-white"
          style={{ ...border, backgroundColor: 'var(--bg-sidebar)' }}
        >
          {HISTORY_INTERVALS.map((interval) => (
            <option key={interval} value={interval}>
              {interval} days
            </option>
          ))}
        </select>
      </label>

      {saved && <Status saved={saved} />}

      <ul className={`list-disc space-y-1 pl-5 ${muted}`}>
        <li>
          The files contain your real holdings and amounts. Anyone who can open the folder can read them, and so can a
          cloud service that copies it.
        </li>
        <li>
          Lokfi only knows that the files are on this computer. It cannot see whether Google Drive or another service
          has uploaded them.
        </li>
        <li>
          Lokfi saves only when it syncs, and it syncs when you open Investments. While it is closed, nothing is saved.
        </li>
        <li>
          Lokfi replaces only files that it saved here on the same day, and never deletes any. You can delete old ones,
          but keep the newest of each kind.
        </li>
      </ul>

      <div className="flex flex-wrap gap-2">
        {supported && (
          <button type="button" className={buttonClass} style={border} disabled={disabled} onClick={chooseFolder}>
            {saved ? 'Change folder' : 'Choose folder and turn on'}
          </button>
        )}
        {saved && isActive(saved) && (
          <>
            {supported && (
              <>
                <button
                  type="button"
                  className={buttonClass}
                  style={border}
                  disabled={disabled}
                  onClick={() => save({ again: true })}
                >
                  Save now
                </button>
                <button
                  type="button"
                  className={buttonClass}
                  style={border}
                  onClick={() => save({ again: true, withHistory: true })}
                >
                  Save with full history
                </button>
              </>
            )}
            <button
              type="button"
              className={buttonClass}
              style={border}
              onClick={() => run(() => update({ paused: true }))}
            >
              Pause
            </button>
          </>
        )}
        {saved && !isActive(saved) && supported && (
          <button type="button" className={buttonClass} style={border} disabled={disabled} onClick={resume}>
            {saved.scope === EXPORT_SCOPE ? 'Resume' : 'Agree and resume'}
          </button>
        )}
        {saved && (
          <button
            type="button"
            className={buttonClass}
            style={border}
            onClick={() => run(() => turnOffFolderExport(db))}
          >
            Turn off
          </button>
        )}
      </div>
    </>
  )
}

function Status({ saved: { lastSaved, history, historyDue } }: { saved: FolderExport }) {
  return (
    <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
      <dt className="font-medium">Last saved</dt>
      <dd>{lastSaved ? `${time(lastSaved.exportedAt)}: ${lastSaved.files.join(', ')}` : 'Nothing yet'}</dd>
      <dt className="font-medium">History file</dt>
      <dd>{history ? `${time(history.exportedAt)}: ${history.file}` : 'Nothing yet'}</dd>
      {historyDue && (
        <>
          <dt className="font-medium">Still needed</dt>
          <dd>
            A new history file, because {HISTORY_REASONS[historyDue.reason]}
            {historyDue.months.length > 0 && ` (${historyDue.months.join(', ')})`}. Lokfi writes it the next time it can
            save.
          </dd>
        </>
      )}
    </dl>
  )
}

/** The real files as they would be saved now, each to open in a tab */
function Preview({ disabled, run }: Pick<ActionProps, 'disabled' | 'run'>) {
  const [files, setFiles] = useState<Array<{ filename: string; size: number; url: string }>>([])
  useEffect(() => () => files.forEach(({ url }) => URL.revokeObjectURL(url)), [files])

  const show = () =>
    run(async () => {
      const at = new Date()
      const { text, json } = await createJsonExport(db, at)
      const toLink = ({ filename, text }: ExportFile) => {
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
        return { filename, size: blob.size, url: URL.createObjectURL(blob) }
      }
      setFiles([text, json, await createHistoryExport(db, at)].map(toLink))
    })
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className={buttonClass} style={border} disabled={disabled} onClick={show}>
        Preview the files
      </button>
      {files.map(({ filename, size, url }) => (
        <a key={url} href={url} target="_blank" rel="noreferrer" className="underline">
          {filename} ({Math.ceil(size / 1024).toLocaleString('en-US')} KB)
        </a>
      ))}
    </div>
  )
}
