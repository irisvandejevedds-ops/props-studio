// A folder on this computer, through the File System Access API (Chrome, Edge and other Chromium browsers).
import { byPath, ConflictError, StorageError, isRelevantPath, basename, dirname, normalizePath, type FileEntry, type ReadResult, type StorageAdapter, type WriteOptions } from './types'

// Only the parts of the API this file uses, so it does not depend on a particular lib.dom version.
interface Handle { kind: 'file' | 'directory'; name: string; isSameEntry?(other: Handle): Promise<boolean>; queryPermission?(d: { mode: string }): Promise<string>; requestPermission?(d: { mode: string }): Promise<string> }
interface FileHandle extends Handle { getFile(): Promise<File>; createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }> }
export interface DirHandle extends Handle {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<DirHandle>
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileHandle>
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>
  entries(): AsyncIterable<[string, FileHandle | DirHandle]>
}

export const supportsLocalFolders = () => typeof window !== 'undefined' && typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'

const SKIP = new Set(['node_modules', '.git', '.github', '.obsidian', '.trash'])
const MAX_DEPTH = 6
const MAX_FILES = 3000

const revisionOf = (f: File) => `${f.lastModified}-${f.size}`
const isMissing = (e: unknown) => e instanceof DOMException && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError')

export class LocalDirectoryAdapter implements StorageAdapter {
  readonly kind = 'local' as const
  readonly autosave = true
  readonly persistent = true
  readonly label: string
  readonly detail = 'Folder on this computer'

  constructor(readonly root: DirHandle) {
    this.label = root.name
  }

  /** Asks the person to choose a folder. Rejects with an AbortError if they cancel. */
  static async pick(): Promise<LocalDirectoryAdapter> {
    const w = window as unknown as { showDirectoryPicker(o: object): Promise<DirHandle> }
    if (!supportsLocalFolders()) throw new StorageError('unsupported', 'This browser cannot open folders. Use Chrome or Edge, or keep your files in the browser or on GitHub.')
    const handle = await w.showDirectoryPicker({ mode: 'readwrite', id: 'raci-studio' })
    return new LocalDirectoryAdapter(handle)
  }

  /**
   * The git branch this folder is on, when it is the top of a git clone, and the branch the clone treats as main.
   * Read from the .git folder (HEAD and the remote's default); anything unreadable means "not known".
   */
  async gitBranch(): Promise<{ branch?: string; main?: string } | undefined> {
    try {
      const git = await this.root.getDirectoryHandle('.git')
      const text = async (dir: DirHandle, ...path: string[]) => {
        let d = dir
        for (const part of path.slice(0, -1)) d = await d.getDirectoryHandle(part)
        return (await (await d.getFileHandle(path[path.length - 1])).getFile()).text()
      }
      const head = /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(await text(git, 'HEAD').catch(() => ''))
      const branch = head?.[1]
      let main = /^ref:\s*refs\/remotes\/[^/]+\/(.+?)\s*$/m.exec(await text(git, 'refs', 'remotes', 'origin', 'HEAD').catch(() => ''))?.[1]
      if (!main) {
        const packed = await text(git, 'packed-refs').catch(() => '')
        for (const name of ['main', 'master']) {
          const loose = await text(git, 'refs', 'heads', name).then(() => true, () => false)
          if (loose || new RegExp(`\\srefs/heads/${name}\\s*$`, 'm').test(packed)) {
            main = name
            break
          }
        }
      }
      return { branch, main }
    } catch {
      return undefined
    }
  }

  /** Makes sure the browser lets us read and write. Must be called from a click when permission has lapsed. */
  async ensurePermission(): Promise<void> {
    const h = this.root
    if (!h.queryPermission) return
    if ((await h.queryPermission({ mode: 'readwrite' })) === 'granted') return
    if (h.requestPermission && (await h.requestPermission({ mode: 'readwrite' })) === 'granted') return
    throw new StorageError('permission', 'The browser has not given access to that folder yet.')
  }

  private async dir(path: string, create: boolean): Promise<DirHandle> {
    let d = this.root
    for (const part of path.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, { create })
    return d
  }

  async list(): Promise<FileEntry[]> {
    const out: FileEntry[] = []
    const walk = async (dir: DirHandle, prefix: string, depth: number) => {
      for await (const [name, h] of dir.entries()) {
        if (out.length >= MAX_FILES) return
        if (h.kind === 'directory') {
          if (depth < MAX_DEPTH && !name.startsWith('.') && !SKIP.has(name)) await walk(h as DirHandle, `${prefix}${name}/`, depth + 1)
        } else if (isRelevantPath(name)) {
          // the stamp lets callers tell which files changed without reading them all again
          const stat = await (h as FileHandle).getFile().then((f) => ({ revision: revisionOf(f), size: f.size }), () => ({}))
          out.push({ path: prefix + name, name, ...stat })
        }
      }
    }
    await walk(this.root, '', 0)
    return out.sort(byPath)
  }

  /** The names of the files directly inside one folder of the root (none when there is no such folder). */
  async filesIn(folder: string): Promise<string[]> {
    try {
      const out: string[] = []
      for await (const [name, h] of (await this.dir(folder, false)).entries()) if (h.kind === 'file') out.push(name)
      return out
    } catch (e) {
      if (isMissing(e)) return []
      throw e
    }
  }

  /** Every file in the folder as bytes, for bringing in a folder of Microsoft files. */
  async readAll(): Promise<Map<string, { bytes: Uint8Array; modified: number }>> {
    const out = new Map<string, { bytes: Uint8Array; modified: number }>()
    let total = 0
    const walk = async (dir: DirHandle, prefix: string, depth: number) => {
      for await (const [name, h] of dir.entries()) {
        if (h.kind === 'directory') {
          if (depth < MAX_DEPTH && !name.startsWith('.') && !SKIP.has(name)) await walk(h as DirHandle, `${prefix}${name}/`, depth + 1)
          continue
        }
        const f = await (h as FileHandle).getFile()
        total += f.size
        if (out.size >= MAX_FILES || total > 500_000_000) throw new StorageError('other', 'That folder is too big to import here.')
        out.set(prefix + name, { bytes: new Uint8Array(await f.arrayBuffer()), modified: f.lastModified })
      }
    }
    await walk(this.root, '', 0)
    return out
  }

  async writeBytes(path: string, data: Uint8Array | string): Promise<void> {
    const p = normalizePath(path)
    const fh = await (await this.dir(dirname(p), true)).getFileHandle(basename(p), { create: true })
    const w = await fh.createWritable()
    await w.write(data as string)
    await w.close()
  }

  async isEmpty(): Promise<boolean> {
    for await (const [name] of this.root.entries()) if (!name.startsWith('.') && name.toLowerCase() !== 'desktop.ini') return false
    return true
  }

  async read(path: string): Promise<ReadResult> {
    const p = normalizePath(path)
    try {
      const fh = await (await this.dir(dirname(p), false)).getFileHandle(basename(p))
      const f = await fh.getFile()
      return { content: await f.text(), revision: revisionOf(f) }
    } catch (e) {
      if (isMissing(e)) throw new StorageError('notfound', `${path} was not found`)
      throw e
    }
  }

  async write(path: string, content: string, opts: WriteOptions = {}) {
    const p = normalizePath(path)
    const dir = await this.dir(dirname(p), true)
    let current: string | undefined
    try {
      current = revisionOf(await (await dir.getFileHandle(basename(p))).getFile())
    } catch (e) {
      if (!isMissing(e)) throw e
    }
    if (current !== undefined && (opts.revision !== undefined ? current !== opts.revision : !opts.overwrite)) {
      throw new ConflictError(p, opts.revision !== undefined ? 'changed' : 'exists')
    }
    const fh = await dir.getFileHandle(basename(p), { create: true })
    const w = await fh.createWritable()
    await w.write(content)
    await w.close()
    return { revision: revisionOf(await fh.getFile()) }
  }

  async remove(path: string, opts: { revision?: string } = {}) {
    const p = normalizePath(path)
    try {
      const dir = await this.dir(dirname(p), false)
      if (opts.revision !== undefined) {
        const cur = revisionOf(await (await dir.getFileHandle(basename(p))).getFile())
        if (cur !== opts.revision) throw new ConflictError(p, 'changed')
      }
      await dir.removeEntry(basename(p))
    } catch (e) {
      if (!isMissing(e)) throw e
    }
  }

  async rename(from: string, to: string, opts: { revision?: string } = {}) {
    const { content } = await this.read(from)
    const out = await this.write(to, content)
    await this.remove(from, opts)
    return out
  }
}

// ---- remembering folders between visits ----
// A folder handle can be kept in IndexedDB. The browser still asks again for permission, but only on a click.

const HDB = 'raci-studio-folders'
const HSTORE = 'folders'

export interface RecentFolder { id: string; name: string; at: number; handle: DirHandle }

function openHandles(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no IndexedDB'))
    const req = indexedDB.open(HDB, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(HSTORE, { keyPath: 'id' })
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

const asPromise = <T,>(req: IDBRequest<T>) => new Promise<T>((res, rej) => ((req.onsuccess = () => res(req.result)), (req.onerror = () => rej(req.error))))

export async function recentFolders(): Promise<RecentFolder[]> {
  try {
    const db = await openHandles()
    const rows = (await asPromise(db.transaction(HSTORE).objectStore(HSTORE).getAll())) as RecentFolder[]
    return rows.sort((a, b) => b.at - a.at)
  } catch {
    return []
  }
}

export async function rememberFolder(handle: DirHandle): Promise<void> {
  try {
    const known = await recentFolders()
    let id: string | undefined
    for (const r of known) if (!id && r.handle.isSameEntry && (await r.handle.isSameEntry(handle).catch(() => false))) id = r.id
    const db = await openHandles()
    const row: RecentFolder = { id: id ?? `f${Date.now().toString(36)}`, name: handle.name, at: Date.now(), handle }
    await asPromise(db.transaction(HSTORE, 'readwrite').objectStore(HSTORE).put(row))
    // keep the list short
    for (const old of known.filter((r) => r.id !== row.id).slice(5)) await forgetFolder(old.id)
  } catch {
    /* remembering is a convenience only */
  }
}

export async function forgetFolder(id: string): Promise<void> {
  try {
    const db = await openHandles()
    await asPromise(db.transaction(HSTORE, 'readwrite').objectStore(HSTORE).delete(id))
  } catch {
    /* ignore */
  }
}
