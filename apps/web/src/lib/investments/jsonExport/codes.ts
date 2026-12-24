/**
 * Replaces IDs with codes for the JSON export. The same ID always gets the same
 * code for one key, and a code cannot be turned back into the ID without it.
 */
import type { LokfiDatabase } from '../../db/db'

/** Gives the code for an ID. `prefix` says what kind of thing it is, such as `evt`. */
export type CodeOf = (prefix: string, id: string) => string

const CODE_LENGTH = 24

export const toHex = (bytes: ArrayBuffer | Uint8Array) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')

/** Read the profile's key, or create it for the first JSON export. */
export async function getExportKey(db: LokfiDatabase): Promise<string> {
  return db.transaction('rw', db.exportIdentity, async () => {
    const stored = await db.exportIdentity.get('portfolio')
    if (stored) return stored.key
    const key = toHex(crypto.getRandomValues(new Uint8Array(32)))
    await db.exportIdentity.add({ id: 'portfolio', key, createdAt: new Date().toISOString() })
    return key
  })
}

/**
 * Run `build` with codes. The browser can only calculate them asynchronously,
 * so a first run collects the IDs and a second one gets their codes.
 */
export async function withCodes<T>(key: string, build: (codeOf: CodeOf) => T): Promise<T> {
  const wanted = new Map<string, string>()
  build((prefix, id) => {
    const name = `${prefix}|${id}`
    wanted.set(name, prefix)
    // Different for each ID, so that comparisons in `build` go the same way in both runs
    return name
  })

  const encoder = new TextEncoder()
  const secret = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  const codes = new Map(
    await Promise.all(
      [...wanted].map(async ([name, prefix]) => {
        const signature = await crypto.subtle.sign('HMAC', secret, encoder.encode(name))
        return [name, `${prefix}_${toHex(signature).slice(0, CODE_LENGTH)}`] as const
      })
    )
  )
  return build((prefix, id) => {
    const code = codes.get(`${prefix}|${id}`)
    if (!code) throw new Error('An ID without a code must not be exported.')
    return code
  })
}

/** JSON with sorted keys and no spaces, so that equal contents give equal text */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined)
    entries.sort(([a], [b]) => (a < b ? -1 : 1))
    return `{${entries.map(([name, item]) => `${JSON.stringify(name)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export async function contentHash(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(value)))
  return toHex(digest).slice(0, 32)
}
