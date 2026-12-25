/** Access to the folder the user chose, through the browser's File System Access API. */

type PermissionRequest = { mode: 'readwrite' }

/** TypeScript does not know these yet, because not every browser has them */
declare global {
  interface FileSystemHandle {
    queryPermission(request: PermissionRequest): Promise<PermissionState>
    requestPermission(request: PermissionRequest): Promise<PermissionState>
  }
  interface Window {
    showDirectoryPicker?: (options: PermissionRequest & { id: string }) => Promise<FileSystemDirectoryHandle>
  }
  interface Navigator {
    brave?: unknown
  }
}

const READ_WRITE: PermissionRequest = { mode: 'readwrite' }

/** Brave has the picker but turns it off, until the user changes a setting of the browser. */
export function folderSupport(): 'available' | 'brave_setting' | 'unsupported' {
  if (window.showDirectoryPicker) return 'available'
  return navigator.brave ? 'brave_setting' : 'unsupported'
}

/** Ask the user for a folder. Null when they closed the picker. Needs a click. */
export async function pickDirectory(): Promise<FileSystemDirectoryHandle | null> {
  if (!window.showDirectoryPicker) return null
  try {
    return await window.showDirectoryPicker({ id: 'lokfi-export', ...READ_WRITE })
  } catch (error) {
    if (errorName(error) === 'AbortError') return null
    throw error
  }
}

export const mayWrite = async (directory: FileSystemDirectoryHandle) =>
  (await directory.queryPermission(READ_WRITE)) === 'granted'

/** Needs a click, or the browser refuses without asking. */
export const askToWrite = async (directory: FileSystemDirectoryHandle) =>
  (await directory.requestPermission(READ_WRITE)) === 'granted'

export const errorName = (error: unknown) => (error as { name?: unknown } | null)?.name

/** The file, or null when there is none */
async function findFile(directory: FileSystemDirectoryHandle, name: string): Promise<File | null> {
  try {
    return await (await directory.getFileHandle(name)).getFile()
  } catch (error) {
    // NotFoundError also means that the folder itself is gone. Writing then fails with the same error.
    if (errorName(error) === 'NotFoundError') return null
    throw error
  }
}

/** The start of a file, which has its export time. Null when there is no file. */
export async function readStart(directory: FileSystemDirectoryHandle, name: string): Promise<string | null> {
  const file = await findFile(directory, name)
  return file && (await file.slice(0, 20_000).text())
}

/**
 * Write a file and read it back. The browser collects the contents in a
 * temporary file and swaps it in at the end, so after an interruption an
 * existing file still has its old contents.
 */
export async function writeFile(directory: FileSystemDirectoryHandle, name: string, text: string): Promise<void> {
  const isNew = (await findFile(directory, name)) === null
  const handle = await directory.getFileHandle(name, { create: true })
  try {
    const stream = await handle.createWritable()
    try {
      await stream.write(text)
      await stream.close()
    } catch (error) {
      await stream.abort().catch(() => {})
      throw error
    }
    if ((await (await handle.getFile()).text()) !== text) throw new Error('The file differs from what was written.')
  } catch (error) {
    // Creating the file left an empty one
    if (isNew) await directory.removeEntry(name).catch(() => {})
    throw error
  }
}
