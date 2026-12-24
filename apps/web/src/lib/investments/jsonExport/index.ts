import type { LokfiDatabase } from '../../db/db'
import { formatPortfolioExport } from '../exportPortfolio'
import { buildCurrentExport, buildHistoryExport } from './buildJsonExport'
import { getExportKey } from './codes'
import { readJsonExportData } from './readExportData'

export interface ExportFile {
  filename: string
  text: string
}

const toText = (file: unknown) => `${JSON.stringify(file, null, 2)}\n`
const dateOf = (exportedAt: Date) => exportedAt.toISOString().slice(0, 10)

/** The JSON export, and the text export of exactly the same data. Nothing is fetched or uploaded. */
export async function createJsonExport(db: LokfiDatabase, exportedAt = new Date()) {
  const key = await getExportKey(db)
  const data = await readJsonExportData(db)
  const file = await buildCurrentExport(data, exportedAt, key)
  const json: ExportFile = { filename: `lokfi-portfolio-${dateOf(exportedAt)}.json`, text: toText(file) }
  const text: ExportFile = { filename: file.textExport.filename, text: formatPortfolioExport(data, exportedAt) }
  return { json, text }
}

/** Every month Lokfi has, for a reader that starts or has missed something */
export async function createHistoryExport(db: LokfiDatabase, exportedAt = new Date()): Promise<ExportFile> {
  const key = await getExportKey(db)
  const file = await buildHistoryExport(await readJsonExportData(db), exportedAt, key)
  return { filename: `lokfi-portfolio-history-${dateOf(exportedAt)}.json`, text: toText(file) }
}
