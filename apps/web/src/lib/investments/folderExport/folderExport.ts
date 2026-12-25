import type { DbSetting, LokfiDatabase } from '../../db/db'
/**
 * Saves the portfolio exports to a folder of the user's choice after each
 * complete sync. Off until the user turns it on. The rules are in
 * docs/portfolio-folder-export.md.
 */
import type { DbBrokerageSyncRun, DbPortfolioObservation } from '../../db/portfolioHistory'
import { formatPortfolioExport, textExportFilename } from '../exportPortfolio'
import { type ExportFile, historyFilename, jsonFilename, readWithKey, toText } from '../jsonExport'
import { type CurrentExport, buildCurrentExport, buildHistoryExport } from '../jsonExport/buildJsonExport'
import { errorName, mayWrite, readStart, writeFile } from './directory'

const SETTING = 'portfolioFolderExport'

/**
 * What the user agreed to save. Raise it when the files contain a new kind of
 * information: saving then stops until the user has agreed again.
 */
export const EXPORT_SCOPE = 1

export const HISTORY_INTERVALS = [7, 14, 30]

/** Why a complete history file is needed */
export type HistoryReason = 'first' | 'new_codes' | 'file_missing' | 'months_changed' | 'interval' | 'requested'

export type FolderExportProblem =
  /** The browser wants the user to allow the folder again */
  | 'permission'
  | 'folder_missing'
  /** The last sync was incomplete, so there is nothing new that could be trusted */
  | 'sync_incomplete'
  | 'write_failed'

export interface FolderExportState {
  /** Changes with each setup, so that a running export notices a new folder */
  id: string
  paused: boolean
  scope: number
  historyEveryDays: number
  /** Export times of the files Lokfi wrote here on the latest day. Only these may be replaced. */
  ownExports: string[]
  idSpace?: string
  lastSaved?: { exportedAt: string; observationId: string; files: string[] }
  /** The newest history file and the hash of each month in it */
  history?: { exportedAt: string; file: string; months: Record<string, string> }
  /** Set from the moment a history file is due until it is written */
  historyDue?: { reason: HistoryReason; months: string[] }
  problem?: { kind: FolderExportProblem; at: string }
}

export interface FolderExport extends FolderExportState {
  directory: FileSystemDirectoryHandle
}

// ── Settings ────────────────────────────────────────────────────────────────

const toRow = ({ directory, ...state }: FolderExport): DbSetting => ({
  key: SETTING,
  value: JSON.stringify(state),
  directory,
})

/** Null while automatic export is off */
export async function getFolderExport(db: LokfiDatabase): Promise<FolderExport | null> {
  const row = await db.settings.get(SETTING)
  return row?.directory ? { ...(JSON.parse(row.value) as FolderExportState), directory: row.directory } : null
}

/** Turn it on for a folder, or change to another one. The caller shows the user first what is saved. */
export async function turnOnFolderExport(
  db: LokfiDatabase,
  directory: FileSystemDirectoryHandle,
  historyEveryDays: number
): Promise<void> {
  const id = crypto.randomUUID()
  await db.settings.put(toRow({ id, directory, historyEveryDays, paused: false, scope: EXPORT_SCOPE, ownExports: [] }))
}

/** Forget the folder. The files in it stay. */
export async function turnOffFolderExport(db: LokfiDatabase): Promise<void> {
  await db.settings.delete(SETTING)
}

/** Change the stored state, unless it was turned off or set up again meanwhile. */
export async function updateFolderExport(
  db: LokfiDatabase,
  id: string,
  changes: Partial<Omit<FolderExportState, 'id'>>
): Promise<void> {
  await db.transaction('rw', db.settings, async () => {
    const current = await getFolderExport(db)
    if (current?.id === id) await db.settings.put(toRow({ ...current, ...changes }))
  })
}

export const isActive = ({ paused, scope }: FolderExportState) => !paused && scope === EXPORT_SCOPE

// ── Exporting ───────────────────────────────────────────────────────────────

export interface ExportRequest {
  /** Save again even if this snapshot was saved before */
  again?: boolean
  /** Write a complete history file, whether or not one is due */
  withHistory?: boolean
  /** The sync before this reported an error: save nothing and say so */
  syncFailed?: boolean
}

/** For the sync runner. A problem here is shown to the user and must not make the sync look failed. */
export function exportAfterSync(db: LokfiDatabase, succeeded: boolean): void {
  exportToFolder(db, { syncFailed: !succeeded }).catch((error) =>
    console.error('[folder-export] Could not save the export', error)
  )
}

/** Save the files if automatic export is on. What came of it is in the stored state. */
export async function exportToFolder(db: LokfiDatabase, request: ExportRequest = {}): Promise<void> {
  const run = () => exportNow(db, request)
  // Two tabs must not write the same files at once
  if (navigator.locks) await navigator.locks.request('lokfi-folder-export', run)
  else await run()
}

/** Thrown when the user turned saving off, paused it or chose another folder meanwhile */
class Stopped extends Error {}

async function exportNow(db: LokfiDatabase, { again, withHistory, syncFailed }: ExportRequest): Promise<void> {
  const settings = await getFolderExport(db)
  if (!settings || !isActive(settings)) return
  const { id, directory } = settings
  const update = (changes: Partial<FolderExportState>) => updateFolderExport(db, id, changes)
  const stopWith = (kind: FolderExportProblem) => update({ problem: { kind, at: new Date().toISOString() } })

  try {
    if (syncFailed) return await stopWith('sync_incomplete')
    if (!(await mayWrite(directory))) return await stopWith('permission')

    const { key, data, runs } = await db.transaction('rw', db.tables, async () => ({
      ...(await readWithKey(db)),
      runs: await db.brokerageSyncRuns.toArray(),
    }))
    const { snapshot } = data
    if (!snapshot || !isFromCompleteSync(snapshot, runs)) return await stopWith('sync_incomplete')
    if (settings.lastSaved?.observationId === snapshot.id && !again) return await update({ problem: undefined })

    // All files show the same read of the database, and say so with the same time
    const exportedAt = new Date()
    const time = exportedAt.toISOString()
    const current = await buildCurrentExport(data, exportedAt, key)
    const { idSpace } = current.export
    const ownExports = [
      ...(settings.idSpace === idSpace ? settings.ownExports : []).filter(
        (own) => own.slice(0, 10) === time.slice(0, 10)
      ),
      time,
    ]
    await update({ ownExports, idSpace })

    const write = async ({ filename, text }: ExportFile) => {
      const now = await getFolderExport(db)
      if (now?.id !== id || !isActive(now)) throw new Stopped()
      await writeFile(directory, filename, text)
    }

    const requested = withHistory || settings.historyDue?.reason === 'requested'
    const historyDue: FolderExportState['historyDue'] = requested
      ? { reason: 'requested', months: [] }
      : await findHistoryDue(settings, current, time)
    await update({ historyDue })
    if (historyDue) {
      const history = await buildHistoryExport(data, exportedAt, key)
      const file = await freeName(directory, [historyFilename(exportedAt)], ownExports)
      await write({ filename: file[0], text: toText(history) })
      const months = Object.fromEntries(history.months.map(({ month, contentHash }) => [month, contentHash]))
      await update({ history: { exportedAt: time, file: file[0], months }, historyDue: undefined })
    }

    // The JSON comes last: once it is there, everything that belongs to it is there too
    const [textName, jsonName] = await freeName(
      directory,
      [textExportFilename(exportedAt), jsonFilename(exportedAt)],
      ownExports
    )
    await write({ filename: textName, text: formatPortfolioExport(data, exportedAt) })
    const textExport = { ...current.textExport, filename: textName }
    await write({ filename: jsonName, text: toText({ ...current, textExport }) })
    const files = [textName, jsonName]
    await update({ lastSaved: { exportedAt: time, observationId: snapshot.id, files }, problem: undefined })
  } catch (error) {
    if (error instanceof Stopped) return
    const name = errorName(error)
    // The message can contain a path, so only the kind of error is logged
    console.error('[folder-export] Could not save the export:', name)
    await stopWith(
      name === 'NotFoundError' ? 'folder_missing' : name === 'NotAllowedError' ? 'permission' : 'write_failed'
    )
  }
}

/** Whether the snapshot was recorded by the last sync of every broker, and all of these were complete. */
function isFromCompleteSync(snapshot: DbPortfolioObservation, runs: DbBrokerageSyncRun[]): boolean {
  const { sources = [], issues = [] } = snapshot
  const isLatest = (source: string, runId: string) => {
    const own = runs.find(({ id }) => id === runId)
    // A run that finished in the same millisecond counts as later, to be safe
    return own && !runs.some((run) => run.source === source && run.id !== runId && run.finishedAt >= own.finishedAt)
  }
  return (
    sources.length > 0 &&
    !issues.some(({ kind }) => kind === 'not_synced') &&
    sources.every(({ source, syncRunId, status }) => status === 'complete' && isLatest(source, syncRunId))
  )
}

/**
 * The newest history file and the newest current file must always be enough to
 * rebuild everything. So a month that only the history file has must still be
 * the same there.
 */
async function findHistoryDue(
  { directory, history, idSpace, historyEveryDays }: FolderExport,
  current: CurrentExport,
  now: string
): Promise<FolderExportState['historyDue']> {
  if (!history) return { reason: 'first', months: [] }
  if (idSpace !== current.export.idSpace) return { reason: 'new_codes', months: [] }
  // Another program can have deleted or replaced it
  const stored = await readStart(directory, history.file)
  if (stored === null || exportTimeOf(stored) !== history.exportedAt) return { reason: 'file_missing', months: [] }
  const months = current.months
    .filter(({ month, included, contentHash }) => !included && history.months[month] !== contentHash)
    .map(({ month }) => month)
    .sort()
  if (months.length > 0) return { reason: 'months_changed', months }
  const days = (Date.parse(now.slice(0, 10)) - Date.parse(history.exportedAt.slice(0, 10))) / 86_400_000
  return days >= historyEveryDays ? { reason: 'interval', months: [] } : undefined
}

const exportTimeOf = (start: string) =>
  start
    .match(/^\s*"exportedAt": "([^"]+)"|^Exported at: (.+)$/m)
    ?.slice(1)
    .find(Boolean)

/**
 * Names for files that belong together, with a number such as " (1)" when a
 * name is taken. Only files that Lokfi wrote here on the same day are replaced,
 * so a file that was downloaded by hand or belongs to another profile stays.
 */
async function freeName(
  directory: FileSystemDirectoryHandle,
  names: string[],
  ownExports: string[]
): Promise<string[]> {
  for (let number = 0; ; number++) {
    const candidates = number === 0 ? names : names.map((name) => name.replace(/(\.\w+)$/, ` (${number})$1`))
    const starts = await Promise.all(candidates.map((name) => readStart(directory, name)))
    // An interrupted first write leaves an empty file
    if (starts.every((start) => !start || ownExports.includes(exportTimeOf(start) ?? ''))) return candidates
  }
}
