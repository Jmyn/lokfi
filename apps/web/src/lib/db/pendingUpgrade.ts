import Dexie from 'dexie'
import { type LokfiBackup, buildBackupPayload } from './backup'
import { db } from './db'

/**
 * Whether opening the app will upgrade a database that already exists.
 *
 * An upgraded database cannot be opened by an older Lokfi build, so this is
 * the last moment to take a backup such a build can restore. The contents are
 * not inspected: asking about an empty profile is harmless, while a list of
 * tables that count as user data could miss one.
 */
export async function isUpgradePending(): Promise<boolean> {
  return withStoredDatabase(async (stored) => stored.verno < db.verno, false)
}

/** Back up the database as it is, without upgrading it. */
export async function backUpBeforeUpgrade(): Promise<LokfiBackup> {
  const backup = await withStoredDatabase<LokfiBackup | null>((stored) => buildBackupPayload(stored), null)
  if (!backup) throw new Error('The existing data could not be read.')
  return backup
}

/** Open the database at whatever version it has. Unlike `db`, this never upgrades it. */
async function withStoredDatabase<T>(read: (stored: Dexie) => Promise<T>, whenAbsent: T): Promise<T> {
  if (!(await Dexie.exists(db.name))) return whenAbsent
  const stored = new Dexie(db.name)
  try {
    await stored.open()
    return await read(stored)
  } finally {
    stored.close()
  }
}
