/**
 * Sample reader for the JSON export, for anyone who writes a consumer. It uses
 * nothing from Lokfi. The rules are in docs/portfolio-json-export.md.
 */

interface ExportMonth {
  month: string
  contentHash: string
  open: boolean
  eventCount: number
  included: boolean
  events?: Array<{ id: string; netAmount: number | null }>
}

interface ExportFile {
  format: string
  schemaVersion: string
  kind: string
  export: { exportedAt: string; idSpace: string }
  coverage: { from: string; to: string }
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

// ── Checking a file ─────────────────────────────────────────────────────────

/** JSON with sorted keys and no spaces */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))
    return `{${entries.map(([name, item]) => `${JSON.stringify(name)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** The hash covers the whole month, also fields this reader does not know, except the four that describe it. */
async function hashOf({ contentHash, open, eventCount, included, ...content }: ExportMonth): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(content)))
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  return hex.slice(0, 32)
}

function nextMonth(month: string): string {
  const [year, number] = month.split('-').map(Number)
  return number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, '0')}`
}

const inconsistent = (what: string) => new Error(`This file is inconsistent and was not used: ${what}.`)

/** Throws if the file was cut, changed or put together wrongly. Then none of it can be trusted. */
async function checkMonths({ kind, coverage, months }: ExportFile): Promise<void> {
  const listed = months.map(({ month }) => month).sort()
  if (new Set(listed).size !== listed.length) throw inconsistent('a month is listed twice')
  if (listed[0] !== coverage?.from || listed[listed.length - 1] !== coverage.to) {
    throw inconsistent('months do not match the coverage')
  }
  for (let i = 1; i < listed.length; i++) {
    if (listed[i] !== nextMonth(listed[i - 1])) throw inconsistent(`${nextMonth(listed[i - 1])} is not listed`)
  }

  const eventIds = new Set<string>()
  for (const month of months) {
    if (!month.included) {
      if (kind === 'history') throw inconsistent(`the history leaves out ${month.month}`)
      continue
    }
    if (month.events?.length !== month.eventCount) throw inconsistent(`${month.month} has a wrong number of events`)
    if ((await hashOf(month)) !== month.contentHash) throw inconsistent(`${month.month} does not match its hash`)
    for (const { id } of month.events) {
      if (eventIds.has(id)) throw inconsistent(`${month.month} repeats an event`)
      eventIds.add(id)
    }
  }
}

// ── Reading files ───────────────────────────────────────────────────────────

/**
 * Add a file to what is already known. Reading the same file again changes
 * nothing. If it throws, keep the store you have: it is never changed in place.
 */
export async function readExport(store: ReaderStore, input: unknown): Promise<ReadResult> {
  const file = input as ExportFile
  if (file?.format !== 'lokfi.portfolio') throw new Error('This is not a Lokfi portfolio export.')
  const [major] = String(file.schemaVersion).split('.')
  if (major !== '2') throw new Error(`Format version ${file.schemaVersion} is not supported.`)
  // Fields this reader does not know are ignored: a new one only raises the minor version.
  await checkMonths(file)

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

/** Build everything again from the files alone, in any order, for a reader that keeps no store between runs. */
export async function readAll(files: unknown[]): Promise<ReadResult> {
  const timeOf = (file: unknown) => (file as ExportFile)?.export?.exportedAt ?? ''
  let result: ReadResult = { store: emptyStore(), gaps: [] }
  for (const file of [...files].sort((a, b) => (timeOf(a) < timeOf(b) ? -1 : 1))) {
    result = await readExport(result.store, file)
  }
  return result
}

/** Every event once. Months that are out of date are left out until a history file brings them. */
export const allEvents = (store: ReaderStore) =>
  [...store.months.values()].filter(({ month }) => isUpToDate(store, month)).flatMap(({ events = [] }) => events)

/** Whether a text export shows the same data as a JSON file. Then use only one of them. */
export function isMatchingPair(text: string, json: unknown): boolean {
  const exportedAt = text.match(/^Exported at: (.+)$/m)?.[1]
  return exportedAt !== undefined && exportedAt === (json as ExportFile).export.exportedAt
}
