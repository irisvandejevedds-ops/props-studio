// The state of the open process and of where it is kept: opening, saving, autosave,
// edit conflicts and the three kinds of workspace (this browser, a folder, a GitHub repository).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildCatalog, hasProcessLinks, lookupFor, type CatalogEntry } from './catalog'
import { importText } from './codecs'
import { useHistory } from './history'
import { dayOf, keepBackup } from './backups'
import { withRefs } from './refs'
import { importMs, isMsDrawingPath } from './codecs/msImport'
import { blankProcess, parseProcess, serialize, slug, uniqueId } from './model'
import { useSettings } from './settings'
import { withLegend } from './legend'
import { SAMPLE_NAME, sampleFile, type Template } from './templates'
import { BrowserAdapter } from './storage/browser'
import { GitHubAdapter, saveConnection, type GitHubConfig } from './storage/github'
import { LocalDirectoryAdapter, rememberFolder, type RecentFolder } from './storage/local'
import {
  ConflictError, basename, byPath, describeError, dirname, isHistoryFile, isProcessPath, isWorkspaceFile, normalizePath,
  type FileEntry, type StorageAdapter, type WriteOptions,
} from './storage/types'
import type { ProcessFile, WorkspaceFile } from './types'
import { WORKSPACE_FILE, blankWorkspace, parseWorkspace, serializeWorkspace } from './workspace'
import { historyPathFor } from './versions'
import { useKit } from './ui/kit'

interface DocMeta {
  open: boolean
  path?: string
  revision?: string
  /** What was last written to the store. null while the process has never been saved. */
  saved: ProcessFile | null
}

export type SaveStatus = 'saved' | 'saving' | 'unsaved' | 'failed'

const NONE: DocMeta = { open: false, saved: null }
const EMPTY = blankProcess()
const SEEDED = 'raci.seeded'

const wasSeeded = () => {
  try {
    return window.localStorage.getItem(SEEDED) === '1'
  } catch {
    return false
  }
}
const markSeeded = () => {
  try {
    window.localStorage.setItem(SEEDED, '1')
  } catch {
    /* fine */
  }
}
const aborted = (e: unknown) => e instanceof DOMException && e.name === 'AbortError'

/** A file name in the folder that no other file uses, such as ops/new-hire.raci.json or new-hire-2.raci.json */
export function freePath(entries: FileEntry[], folder: string, base: string): string {
  const taken = new Set(entries.map((e) => e.path.toLowerCase()))
  const name = slug(base, 'process')
  const make = (n: number) => `${folder ? `${folder}/` : ''}${name}${n > 1 ? `-${n}` : ''}.raci.json`
  let n = 1
  while (taken.has(make(n).toLowerCase())) n++
  return make(n)
}

/** The file list without the workspace file and the version history files, which are not processes and have their own places. */
const withoutWorkspace = (list: FileEntry[]) => list.filter((e) => !isWorkspaceFile(e.path) && !isHistoryFile(e.path))

interface WorkspaceMeta {
  /** What was last read from or written to the store. null while there is no workspace file yet. */
  saved: WorkspaceFile | null
  revision?: string
  /** The file exists but could not be read. It is never overwritten. */
  problem?: string
}
const NO_WS: WorkspaceMeta = { saved: null }
const EMPTY_WS = blankWorkspace()

export interface SaveOptions {
  /** save under a different path */
  as?: string
  message?: string
  /** an automatic save: never asks anything */
  silent?: boolean
}

export function useStudio() {
  const { settings, set: setSettings } = useSettings()
  // the legend given to processes made or brought in here
  const standard = useRef(settings.defaultLegend)
  standard.current = settings.defaultLegend
  const kit = useKit()
  const history = useHistory<ProcessFile>(EMPTY)
  const [meta, setMeta] = useState<DocMeta>(NONE)
  const [adapter, setAdapter] = useState<StorageAdapter | null>(null)
  const [entries, setEntries] = useState<FileEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [wsError, setWsError] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string>()
  const [savedAt, setSavedAt] = useState<number>()
  const [workspace, setWorkspace] = useState<WorkspaceFile>(EMPTY_WS)
  const [wsMeta, setWsMeta] = useState<WorkspaceMeta>(NO_WS)
  const [wsSaving, setWsSaving] = useState(false)
  const [wsSaveError, setWsSaveError] = useState<string>()
  const [catalogRead, setCatalogRead] = useState<CatalogEntry[]>([])
  const [catalogState, setCatalogState] = useState<'idle' | 'loading' | 'ready'>('idle')

  const file = history.value
  // every block and line gets its short key as soon as anything is changed
  const edit = useCallback<typeof history.set>((change, ...rest) => history.set((f) => withRefs(change(withRefs(f))), ...rest), [history.set])
  const dirty = meta.open && (meta.saved === null || meta.saved !== file)

  // Always-current copies for event handlers and timers, which would otherwise see old values.
  const latest = useRef({ file, meta, adapter, entries, settings, dirty, workspace, wsMeta })
  latest.current = { file, meta, adapter, entries, settings, dirty, workspace, wsMeta }
  const docToken = useRef(0)
  const wsToken = useRef(0)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const browser = useRef<StorageAdapter | null>(null)
  const lastError = useRef('')
  const wsQueue = useRef<Promise<unknown>>(Promise.resolve())
  const catalogCache = useRef(new Map<string, CatalogEntry>())
  const catalogRun = useRef<Promise<void> | null>(null)
  /** What the last successful save wrote, and where: a version is a copy of exactly this */
  const lastSaved = useRef<{ path: string; doc: ProcessFile } | null>(null)

  // ---- the catalog: every process of the workspace, for links between processes, groups and the all-processes views ----

  /** Reads the processes that are new or changed since the last call. Cheap to call again; one read runs at a time. */
  const ensureCatalog = useCallback((force = false): Promise<void> => {
    if (catalogRun.current) return catalogRun.current
    const ad = latest.current.adapter
    if (!ad) return Promise.resolve()
    const token = wsToken.current
    const cache = catalogCache.current
    let changed = false
    const publish = () => {
      if (token !== wsToken.current) return
      setCatalogState('ready')
      if (changed) setCatalogRead([...cache.values()])
    }
    const run: Promise<void> = (async () => {
      setCatalogState((s) => (s === 'ready' ? s : 'loading'))
      for (let pass = 0; pass < 4; pass++) {
        const wanted = latest.current.entries.filter((e) => isProcessPath(e.path))
        for (const p of [...cache.keys()]) if (!wanted.some((e) => e.path === p)) (cache.delete(p), (changed = true))
        const todo = wanted.filter((e) => (force && pass === 0) || e.revision === undefined || cache.get(e.path)?.revision !== e.revision)
        if (!todo.length) break
        changed = true
        let next = 0
        const worker = async () => {
          while (next < todo.length && token === wsToken.current) {
            const e = todo[next++]
            try {
              const read = await ad.read(e.path)
              cache.set(e.path, { path: e.path, revision: e.revision ?? read.revision, file: parseProcess(read.content) })
            } catch (err) {
              cache.set(e.path, { path: e.path, revision: e.revision, problem: describeError(err) })
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(6, todo.length) }, worker))
        if (token !== wsToken.current) return
      }
      publish()
    })().finally(() => {
      if (catalogRun.current === run) catalogRun.current = null
    })
    catalogRun.current = run
    return run
  }, [])

  const catalog = useMemo(() => buildCatalog(catalogRead, meta.open ? { path: meta.path, file } : undefined), [catalogRead, meta.open, meta.path, file])

  // processes that point at other processes need the catalog to be checked, and new or changed files keep it current
  const needsCatalog = meta.open && hasProcessLinks(file)
  useEffect(() => {
    if (catalogState !== 'idle' || needsCatalog) void ensureCatalog()
  }, [entries, catalogState, needsCatalog, ensureCatalog])

  /**
   * A process id that no other file in the workspace uses. Links between processes name the id, so two files must not share one.
   * Reads the other processes first, so the answer is right even before anything has asked for the catalog.
   */
  const freshId = useCallback(async (id: string, ownPath?: string): Promise<string> => {
    try {
      await ensureCatalog()
    } catch {
      /* offline or unreadable: keep the id */
    }
    const taken = [...catalogCache.current.values()].filter((e) => e.file && e.path !== ownPath).map((e) => e.file!.id)
    return taken.includes(id) ? uniqueId(taken, id) : id
  }, [ensureCatalog])

  // ---- loading a process into the editor ----

  const load = useCallback((next: ProcessFile, at: Omit<DocMeta, 'open'>) => {
    docToken.current++
    history.reset(next)
    setMeta({ open: true, ...at })
    setSaveError(undefined)
  }, [history.reset])

  const upsert = useCallback((path: string, revision?: string) => {
    setEntries((list) => {
      const rest = list.filter((e) => e.path !== path)
      return [...rest, { path, name: basename(path), revision }].sort(byPath)
    })
  }, [])

  const loadFrom = useCallback(async (from: StorageAdapter, path: string): Promise<boolean> => {
    try {
      const read = await from.read(path)
      if (!isProcessPath(path)) {
        const made = importText(read.content, { name: basename(path) })
        load(made.file, { path: freePath(latest.current.entries, dirname(path), made.file.name ?? path), saved: null })
        const notes = made.warnings
        const more = notes.length > 1 ? ` (and ${notes.length - 1} more)` : ''
        kit.toast(
          `Imported ${basename(path)} as a new process.${from.autosave ? '' : ' Commit to keep it as a process file.'}${notes.length ? ` ${notes[0]}${more}` : ''}`,
          'info',
        )
        return true
      }
      const parsed = parseProcess(read.content)
      load(parsed, { path, revision: read.revision, saved: parsed })
      if (from.kind === 'browser') setSettings({ lastPath: path })
      return true
    } catch (e) {
      await kit.confirm({
        title: `Could not open ${basename(path)}`,
        body: <p className="problem">{describeError(e)}</p>,
        actions: [{ label: 'OK', value: 'ok', primary: true }],
      })
      return false
    }
  }, [load, kit, setSettings])

  // ---- saving ----

  const askPath = useCallback(async (title: string, initial: string): Promise<string | null> => {
    const where = latest.current.adapter?.label ?? ''
    const value = await kit.prompt({
      title,
      label: 'File name',
      value: initial,
      ok: 'Save',
      hint: <>Saved in {where}. A folder works too, such as <code>ops/onboarding.raci.json</code>.</>,
      validate: (v) => {
        try {
          const p = normalizePath(v)
          return p && !p.endsWith('/') ? undefined : 'Enter a file name'
        } catch (e) {
          return describeError(e)
        }
      },
    })
    if (value === null) return null
    const p = normalizePath(value)
    return isProcessPath(p) ? p : `${p.replace(/\.json$/i, '')}.raci.json`
  }, [kit])

  // the day each process was last backed up
  const kept = useRef(new Map<string, string>())

  const doSave = useCallback(async (opts: SaveOptions): Promise<boolean> => {
    let { file: snapshot } = latest.current
    const { meta: m, adapter: ad, entries: list, settings: prefs } = latest.current
    if (!ad || !m.open) return false
    const token = docToken.current
    let path = opts.as ?? m.path
    if (!path) {
      if (opts.silent) return false
      path = (await askPath('Save process as', freePath(list, '', snapshot.name ?? snapshot.id))) ?? undefined
      if (!path) return false
    }
    const isNew = m.saved === null || path !== m.path
    let message = opts.message
    if (!message && !ad.autosave) {
      const fallback = `${isNew ? 'Add' : 'Update'} ${snapshot.name ?? snapshot.id}`
      if (opts.silent || !prefs.askCommitMessage) message = fallback
      else {
        const asked = await kit.prompt({ title: `Commit to ${ad.label}`, label: 'Commit message', value: fallback, ok: 'Commit', select: true })
        if (asked === null) return false
        message = asked.trim() || fallback
      }
    }
    // a copy or a new file must not share the id of another process, or links to that process would be ambiguous
    if (isNew) {
      const id = await freshId(snapshot.id, path)
      if (id !== snapshot.id) {
        snapshot = { ...snapshot, id }
        history.set(() => snapshot)
      }
    }
    const body = serialize(snapshot)
    setSaving(true)
    try {
      let result: { revision?: string }
      const write = (o: WriteOptions) => ad.write(path!, body, { message, ...o })
      try {
        result = await write({ revision: path === m.path ? m.revision : undefined })
      } catch (e) {
        // an automatic save never opens a dialog: it reports the problem and waits for the person to press Save
        if (!(e instanceof ConflictError) || opts.silent) throw e
        const choice = await resolveConflict(e, path)
        if (choice === 'cancel') return false
        if (choice === 'reload') {
          await loadFrom(ad, path)
          return false
        }
        if (choice === 'copy') {
          const other = await askPath('Save a copy as', freePath(latest.current.entries, dirname(path), `${snapshot.name ?? snapshot.id} copy`))
          if (!other) return false
          return doSave({ ...opts, as: other })
        }
        result = await write({ overwrite: true })
      }
      catalogCache.current.set(path, { path, revision: result.revision, file: snapshot })
      lastSaved.current = { path, doc: snapshot }
      // back up what was just replaced, once a day; never let this get in the way of the save itself
      if (ad.autosave && m.saved && path === m.path && kept.current.get(path) !== dayOf(Date.now())) {
        kept.current.set(path, dayOf(Date.now()))
        void keepBackup(ad, path, serialize(m.saved)).catch(() => kept.current.delete(path!))
      }
      upsert(path, result.revision)
      if (docToken.current === token) {
        setMeta((cur) => (cur.open ? { ...cur, path, revision: result.revision, saved: snapshot } : cur))
        setSaveError(undefined)
        lastError.current = ''
        if (ad.kind === 'browser') setSettings({ lastPath: path })
      }
      setSavedAt(Date.now())
      if (!opts.silent) kit.toast(ad.autosave ? 'Saved' : `Committed to ${ad.label}`, 'success')
      return true
    } catch (e) {
      const text = e instanceof ConflictError ? `${describeError(e)}. Press Ctrl+S to choose what to do.` : describeError(e)
      if (docToken.current === token) setSaveError(text)
      if (lastError.current !== text || !opts.silent) kit.toast(`Could not save: ${text}`, 'error')
      lastError.current = text
      return false
    } finally {
      setSaving(false)
    }

    async function resolveConflict(e: ConflictError, at: string): Promise<'overwrite' | 'copy' | 'reload' | 'cancel'> {
      const exists = e.reason === 'exists'
      const answer = await kit.confirm({
        title: exists ? 'A file with that name exists' : 'Changed somewhere else',
        body: exists
          ? <p><code>{at}</code> already exists in {ad!.label}. Replace it with this process, or keep both under another name?</p>
          : <p><code>{at}</code> was changed after you opened it (in another tab, another program, or by someone else). What should happen to your edits?</p>,
        actions: exists
          ? [{ label: 'Replace it', value: 'overwrite', danger: true }, { label: 'Save under another name', value: 'copy', primary: true }, { label: 'Cancel', value: 'cancel' }]
          : [{ label: 'Keep mine', value: 'overwrite', danger: true }, { label: 'Save mine as a copy', value: 'copy', primary: true }, { label: 'Load theirs, drop mine', value: 'reload' }, { label: 'Cancel', value: 'cancel' }],
      })
      return answer as 'overwrite' | 'copy' | 'reload' | 'cancel'
    }
  }, [askPath, kit, loadFrom, setSettings, upsert, freshId, history.set])

  /** Saves one at a time, always starting from the newest state. */
  const save = useCallback((opts: SaveOptions = {}) => {
    const run = queue.current.then(() => doSave(opts))
    queue.current = run.catch(() => undefined)
    return run
  }, [doSave])

  /**
   * Saves the process when it has changes (or was never saved), and says what is now stored: the process and where.
   * Null when saving did not happen (cancelled, or it failed). Publishing a version starts here, so a version is always what is stored.
   */
  const ensureSaved = useCallback(async (opts: SaveOptions = {}): Promise<{ path: string; doc: ProcessFile } | null> => {
    const { dirty: unsaved, meta: m } = latest.current
    if (!unsaved && m.path && m.saved) return { path: m.path, doc: m.saved }
    const ok = await save(opts)
    return ok ? lastSaved.current : null
  }, [save])

  const saveAs = useCallback(async () => {
    const { file: f, entries: list, meta: m } = latest.current
    const path = await askPath('Save as', freePath(list, m.path ? dirname(m.path) : '', f.name ?? f.id))
    return path ? save({ as: path }) : false
  }, [askPath, save])

  /** Offers to save or discard unsaved changes. Resolves false when the person cancels. */
  const guard = useCallback(async (): Promise<boolean> => {
    const { dirty: unsaved, file: f } = latest.current
    if (!unsaved) return true
    const answer = await kit.confirm({
      title: 'Save your changes first?',
      body: <p>“{f.name ?? f.id}” has changes that are not saved.</p>,
      actions: [
        { label: 'Save', value: 'save', primary: true },
        { label: 'Discard changes', value: 'discard', danger: true },
        { label: 'Cancel', value: 'cancel' },
      ],
    })
    if (answer === 'cancel') return false
    if (answer === 'save') return save()
    return true
  }, [kit, save])

  // ---- workspaces ----

  /** Reads the workspace file, if the store has one. A missing file means an empty workspace. */
  const loadWorkspace = useCallback(async (from: StorageAdapter, token: number) => {
    try {
      const read = await from.read(WORKSPACE_FILE)
      if (token !== wsToken.current) return
      const parsed = parseWorkspace(read.content)
      setWorkspace(parsed)
      setWsMeta({ saved: parsed, revision: read.revision })
      setWsSaveError(undefined)
    } catch (e) {
      if (token !== wsToken.current) return
      const notFound = (e as { code?: string })?.code === 'notfound' || (e instanceof DOMException && e.name === 'NotFoundError') || /not ?found|no such file|does not exist|404/i.test(e instanceof Error ? e.message : '')
      if (notFound) {
        setWorkspace(EMPTY_WS)
        setWsMeta(NO_WS)
      } else {
        setWorkspace(EMPTY_WS)
        setWsMeta({ saved: null, problem: describeError(e) })
        kit.toast(`The workspace file could not be read, so people and shared roles are off: ${describeError(e)}`, 'error')
      }
    }
  }, [kit])

  const refresh = useCallback(async () => {
    const ad = latest.current.adapter
    if (!ad) return
    const token = wsToken.current
    setLoading(true)
    setWsError(undefined)
    try {
      const all = (await ad.list()).sort(byPath)
      const list = withoutWorkspace(all)
      if (token === wsToken.current) {
        setEntries(list)
        const ws = all.find((e) => isWorkspaceFile(e.path))
        if (ws && ws.revision !== undefined && ws.revision !== latest.current.wsMeta.revision && !latest.current.wsMeta.problem) void loadWorkspace(ad, token)
      }
    } catch (e) {
      if (token === wsToken.current) setWsError(describeError(e))
    } finally {
      if (token === wsToken.current) setLoading(false)
    }
  }, [loadWorkspace])

  // a folder of Visio and Excel files that has not been imported yet
  const [msSource, setMsSource] = useState(false)
  const [importing, setImporting] = useState<{ done: number; what: string }>()
  useEffect(() => {
    let alive = true
    setMsSource(false)
    if (adapter instanceof LocalDirectoryAdapter) {
      void adapter.filesIn('Process Map Review_00').then((names) => {
        const found = names.some((n) => isMsDrawingPath(`Process Map Review_00/${n}`)) && !entries.some((e) => /^00-.*\.raci\.json$/i.test(e.path))
        if (alive) setMsSource(found)
      }).catch(() => undefined)
    }
    return () => {
      alive = false
    }
  }, [adapter, entries])

  const activate = useCallback(async (next: StorageAdapter, opts: { openLast?: boolean } = {}) => {
    const token = ++wsToken.current
    docToken.current++
    setAdapter(next)
    latest.current.adapter = next
    setEntries([])
    setMeta(NONE)
    setWorkspace(EMPTY_WS)
    setWsMeta(NO_WS)
    setWsSaveError(undefined)
    catalogCache.current.clear()
    catalogRun.current = null
    setCatalogRead([])
    setCatalogState('idle')
    setLoading(true)
    setWsError(undefined)
    try {
      let list = withoutWorkspace((await next.list()).sort(byPath))
      if (next.kind === 'browser' || next.kind === 'memory') {
        if (!wasSeeded() && !list.length) {
          await next.write(SAMPLE_NAME, serialize(sampleFile()), { overwrite: true }).catch(() => undefined)
          list = withoutWorkspace((await next.list()).sort(byPath))
        }
        markSeeded()
      }
      if (token !== wsToken.current) return
      setEntries(list)
      latest.current.entries = list
      await loadWorkspace(next, token)
      if (!next.persistent) kit.toast('This browser is not letting the page keep files, so they will be lost when you close the tab. Use Export to keep what you make.', 'error')
      if (opts.openLast) {
        const last = latest.current.settings.lastPath
        const pick = list.find((e) => e.path === last) ?? list.find((e) => isProcessPath(e.path))
        if (pick) await loadFrom(next, pick.path)
      }
    } catch (e) {
      if (token === wsToken.current) setWsError(describeError(e))
    } finally {
      if (token === wsToken.current) setLoading(false)
    }
  }, [loadFrom, loadWorkspace, kit])

  // first start
  useEffect(() => {
    let alive = true
    ;(async () => {
      browser.current = await BrowserAdapter.open()
      if (alive) await activate(browser.current, { openLast: true })
    })()
    return () => {
      alive = false
    }
  }, [activate])

  const openBrowserStore = useCallback(async () => {
    if (!(await guard())) return
    browser.current ??= await BrowserAdapter.open()
    await activate(browser.current, { openLast: true })
  }, [guard, activate])

  /** Turns the open folder of Microsoft files into process files in a second, empty folder, and opens that. */
  const importMsFolder = useCallback(async () => {
    const from = latest.current.adapter
    if (!(from instanceof LocalDirectoryAdapter)) return
    try {
      // the folder picker has to come straight from the click
      const to = await LocalDirectoryAdapter.pick()
      if (!(await to.isEmpty())) return void kit.toast(`“${to.label}” already has files in it. Choose or make an empty folder; your originals stay where they are.`, 'error')
      if (!(await guard())) return
      // a frame for the bar to be drawn between heavy steps
      const show = (done: number, what: string) => new Promise<void>((res) => (setImporting({ done, what }), setTimeout(res, 30)))
      await show(0, 'Reading your files')
      const source = await from.readAll()
      const { files } = await importMs(source, from.label, (done, what) => show(0.05 + done * 0.65, what))
      let written = 0
      // the processes first; a copy of a record with a very long name may be refused by Windows, and is still in the zip
      const skipped: string[] = []
      for (const [path, data] of [...files].sort(([a], [b]) => Number(a.startsWith('records/')) - Number(b.startsWith('records/')))) {
        await show(0.7 + (0.3 * written++) / files.size, `Writing ${written} of ${files.size}`)
        try {
          await to.writeBytes(path, data)
        } catch (e) {
          if (!path.startsWith('records/')) throw e
          skipped.push(path)
        }
      }
      await rememberFolder(to.root)
      await activate(to, { openLast: true })
      if (skipped.length) kit.toast(`Imported, but ${skipped.length} document(s) could not be copied under records/ (the path is too long for Windows). They are inside originals.zip.`, 'error')
      else kit.toast(`Imported into “${to.label}”. import-report.md there says what was brought in.`, 'success')
    } catch (e) {
      if (!aborted(e)) kit.toast(describeError(e), 'error')
    } finally {
      setImporting(undefined)
    }
  }, [guard, activate, kit])

  const openFolder = useCallback(async (recent?: RecentFolder) => {
    if (!(await guard())) return
    try {
      let next: LocalDirectoryAdapter
      if (recent) {
        next = new LocalDirectoryAdapter(recent.handle)
        await next.ensurePermission()
      } else next = await LocalDirectoryAdapter.pick()
      await rememberFolder(next.root)
      await activate(next, { openLast: true })
    } catch (e) {
      if (!aborted(e)) kit.toast(describeError(e), 'error')
    }
  }, [guard, activate, kit])

  /** Connects to a repository. Throws when GitHub refuses, so the dialog can show why. */
  const connectGitHub = useCallback(async (cfg: GitHubConfig, rememberToken: boolean) => {
    if (!(await guard())) return false
    const next = await GitHubAdapter.connect(cfg)
    saveConnection({ owner: cfg.owner, repo: cfg.repo, branch: cfg.branch?.trim() || undefined, path: cfg.path?.trim() || undefined, token: cfg.token }, rememberToken)
    await activate(next, { openLast: false })
    if (!next.canPush) kit.toast('This token can read but not write to the repository, so saving will fail.', 'error')
    if (next.truncated) kit.toast('The repository is very large and GitHub cut the file list short.', 'info')
    return true
  }, [guard, activate, kit])

  // ---- the workspace: shared roles and people ----

  const wsDirty = wsMeta.saved === null ? workspace !== EMPTY_WS : wsMeta.saved !== workspace

  const doSaveWorkspace = useCallback(async (opts: { silent?: boolean; message?: string }): Promise<boolean> => {
    const { workspace: snapshot, wsMeta: m, adapter: ad } = latest.current
    if (!ad || m.problem) return false
    const token = wsToken.current
    const message = opts.message ?? 'Update people and shared roles'
    setWsSaving(true)
    try {
      let result: { revision?: string }
      try {
        result = await ad.write(WORKSPACE_FILE, serializeWorkspace(snapshot), { message, revision: m.revision, overwrite: m.saved === null })
      } catch (e) {
        if (!(e instanceof ConflictError) || opts.silent) throw e
        const choice = await kit.confirm({
          title: 'The workspace file changed somewhere else',
          body: <p>People or shared roles were changed in another tab, another program or by someone else. What should happen to your edits?</p>,
          actions: [{ label: 'Keep mine', value: 'overwrite', danger: true }, { label: 'Load theirs, drop mine', value: 'reload' }, { label: 'Cancel', value: 'cancel', primary: true }],
        })
        if (choice === 'reload') {
          await loadWorkspace(ad, token)
          return false
        }
        if (choice !== 'overwrite') return false
        result = await ad.write(WORKSPACE_FILE, serializeWorkspace(snapshot), { message, overwrite: true })
      }
      if (token === wsToken.current) {
        setWsMeta({ saved: snapshot, revision: result.revision })
        setWsSaveError(undefined)
      }
      if (!opts.silent) kit.toast(ad.autosave ? 'Saved' : `Committed to ${ad.label}`, 'success')
      return true
    } catch (e) {
      const text = e instanceof ConflictError ? `${describeError(e)}. Press Save to choose what to do.` : describeError(e)
      if (token === wsToken.current) setWsSaveError(text)
      kit.toast(`Could not save people and roles: ${text}`, 'error')
      return false
    } finally {
      setWsSaving(false)
    }
  }, [kit, loadWorkspace])

  /** Saves the workspace file one at a time, always starting from the newest state. */
  const saveWorkspace = useCallback((opts: { silent?: boolean; message?: string } = {}) => {
    const run = wsQueue.current.then(() => doSaveWorkspace(opts))
    wsQueue.current = run.catch(() => undefined)
    return run
  }, [doSaveWorkspace])

  const editWorkspace = useCallback((change: (w: WorkspaceFile) => WorkspaceFile) => {
    if (latest.current.wsMeta.problem) return
    setWorkspace((w) => change(w))
  }, [])

  useEffect(() => {
    if (!wsDirty || wsMeta.problem || !adapter?.autosave || !settings.autosave) return
    const timer = setTimeout(() => void saveWorkspace({ silent: true }), 900)
    return () => clearTimeout(timer)
  }, [workspace, wsDirty, wsMeta.problem, adapter, settings.autosave, saveWorkspace])

  // ---- files ----

  const openPath = useCallback(async (path: string) => {
    const ad = latest.current.adapter
    if (!ad) return
    if (latest.current.meta.open && latest.current.meta.path === path) return
    if (!(await guard())) return
    await loadFrom(ad, path)
  }, [guard, loadFrom])

  const newProcess = useCallback(async (template: Template, name: string, folder = ''): Promise<string | false> => {
    if (!(await guard())) return false
    const title = name.trim() || 'New process'
    const built = withLegend(template.build(title), standard.current)
    const id = await freshId(built.id)
    const made = id === built.id ? built : { ...built, id }
    load(made, { path: freePath(latest.current.entries, folder, title), saved: null })
    return made.id
  }, [guard, load, freshId])

  /** Opens something that was imported as a new, unsaved process. */
  const adopt = useCallback(async (next: ProcessFile, hint: string, folder = '') => {
    if (!(await guard())) return false
    const id = await freshId(next.id)
    load(withLegend(id === next.id ? next : { ...next, id }, standard.current), { path: freePath(latest.current.entries, folder, next.name ?? hint), saved: null })
    return true
  }, [guard, load, freshId])

  const closeDoc = useCallback(async () => {
    if (!(await guard())) return
    docToken.current++
    setMeta(NONE)
    history.reset(EMPTY)
  }, [guard, history.reset])

  const revert = useCallback(async () => {
    const { meta: m } = latest.current
    if (!m.saved) return
    const answer = await kit.confirm({
      title: 'Discard all changes since the last save?',
      actions: [{ label: 'Discard changes', value: 'ok', danger: true }, { label: 'Keep editing', value: 'cancel', primary: true }],
    })
    if (answer === 'ok') history.set(() => m.saved!)
  }, [kit, history.set])

  const removePath = useCallback(async (path: string) => {
    const ad = latest.current.adapter
    if (!ad) return
    const entry = latest.current.entries.find((e) => e.path === path)
    const answer = await kit.confirm({
      title: `Delete ${basename(path)}?`,
      body: <p>{ad.kind === 'github' ? 'This makes a commit that removes the file and its version history. They stay in the repository history.' : 'The file and its version history are removed from the workspace. This cannot be undone.'}</p>,
      actions: [{ label: 'Delete', value: 'delete', danger: true }, { label: 'Cancel', value: 'cancel', primary: true }],
    })
    if (answer !== 'delete') return
    try {
      await ad.remove(path, { revision: entry?.revision, message: `Delete ${path}` })
      // the version history goes with the process; there may be none
      if (isProcessPath(path)) await ad.remove(historyPathFor(path), { message: `Delete the version history of ${path}` }).catch(() => undefined)
      setEntries((list) => list.filter((e) => e.path !== path))
      if (latest.current.meta.path === path) {
        docToken.current++
        setMeta(NONE)
      }
      kit.toast(`Deleted ${basename(path)}`, 'info')
    } catch (e) {
      kit.toast(`Could not delete: ${describeError(e)}`, 'error')
    }
  }, [kit])

  const renamePath = useCallback(async (path: string) => {
    const ad = latest.current.adapter
    if (!ad) return
    const entry = latest.current.entries.find((e) => e.path === path)
    const proc = isProcessPath(path)
    const initial = proc ? basename(path).replace(/\.raci\.json$/i, '') : basename(path)
    const value = await kit.prompt({
      title: `Rename ${basename(path)}`,
      label: 'New name',
      value: initial,
      ok: 'Rename',
      hint: proc ? <>The ending <code>.raci.json</code> is added for you.</> : undefined,
      validate: (v) => (v.trim() && !/[\\/]/.test(v) ? undefined : 'Use a plain file name without slashes'),
    })
    if (value === null || value.trim() === initial) return
    const to = normalizePath(`${dirname(path)}/${value.trim()}${proc && !/\.raci\.json$/i.test(value) ? '.raci.json' : ''}`)
    if (latest.current.meta.path === path && !(await guard())) return
    try {
      const done = await ad.rename(path, to, { revision: entry?.revision, message: `Rename ${path} to ${to}` })
      // the version history goes with the process; there may be none
      if (proc) await ad.rename(historyPathFor(path), historyPathFor(to), { message: `Rename the version history of ${path} to ${to}` }).catch(() => undefined)
      setEntries((list) => [...list.filter((e) => e.path !== path), { path: to, name: basename(to), revision: done.revision }].sort(byPath))
      if (latest.current.meta.path === path) setMeta((cur) => ({ ...cur, path: to, revision: done.revision }))
    } catch (e) {
      kit.toast(`Could not rename: ${describeError(e)}`, 'error')
    }
  }, [guard, kit])

  const duplicatePath = useCallback(async (path: string) => {
    const ad = latest.current.adapter
    if (!ad) return
    try {
      const read = await ad.read(path)
      const src = parseProcess(read.content)
      const name = `${src.name ?? src.id} copy`
      const copy: ProcessFile = { ...src, id: await freshId(slug(name, 'process')), name }
      const to = freePath(latest.current.entries, dirname(path), name)
      const done = await ad.write(to, serialize(copy), { message: `Copy ${path} to ${to}` })
      upsert(to, done.revision)
      kit.toast(`Created ${basename(to)}`, 'success')
    } catch (e) {
      kit.toast(`Could not copy: ${describeError(e)}`, 'error')
    }
  }, [kit, upsert, freshId])

  /** Writes any text file into the workspace, for importing without opening. */
  const writeText = useCallback(async (path: string, text: string) => {
    const ad = latest.current.adapter
    if (!ad) return
    const done = await ad.write(path, text, { message: `Add ${path}` })
    upsert(path, done.revision)
  }, [upsert])

  /** Every process in the workspace as it is now; the open one comes from the editor, so unsaved edits count. */
  const listProcesses = useCallback(async (): Promise<{ path: string; file: ProcessFile }[]> => {
    const { adapter: ad, entries: list, meta: m, file: current } = latest.current
    if (!ad) return []
    const out: { path: string; file: ProcessFile }[] = []
    for (const e of list.filter((x) => isProcessPath(x.path))) {
      if (m.open && m.path === e.path) {
        out.push({ path: e.path, file: current })
        continue
      }
      try {
        out.push({ path: e.path, file: parseProcess((await ad.read(e.path)).content) })
      } catch {
        /* a file that does not open is left out */
      }
    }
    if (m.open && m.path && !out.some((o) => o.path === m.path)) out.push({ path: m.path, file: current })
    return out
  }, [])

  /** Changes a process by path: the open one as an edit that can be undone, any other written straight to the workspace. */
  const patchProcess = useCallback(async (path: string, change: (f: ProcessFile) => ProcessFile, message: string): Promise<boolean> => {
    const { adapter: ad, meta: m } = latest.current
    if (!ad) return false
    if (m.open && m.path === path) {
      history.set(change)
      return true
    }
    try {
      const read = await ad.read(path)
      const done = await ad.write(path, serialize(change(parseProcess(read.content))), { message, revision: read.revision })
      upsert(path, done.revision)
      return true
    } catch (e) {
      kit.toast(`Could not update ${basename(path)}: ${describeError(e)}`, 'error')
      return false
    }
  }, [history.set, kit, upsert])

  // ---- automatic saving, warnings, and changes made outside ----

  useEffect(() => {
    if (!dirty || !meta.path || !adapter?.autosave || !settings.autosave) return
    const timer = setTimeout(() => void save({ silent: true }), 900)
    return () => clearTimeout(timer)
  }, [file, dirty, meta.path, adapter, settings.autosave, save])

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      const now = latest.current
      if (!now.dirty && !(now.wsMeta.saved === null ? now.workspace !== EMPTY_WS : now.wsMeta.saved !== now.workspace)) return
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  useEffect(() => {
    const check = async () => {
      const { adapter: ad, meta: m } = latest.current
      if (document.visibilityState !== 'visible' || !ad || ad.kind === 'github' || !m.open || !m.path || !m.saved) return
      try {
        const read = await ad.read(m.path)
        const now = latest.current
        if (read.revision === undefined || read.revision === now.meta.revision || now.meta.path !== m.path) return
        if (now.dirty) {
          kit.toast('This file was changed outside the app. Saving will ask what to do.', 'info')
          return
        }
        const parsed = parseProcess(read.content)
        load(parsed, { path: m.path, revision: read.revision, saved: parsed })
        kit.toast('Reloaded: the file was changed outside the app.', 'info')
      } catch {
        /* the file is gone or unreadable right now; the next save explains */
      }
    }
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [kit, load])

  useEffect(() => {
    document.title = meta.open ? `${dirty ? '• ' : ''}${file.name ?? file.id} · Props Studio` : 'Props Studio'
  }, [meta.open, dirty, file.name, file.id])

  const status: SaveStatus = saving ? 'saving' : saveError ? 'failed' : dirty ? 'unsaved' : 'saved'
  const readOnly = adapter instanceof GitHubAdapter && !adapter.canPush

  return {
    ready: !!adapter,
    open: meta.open,
    file,
    getFile: () => latest.current.file,
    edit,
    undo: history.undo,
    redo: history.redo,
    canUndo: history.canUndo,
    canRedo: history.canRedo,
    path: meta.path,
    dirty,
    status,
    saveError,
    savedAt,
    readOnly,
    isNew: meta.open && meta.saved === null,
    adapter,
    entries,
    loading,
    wsError,
    workspace,
    workspaceDirty: wsDirty,
    workspaceSaving: wsSaving,
    workspaceError: wsSaveError ?? wsMeta.problem,
    workspaceBroken: !!wsMeta.problem,
    editWorkspace,
    saveWorkspace,
    refresh,
    openPath,
    save,
    ensureSaved,
    saveAs,
    guard,
    revert,
    newProcess,
    adopt,
    closeDoc,
    removePath,
    renamePath,
    duplicatePath,
    writeText,
    catalog,
    catalogReady: catalogState === 'ready',
    catalogLoading: catalogState === 'loading',
    ensureCatalog,
    lookup: catalogState === 'ready' ? lookupFor(catalog) : undefined,
    listProcesses,
    patchProcess,
    openBrowserStore,
    openFolder,
    msSource,
    importMsFolder,
    importing,
    connectGitHub,
  }
}

export type Studio = ReturnType<typeof useStudio>

/** Short text for the status chip. */
export function statusText(s: Studio, autosave = true): string {
  if (!s.open) return ''
  if (s.readOnly) return 'Read only: the token cannot write'
  switch (s.status) {
    case 'saving': return 'Saving…'
    case 'failed': return 'Not saved'
    case 'unsaved': return s.adapter?.autosave && autosave && s.path ? 'Saving soon…' : s.isNew ? 'Not saved yet' : 'Unsaved changes'
    default: return s.adapter && !s.adapter.persistent ? 'Kept in this tab only' : s.adapter?.autosave ? 'Saved' : 'Saved to GitHub'
  }
}
