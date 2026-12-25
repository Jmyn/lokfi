import type { LokfiDatabase } from '../../db/db'
import { formatPortfolioExport } from '../exportPortfolio'
import { buildCurrentExport, buildHistoryExport } from './buildJsonExport'
import { getExportKey } from './codes'
import { type JsonExportData, readJsonExportData } from './readExportData'

export interface ExportFile {
  filename: string
  text: string
}

export const toText = (file: unknown) => `${JSON.stringify(file, null, 2)}\n`
const dateOf = (exportedAt: Date) => exportedAt.toISOString().slice(0, 10)
export const jsonFilename = (exportedAt: Date) => `lokfi-portfolio-${dateOf(exportedAt)}.json`
export const historyFilename = (exportedAt: Date) => `lokfi-portfolio-history-${dateOf(exportedAt)}.json`

/** One transaction, so that restoring a backup cannot put new records under the codes of the old key */
export const readWithKey = (db: LokfiDatabase): Promise<{ key: string; data: JsonExportData }> =>
  db.transaction('rw', db.tables, async () => ({ key: await getExportKey(db), data: await readJsonExportData(db) }))

/** The JSON export, and the text export of exactly the same data. Nothing is fetched or uploaded. */
export async function createJsonExport(db: LokfiDatabase, exportedAt = new Date()) {
  const { key, data } = await readWithKey(db)
  const file = await buildCurrentExport(data, exportedAt, key)
  const json: ExportFile = { filename: jsonFilename(exportedAt), text: toText(file) }
  const text: ExportFile = { filename: file.textExport.filename, text: formatPortfolioExport(data, exportedAt) }
  return { json, text }
}

/** Every month Lokfi has, for a reader that starts or has missed something */
export async function createHistoryExport(db: LokfiDatabase, exportedAt = new Date()): Promise<ExportFile> {
  const { key, data } = await readWithKey(db)
  const file = await buildHistoryExport(data, exportedAt, key)
  return { filename: historyFilename(exportedAt), text: toText(file) }
}
