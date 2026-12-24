/**
 * Sample reader for the JSON export, for anyone who writes a consumer. It uses
 * nothing from Lokfi. The rules are in docs/portfolio-json-export.md.
 */

interface ExportMonth {
  month: string
  contentHash: string
  included: boolean
  events?: Array<{ id: string; netAmount: number | null }>
}

interface ExportFile {
  format: string
  schemaVersion: string
  export: { exportedAt: string; idSpace: string }
  months: ExportMonth[]
}

export interface ReaderStore {
  /** Codes of another ID space cannot be compared with the stored ones */
  idSpace: string | null
  /** When the newest file was exported */
  exportedAt: string
  /** The hash that each month should have, according to the newest file */
  expected: Map<string, string>
  months: Map<string, ExportMonth>
}

export const emptyStore = (): ReaderStore => ({ idSpace: null, exportedAt: '', expected: new Map(), months: new Map() })

export interface ReadResult {
  store: ReaderStore
  /** Months to ask a history file for: never received, or changed since */
  gaps: string[]
}

const isUpToDate = ({ expected, months }: ReaderStore, month: string) =>
  months.get(month)?.contentHash === expected.get(month)

/** Add a file to what is already known. Reading the same file again changes nothing. */
export function readExport(store: ReaderStore, input: unknown): ReadResult {
  const file = input as ExportFile
  if (file?.format !== 'lokfi.portfolio') throw new Error('This is not a Lokfi portfolio export.')
  const [major] = String(file.schemaVersion).split('.')
  if (major !== '2') throw new Error(`Format version ${file.schemaVersion} is not supported.`)
  // Fields this reader does not know are ignored: a new one only raises the minor version.

  const { exportedAt, idSpace } = file.export
  const isKnownSpace = store.idSpace === idSpace
  const isOlder = exportedAt < store.exportedAt
  if (isOlder && !isKnownSpace) throw new Error('This file is older than the stored data and uses other codes.')

  const next: ReaderStore = {
    idSpace,
    exportedAt: isOlder ? store.exportedAt : exportedAt,
    expected: isOlder ? store.expected : new Map(file.months.map(({ month, contentHash }) => [month, contentHash])),
    months: new Map(isKnownSpace ? store.months : []),
  }
  for (const month of file.months) {
    // An older file can still fill a gap, but only with a month that has not changed since.
    if (month.included && (!isOlder || month.contentHash === next.expected.get(month.month))) {
      next.months.set(month.month, month)
    }
  }
  const gaps = [...next.expected.keys()].filter((month) => !isUpToDate(next, month)).sort()
  return { store: next, gaps }
}

/** Every event once. Months that are out of date are left out until a history file brings them. */
export const allEvents = (store: ReaderStore) =>
  [...store.months.values()].filter(({ month }) => isUpToDate(store, month)).flatMap(({ events = [] }) => events)

/** Whether a text export shows the same data as a JSON file. Then use only one of them. */
export function isMatchingPair(text: string, json: unknown): boolean {
  const exportedAt = text.match(/^Exported at: (.+)$/m)?.[1]
  return exportedAt !== undefined && exportedAt === (json as ExportFile).export.exportedAt
}
