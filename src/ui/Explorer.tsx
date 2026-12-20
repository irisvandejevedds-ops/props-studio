// The file list on the left: where processes are kept, and a way to open, create and manage them.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { parseProcess } from '../model'
import type { Studio } from '../studio'
import { recentFolders, supportsLocalFolders, forgetFolder, type RecentFolder } from '../storage/local'
import { savedConnections, forgetConnection, type SavedConnection } from '../storage/github'
import { basename, isProcessPath, type FileEntry } from '../storage/types'
import { validate, type RuleConfig } from '../validate'
import { Icon } from './icons'
import { addGroup, deleteGroup, descendants, groupTree, moveGroup, updateGroup, type GroupNode } from '../workspace'
import { Seg } from './Dialogs'
import { flatGroups } from './Groups'
import { ContextMenu, Menu, plural, useKit, type MenuItem } from './kit'

interface Tree { name: string; path: string; folders: Map<string, Tree>; files: FileEntry[] }

function build(entries: FileEntry[]): Tree {
  const root: Tree = { name: '', path: '', folders: new Map(), files: [] }
  for (const e of entries) {
    const parts = e.path.split('/')
    let at = root
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join('/')
      if (!at.folders.has(parts[i])) at.folders.set(parts[i], { name: parts[i], path, folders: new Map(), files: [] })
      at = at.folders.get(parts[i])!
    }
    at.files.push(e)
  }
  return root
}

const shown = (e: FileEntry) => (isProcessPath(e.path) ? basename(e.path).replace(/\.raci\.json$/i, '') : basename(e.path))

export function Explorer(props: {
  s: Studio
  showImportable: boolean
  rules: RuleConfig
  onNew(folder?: string, group?: string): void
  onImport(): void
  /** How the list is arranged, and a change of that */
  view: 'folders' | 'groups'
  onView(v: 'folders' | 'groups'): void
  onOverview(): void
  onMoveToGroup(path: string): void
  onGitHub(prefill?: SavedConnection): void
  onClose?: () => void
}) {
  const { s } = props
  const kit = useKit()
  const [filter, setFilter] = useState('')
  const [closed, setClosed] = useState<Set<string>>(() => new Set(['history', 'originals']))
  const [closedGroups, setClosedGroups] = useState<Set<string>>(new Set())
  const [recent, setRecent] = useState<RecentFolder[]>([])
  const [repos, setRepos] = useState<SavedConnection[]>(() => savedConnections())
  const [checks, setChecks] = useState<Map<string, number | 'error'>>(new Map())
  const [checking, setChecking] = useState(false)
  const [context, setContext] = useState<{ x: number; y: number; entry: FileEntry }>()

  const reload = useCallback(() => {
    void recentFolders().then(setRecent)
    setRepos(savedConnections())
  }, [])
  useEffect(reload, [reload, s.adapter])
  // the groups name processes by id, so the files have to be read to know which is which
  const { ensureCatalog } = s
  useEffect(() => {
    if (props.view === 'groups') void ensureCatalog()
  }, [props.view, s.entries, ensureCatalog])

  const list = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    return s.entries.filter((e) => (props.showImportable || isProcessPath(e.path)) && (!needle || e.path.toLowerCase().includes(needle)))
  }, [s.entries, filter, props.showImportable])
  const tree = useMemo(() => build(list), [list])
  const unsaved = s.open && s.path && !s.entries.some((e) => e.path === s.path)

  const checkAll = async () => {
    const ad = s.adapter
    if (!ad) return
    setChecking(true)
    const next = new Map<string, number | 'error'>()
    for (const e of s.entries.filter((x) => isProcessPath(x.path)).slice(0, 60)) {
      try {
        next.set(e.path, validate(parseProcess((await ad.read(e.path)).content), props.rules).length)
      } catch {
        next.set(e.path, 'error')
      }
    }
    setChecks(next)
    setChecking(false)
    const bad = [...next.values()].filter((v) => v === 'error' || v > 0).length
    kit.toast(bad ? `${bad} of ${next.size} files need a look.` : `All ${next.size} files pass the checks.`, bad ? 'info' : 'success')
  }

  const workspaceItems: MenuItem[] = [
    { header: 'Keep processes in' },
    { label: 'This browser', icon: 'globe', checked: s.adapter?.kind === 'browser' || s.adapter?.kind === 'memory', onSelect: () => void s.openBrowserStore() },
    { label: 'A folder on this computer…', icon: 'folder', disabled: !supportsLocalFolders(), hint: supportsLocalFolders() ? undefined : 'Chrome or Edge', onSelect: () => void s.openFolder().then(reload) },
    { label: 'A GitHub repository…', icon: 'github', onSelect: () => props.onGitHub() },
    ...(recent.length ? ([{ header: 'Recent folders' }, ...recent.map((r): MenuItem => ({ label: r.name, icon: 'folder', onSelect: () => void s.openFolder(r).then(reload) }))] as MenuItem[]) : []),
    ...(repos.length ? ([{ header: 'Recent repositories' }, ...repos.map((r): MenuItem => ({ label: `${r.owner}/${r.repo}${r.path ? `/${r.path}` : ''}`, icon: 'github', onSelect: () => props.onGitHub(r) }))] as MenuItem[]) : []),
    ...(recent.length || repos.length ? (['sep', { label: 'Forget recent places', icon: 'trash', onSelect: () => (recent.forEach((r) => void forgetFolder(r.id)), repos.forEach(forgetConnection), setTimeout(reload, 50)) }] as MenuItem[]) : []),
  ]

  const closeContext = useCallback(() => setContext(undefined), [])
  const fileMenu = (e: FileEntry): MenuItem[] => [
    { label: isProcessPath(e.path) ? 'Open' : 'Import as a new process', icon: 'file', onSelect: () => (void s.openPath(e.path), props.onClose?.()) },
    { label: 'Rename…', icon: 'edit', onSelect: () => void s.renamePath(e.path) },
    ...(isProcessPath(e.path) ? ([{ label: 'Duplicate', icon: 'copy', onSelect: () => void s.duplicatePath(e.path) }, { label: 'Move to a group…', icon: 'rows', onSelect: () => props.onMoveToGroup(e.path) }] as MenuItem[]) : []),
    'sep',
    { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => void s.removePath(e.path) },
  ]

  const renderFile = (e: FileEntry, depth: number) => {
    const active = s.path === e.path
    const result = checks.get(e.path)
    const isProc = isProcessPath(e.path)
    return (
      <li key={e.path} className={`file${active ? ' active' : ''}`} style={{ paddingLeft: 8 + depth * 14 }} onContextMenu={(ev) => (ev.preventDefault(), setContext({ x: ev.clientX, y: ev.clientY, entry: e }))}>
        <button className="file-main" onClick={() => (void s.openPath(e.path), props.onClose?.())} title={e.path} aria-current={active ? 'true' : undefined}>
          <Icon name={isProc ? 'file' : 'download'} size={15} />
          <span className="file-name">{shown(e)}</span>
          {active && s.dirty && <span className="dot" title="Unsaved changes" aria-label="Unsaved changes" />}
          {!isProc && <span className="tag">import</span>}
          {result === 'error' && <span className="tag bad" title="This file could not be read">error</span>}
          {typeof result === 'number' && result > 0 && <span className="tag warn" title={`${result} problems`}>{result}</span>}
          {result === 0 && <span className="tag ok" title="No problems"><Icon name="check" size={12} /></span>}
        </button>
        <Menu label={`Actions for ${shown(e)}`} icon="more" items={fileMenu(e)} align="end" className="icon-btn small" />
      </li>
    )
  }

  const renderTree = (t: Tree, depth: number): React.ReactNode[] => [
    ...[...t.folders.values()].sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((f) => {
      const open = !closed.has(f.path) || !!filter
      return [
        <li key={`d:${f.path}`} className="folder" style={{ paddingLeft: 4 + depth * 14 }}>
          <button className="folder-main" aria-expanded={open} onClick={() => setClosed((c) => { const n = new Set(c); if (n.has(f.path)) n.delete(f.path); else n.add(f.path); return n })}>
            <Icon name={open ? 'chevronDown' : 'chevronRight'} size={14} />
            <Icon name="folder" size={15} />
            <span>{f.name}</span>
          </button>
          <button className="icon-btn small" aria-label={`New process in ${f.name}`} title="New process here" onClick={() => props.onNew(f.path)}><Icon name="plus" size={14} /></button>
        </li>,
        ...(open ? renderTree(f, depth + 1) : []),
      ]
    }),
    ...t.files.map((e) => renderFile(e, depth)),
  ]

  // ---- the groups view ----

  const ws = s.workspace
  const idByPath = useMemo(() => new Map(s.catalog.entries.filter((e) => e.file).map((e) => [e.path, e.file!.id])), [s.catalog])
  const tops = useMemo(() => groupTree(ws), [ws])

  const askName = (title: string, value = '') => kit.prompt({ title, label: 'Group name', value, ok: 'Save', select: true, validate: (v) => (v.trim() ? undefined : 'Enter a name') })

  const groupMenu = (n: GroupNode): MenuItem[] => {
    const g = n.group
    const blocked = new Set([g.id, ...descendants(ws, g.id)])
    return [
      { label: 'New process in this group…', icon: 'plus', onSelect: () => props.onNew(undefined, g.id) },
      { label: 'New group inside…', icon: 'plus', onSelect: async () => { const name = await askName('New group inside ' + g.name); if (name) s.editWorkspace((w) => addGroup(w, name, g.id).ws) } },
      { label: 'Rename…', icon: 'edit', onSelect: async () => { const name = await askName('Rename the group', g.name); if (name) s.editWorkspace((w) => updateGroup(w, g.id, { name })) } },
      'sep',
      { header: 'Move the group into' },
      { label: 'Top level', icon: 'rows', checked: !g.parent, disabled: !g.parent, onSelect: () => s.editWorkspace((w) => moveGroup(w, g.id, undefined)) },
      ...flatGroups(tops).filter((x) => !blocked.has(x.id)).map((x): MenuItem => ({ label: `${'· '.repeat(x.depth)}${x.name}`, icon: 'rows', checked: g.parent === x.id, onSelect: () => s.editWorkspace((w) => moveGroup(w, g.id, x.id)) })),
      'sep',
      {
        label: 'Delete the group…', icon: 'trash', danger: true,
        onSelect: async () => {
          const answer = await kit.confirm({
            title: `Delete the group “${g.name}”?`,
            body: <p>The processes in it are not deleted: they become ungrouped. Groups inside it move up one level.</p>,
            actions: [{ label: 'Delete the group', value: 'delete', danger: true }, { label: 'Cancel', value: 'cancel', primary: true }],
          })
          if (answer === 'delete') s.editWorkspace((w) => deleteGroup(w, g.id))
        },
      },
    ]
  }

  const renderGroups = (): ReactNode[] => {
    const needle = filter.trim().toLowerCase()
    const byId = new Map<string, FileEntry[]>()
    for (const e of list) {
      const id = idByPath.get(e.path)
      if (id) byId.set(id, [...(byId.get(id) ?? []), e])
    }
    const placed = new Set<string>()
    const filesOf = (n: GroupNode) => n.group.processes.flatMap((id) => byId.get(id) ?? [])
    const count = (n: GroupNode): number => filesOf(n).length + n.children.reduce((sum, c) => sum + count(c), 0)
    const rows = (nodes: GroupNode[], depth: number): ReactNode[] =>
      nodes.flatMap((n) => {
        const g = n.group
        const files = filesOf(n)
        files.forEach((f) => placed.add(f.path))
        const inner = rows(n.children, depth + 1)
        if (needle && !count(n)) return []
        const open = !closedGroups.has(g.id) || !!needle
        return [
          <li key={`g:${g.id}`} className="folder group" style={{ paddingLeft: 4 + depth * 14 }}>
            <button className="folder-main" aria-expanded={open} title={g.description} onClick={() => setClosedGroups((c) => { const x = new Set(c); if (x.has(g.id)) x.delete(g.id); else x.add(g.id); return x })}>
              <Icon name={open ? 'chevronDown' : 'chevronRight'} size={14} />
              <Icon name="rows" size={15} />
              <span>{g.name}</span>
              <span className="count" aria-label={plural(count(n), 'process', 'processes')}>{count(n)}</span>
            </button>
            <Menu label={`Actions for the group ${g.name}`} icon="more" items={groupMenu(n)} align="end" className="icon-btn small" />
          </li>,
          ...(open ? [...inner, ...files.map((f) => renderFile(f, depth + 1))] : []),
        ]
      })
    const grouped = rows(tops, 0)
    const rest = list.filter((e) => !placed.has(e.path))
    const loose = rest.length
      ? [
          ...(tops.length ? [<li key="ungrouped" className="folder ungrouped" style={{ paddingLeft: 4 }}><span className="folder-main"><Icon name="file" size={15} /><span>Not in a group</span><span className="count">{rest.length}</span></span></li>] : []),
          ...rest.map((e) => renderFile(e, tops.length ? 1 : 0)),
        ]
      : []
    return [...grouped, ...loose]
  }

  const adapter = s.adapter
  return (
    <aside className="explorer" aria-label="Files">
      <div className="explorer-head">
        <Menu label="Change where processes are kept" items={workspaceItems} className="btn workspace" icon={adapter?.kind === 'github' ? 'github' : adapter?.kind === 'local' ? 'folder' : 'globe'}
          text={adapter?.label ?? 'Loading…'} caret />
        <div className="explorer-actions">
          <button className="icon-btn" title="New process" aria-label="New process" onClick={() => props.onNew()}><Icon name="plus" /></button>
          <button className="icon-btn" title="Import a file or paste text" aria-label="Import" onClick={props.onImport}><Icon name="upload" /></button>
          <button className="icon-btn" title="All processes: who does what, records and links" aria-label="All processes" onClick={props.onOverview}><Icon name="matrix" /></button>
          <button className="icon-btn" title="Refresh the list" aria-label="Refresh the file list" onClick={() => void s.refresh()}><Icon name="refresh" /></button>
          {props.onClose && <button className="icon-btn close-drawer" aria-label="Close the file list" onClick={props.onClose}><Icon name="close" /></button>}
        </div>
      </div>
      {adapter?.detail && <p className="explorer-detail">{adapter.detail}{adapter.persistent ? '' : ' · not kept after closing'}</p>}
      {adapter && !adapter.persistent && <p className="notice small">Your browser blocks storage here, so files last only until you close this tab. Download what you want to keep.</p>}
      <label className="search">
        <Icon name="search" size={15} />
        <input type="search" placeholder="Filter files" aria-label="Filter files" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </label>
      <div className="explorer-view">
        <Seg<'folders' | 'groups'> label="Arrange the list by" value={props.view} options={[['folders', 'Folders'], ['groups', 'Groups']] as const} onChange={props.onView} />
        {props.view === 'groups' && <button className="btn small" onClick={async () => { const name = await askName('New group'); if (name) s.editWorkspace((w) => addGroup(w, name).ws) }}><Icon name="plus" size={14} /> Group</button>}
      </div>
      {props.view === 'groups' && s.workspaceError && <p className="notice small error" role="alert">{s.workspaceError}</p>}
      {props.view === 'groups' && s.workspaceDirty && !s.adapter?.autosave && !s.workspaceBroken && (
        <div className="notice small">
          <p>Group changes are not committed yet.</p>
          <button className="btn small" disabled={s.workspaceSaving} onClick={() => void s.saveWorkspace({ message: 'Update process groups' })}>Commit group changes</button>
        </div>
      )}
      <div className="tree-scroll">
        {s.loading && !s.entries.length && <p className="hint pad">Loading…</p>}
        {s.wsError && (
          <div className="notice error" role="alert">
            <p>{s.wsError}</p>
            <button className="btn small" onClick={() => void s.refresh()}>Try again</button>
          </div>
        )}
        {s.msSource && (
          <div className="notice">
            <p>This folder holds Visio and Excel files. Import them to edit them as processes. Choose a new, empty folder for the result; these files are left as they are.</p>
            <button className="btn small primary" onClick={() => void s.importMsFolder()}>Import into a folder…</button>
          </div>
        )}
        <ul className="tree">
          {unsaved && (
            <li className="file active" style={{ paddingLeft: 8 }}>
              <span className="file-main"><Icon name="file" size={15} /><span className="file-name">{s.file.name ?? s.file.id}</span><span className="tag">new</span></span>
            </li>
          )}
          {props.view === 'groups' ? (s.catalogReady || !list.length ? renderGroups() : <li className="hint pad">Reading the processes…</li>) : renderTree(tree, 0)}
        </ul>
        {!s.loading && !s.wsError && !list.length && !s.msSource && (
          <div className="empty small">
            <p>{filter ? 'No file matches.' : 'No processes here yet.'}</p>
            {!filter && <button className="btn small primary" onClick={() => props.onNew()}>Create one</button>}
          </div>
        )}
      </div>
      <div className="explorer-foot">
        <button className="btn small" disabled={checking || !s.entries.some((e) => isProcessPath(e.path))} onClick={() => void checkAll()}>
          <Icon name="check" size={14} /> {checking ? 'Checking…' : 'Check all files'}
        </button>
      </div>
      {s.importing && (
        <div className="import-progress" role="dialog" aria-label="Importing">
          <div>
            <b>Importing…</b>
            <progress value={s.importing.done} max={1} />
            <p className="hint" aria-live="polite">{s.importing.what} · {Math.round(s.importing.done * 100)}%</p>
          </div>
        </div>
      )}
      {context && <ContextMenu at={context} label={`Actions for ${shown(context.entry)}`} items={fileMenu(context.entry)} onClose={closeContext} />}
    </aside>
  )
}
