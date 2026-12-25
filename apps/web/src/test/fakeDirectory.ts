/** A folder in memory that behaves like the browser's, including its failures */

const failure = (name: string) => Object.assign(new Error('private path'), { name })

export class FakeDirectory {
  readonly name: string
  files = new Map<string, string>()
  permission: PermissionState = 'granted'
  /** What the user answers when the browser asks */
  answer: PermissionState = 'granted'
  exists = true
  /** Called before the contents of a file are swapped in. Throw to interrupt the write. */
  beforeCommit: (name: string) => void | Promise<void> = () => {}
  written: string[] = []

  constructor(name = 'Lokfi exports') {
    this.name = name
  }

  queryPermission = async () => this.permission
  requestPermission = async () => {
    if (this.permission === 'prompt') this.permission = this.answer
    return this.permission
  }

  getFileHandle = async (name: string, options?: { create?: boolean }) => {
    if (this.permission !== 'granted') throw failure('NotAllowedError')
    if (!this.exists) throw failure('NotFoundError')
    if (!this.files.has(name)) {
      if (!options?.create) throw failure('NotFoundError')
      this.files.set(name, '')
    }
    return {
      getFile: async () => {
        const text = this.files.get(name)!
        return {
          text: async () => text,
          slice: (from: number, to: number) => ({ text: async () => text.slice(from, to) }),
        }
      },
      createWritable: async () => {
        let pending = ''
        return {
          write: async (text: string) => {
            pending += text
          },
          close: async () => {
            await this.beforeCommit(name)
            this.files.set(name, pending)
            this.written.push(name)
          },
          abort: async () => {},
        }
      },
    }
  }

  removeEntry = async (name: string) => {
    this.files.delete(name)
  }

  get names() {
    return [...this.files.keys()].sort()
  }

  asHandle() {
    return this as unknown as FileSystemDirectoryHandle
  }
}

export const interrupted = () => {
  throw failure('AbortError')
}

/** Real browsers can store a folder in IndexedDB. The copy that fake-indexeddb makes would lose its methods. */
export function letDatabaseStoreFolders() {
  const clone = globalThis.structuredClone
  globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
    const directory = (value as { directory?: unknown } | null)?.directory
    if (!(directory instanceof FakeDirectory)) return clone(value, options)
    return { ...clone({ ...(value as object), directory: undefined }, options), directory }
  }) as typeof structuredClone
  return () => {
    globalThis.structuredClone = clone
  }
}
