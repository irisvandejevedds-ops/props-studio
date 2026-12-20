// The window: toolbar, file list, diagram, side panel, and the dialogs they open.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import { exportText, importText } from './codecs'
import { bandAt } from './layout'
import {
  NODE_H, STEP_TYPES, addLink, addStep, changeLane, changeLanes, copySteps, deleteLink, deleteStep, deleteSteps, duplicateStep, flowOrder, groupSteps, layout, setLook, setVia, moveEnd, straightenAll, carryBends, ungroup, moveStep, moveSteps, parseClip, pasteSteps, reverseLink, setStepType, tidy, tidyUp,
  type Point, type ProcessFile, type StepClip,
} from './model'
import { SettingsProvider, useSettings } from './settings'
import { sampleFile } from './templates'
import { statusText, useStudio } from './studio'
import { exportNotes } from './changelog'
import { useVersions } from './useVersions'
import { byStep, validate, type Issue } from './validate'
import { Canvas, type CanvasApi, type ContextTarget, type Selection } from './ui/Canvas'
import { HelpDialog, InfoDialog, LegendDialog, NewDialog, SettingsDialog } from './ui/Dialogs'
import { Editor, GroupEditor } from './ui/Editor'
import { refOf, withRefs } from './refs'
import { typeFor } from './legend'
import { ReviewImportDialog, StudioComments, type About } from './ui/Comments'
import { Dock } from './ui/Dock'
import { ReviewExportDialog } from './ui/Review'
import { allComments, applyImport, totalOpen, type Target } from './comments'
import { BackupsDialog } from './ui/Backups'
import { Explorer } from './ui/Explorer'
import { Icon } from './ui/icons'
import { ContextMenu, KitProvider, Menu, plural, printHtml, today, useKit, useWide, type MenuItem } from './ui/kit'
import { Matrix } from './ui/Matrix'
import { Palette, type Command } from './ui/Palette'
import { JsonPanel, Problems } from './ui/Panels'
import { SetupDialog } from './ui/Setup'
import { PeopleDialog } from './ui/People'
import { Records } from './ui/Records'
import { ViewAs } from './ui/ViewAs'
import { ChangesBar, VersionsPanel } from './ui/Versions'
import { MoveToGroupDialog } from './ui/Groups'
import { OverviewDialog } from './ui/Overview'
import { assignProcess, groupPath } from './workspace'
import { processRoleIds, roleKey, viewerName, type Viewer } from './views'
import { ExportDialog, GitHubDialog, ImportDialog } from './ui/Transfer'
import type { SavedConnection } from './storage/github'
import { supportsLocalFolders, recentFolders, type RecentFolder } from './storage/local'
import { savedConnections } from './storage/github'

type Tab = 'matrix' | 'records' | 'versions' | 'details' | 'comments' | 'problems' | 'json'
type Dlg =
  | { kind: 'new'; folder?: string; group?: string }
  | { kind: 'move'; path: string }
  | { kind: 'import'; file?: File; text?: string }
  | { kind: 'comments'; file?: File; text?: string }
  | { kind: 'review-export' }
  | { kind: 'export' }
  | { kind: 'github'; prefill?: SavedConnection }
  | { kind: 'setup'; tab?: 'roles' | 'lanes' }
  | { kind: 'people'; tab?: 'people' | 'roles' }
  | { kind: 'overview'; tab?: 'who' | 'records' | 'processes'; initial?: Viewer }
  | { kind: 'settings'; section?: 'checks' }
  | { kind: 'info' }
  | { kind: 'legend' }
  | { kind: 'backups' }
  | { kind: 'help' }
  | { kind: 'palette' }

/** Text that Import can make a process of (and not just any words). */
const importable = (text: string) => {
  if (!text.trim() || text.length > 1_000_000) return false
  try {
    return importText(text).file.nodes.length > 0
  } catch {
    return false
  }
}

const TABS: [Tab, string][] = [['matrix', 'RACI'], ['records', 'Records'], ['versions', 'Versions'], ['details', 'Details'], ['problems', 'Problems'], ['json', 'JSON'], ['comments', 'Comments']]

/** True while the person is typing in a field, so single-key shortcuts must stay out of the way. */
const typing = (t: EventTarget | null) => {
  const el = t as HTMLElement | null
  if (!el?.tagName) return false
  return /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable
}

function Shell() {
  const { settings, set, reset } = useSettings()
  const kit = useKit()
  const s = useStudio()
  const wide = useWide(860)
  const canvas = useRef<CanvasApi>(null)
  const [selection, setSelection] = useState<Selection>(null)
  // steps selected together (two or more); the primary `selection` is always one of them
  const [group, setGroup] = useState<string[]>([])
  const [tab, setTab] = useState<Tab>('matrix')
  // whose view of the process this is: a role or a person, or everyone
  const [viewer, setViewer] = useState<Viewer>()
  // one-shot request to put the cursor in the name field of a step or link ("step:id" / "link:id")
  const [focusReq, setFocusReq] = useState<string | null>(null)
  const [dialog, setDialog] = useState<Dlg | null>(null)
  // a step to select once the process it is in has opened
  const [pendingStep, setPendingStep] = useState<{ path: string; step: string }>()
  // the right-click menu, where it was opened and what it holds
  const [menu, setMenu] = useState<{ at: { x: number; y: number }; label: string; items: MenuItem[] } | null>(null)
  // a file being dragged over the window, so it can say where it will go
  const [dropping, setDropping] = useState(false)
  // the last steps copied or cut here, for Paste in this process or another one
  const [clip, setClip] = useState<StepClip | null>(null)
  // show what changed since an earlier version, and which one (the one before, when none is named)
  const [showChanges, setShowChanges] = useState(false)
  const [compareN, setCompareN] = useState<number>()
  const closeMenu = useCallback(() => setMenu(null), [])

  // keys are shown even before anything has been changed (and so saved)
  const file = useMemo(() => withRefs(s.file), [s.file])
  const issues = useMemo<Issue[]>(() => (s.open ? validate(file, settings.rules, s.lookup) : []), [s.open, file, settings.rules, s.lookup])
  const cat = useMemo(() => ({ catalog: s.catalog, ready: s.catalogReady, ensure: () => s.ensureCatalog(), open: (path: string) => void s.openPath(path) }), [s.catalog, s.catalogReady, s.ensureCatalog, s.openPath])
  const processNames = useMemo(() => new Map([...s.catalog.byId].map(([id, e]) => [id, e.file?.name ?? id])), [s.catalog])
  /** A step that stands for another process opens it. The catalog knows where every process is kept. */
  const openLinked = useCallback((id: string) => {
    const hit = s.catalog.byId.get(id)
    if (hit) void s.openPath(hit.path)
  }, [s.catalog, s.openPath])
  const issuesByStep = useMemo(() => byStep(issues), [issues])
  const roleNames = useMemo(() => new Map(file.roles.map((r) => [r.id, r.name])), [file.roles])
  const focusRoles = useMemo(() => (viewer ? processRoleIds(file, s.workspace, viewer) : undefined), [viewer, file, s.workspace])
  const focusLabel = viewer ? viewerName(file, s.workspace, viewer) : undefined
  const viewAs = <ViewAs file={file} ws={s.workspace} viewer={viewer} onChange={setViewer} />
  const roomy = useWide(1500)
  const [overlay, setOverlay] = useState(false)
  // beside the diagram on wide screens (open by default only when there is room), over it on a phone
  const explorer = wide ? settings.drawer ?? roomy : overlay
  const toggleFiles = () => (wide ? set({ drawer: !explorer }) : setOverlay((o) => !o))
  const panelOn = settings.panel
  const docKey = `${s.path ?? ''}|${file.id}`
  const selectedStep = selection?.kind === 'step' ? selection.id : undefined
  const versions = useVersions({ adapter: s.adapter, path: s.path, open: s.open, file, readOnly: s.readOnly, ensureSaved: s.ensureSaved, wantLog: panelOn && tab === 'versions' })
  const changes = useMemo(() => (showChanges && s.open && versions.ready ? versions.changes(compareN) : undefined), [showChanges, s.open, versions.ready, versions.changes, compareN])
  // with nothing to compare with there is nothing to mark on the diagram
  const marked = changes?.base ? changes : undefined
  // the notes written on the change log, for the Visio export to carry as comments; worked out only while that dialog is open
  const exportable = useMemo(() => (dialog?.kind === 'export' && s.open && versions.ready ? exportNotes(versions.history, file, versions.ctx) : undefined), [dialog?.kind, s.open, versions.ready, versions.history, versions.ctx, file])

  // a different process: forget what was selected
  useEffect(() => {
    setSelection(null)
    setGroup([])
    // a person is the same person in every process; a role belongs to one
    setViewer((v) => (v?.kind === 'person' ? v : undefined))
    setTab((t) => (t === 'details' ? 'matrix' : t))
    setCompareN(undefined)
  }, [docKey, s.open])
  // a pending "put the cursor in the name field" only applies to the thing it was asked for
  useEffect(() => {
    const now = selection ? `${selection.kind}:${selection.id}` : null
    setFocusReq((r) => (r && r !== now ? null : r))
  }, [selection])
  // things that disappeared (undo, delete) cannot stay selected
  useEffect(() => {
    if (selection?.kind === 'step' && !file.nodes.some((n) => n.id === selection.id)) setSelection(null)
    if (selection?.kind === 'link' && !file.edges.some((e) => e.id === selection.id)) setSelection(null)
    if (viewer?.kind === 'role' && !file.roles.some((r) => r.id === viewer.id)) setViewer(undefined)
  }, [file, selection, viewer])
  // a group only lives while its steps exist and the main selection is one of them
  useEffect(() => {
    if (!group.length) return
    const alive = group.filter((id) => file.nodes.some((n) => n.id === id))
    if (alive.length !== group.length) setGroup(alive.length >= 2 ? alive : [])
    else if (!(selection?.kind === 'step' && group.includes(selection.id))) setGroup([])
  }, [file, selection, group])

  // opened from the all-processes view: select the step that was asked for, once its process is showing
  useEffect(() => {
    if (!pendingStep || s.path !== pendingStep.path) return
    if (!file.nodes.some((n) => n.id === pendingStep.step)) return setPendingStep(undefined)
    setSelection({ kind: 'step', id: pendingStep.step })
    setTab('details')
    setPendingStep(undefined)
    setTimeout(() => canvas.current?.reveal(pendingStep.step), 200)
  }, [pendingStep, s.path, file])

  const showPanel = useCallback((next: Tab) => {
    // beside the side panel the comments have a panel of their own
    if (next === 'comments' && wide) return set({ comments: true })
    setTab(next)
    if (!settings.panel) set({ panel: true })
  }, [settings.panel, set, wide])

  // ---- editing actions ----

  const select = (sel: Selection) => {
    setSelection(sel)
    setGroup([])
  }
  /** The steps picked with a box or with Shift/Ctrl-click. One step is an ordinary selection; none clears it. */
  const pickGroup = (ids: string[]) => {
    setGroup(ids.length >= 2 ? ids : [])
    setSelection(ids.length ? { kind: 'step', id: ids[ids.length - 1] } : null)
  }
  const toggleStep = (id: string) => {
    const now = group.length >= 2 ? group : selectedStep ? [selectedStep] : []
    pickGroup(now.includes(id) ? now.filter((x) => x !== id) : [...now, id])
  }
  const removeGroup = () => {
    const ids = group
    s.edit((x) => deleteSteps(x, ids))
    kit.toast(`Deleted ${plural(ids.length, 'step')}`, 'info', { label: 'Undo', run: s.undo })
    setSelection(null)
    setGroup([])
  }
  const moveMany = (moves: { id: string; at: Point }[]) => s.edit((f) => carryBends(f, moveSteps(f, moves)))
  /** Draws a frame round the steps and names it next. */
  const makeGroup = (ids: string[], color?: string) => {
    const made = groupSteps(s.getFile(), ids, { color })
    if (!made) return void kit.toast('Select the steps to group first: Shift+drag a box round them.', 'info')
    s.edit(() => made.file)
    select({ kind: 'step', id: made.id })
    showPanel('details')
    askName({ kind: 'step', id: made.id })
  }
  const membersOf = (id: string) => s.getFile().nodes.filter((n) => n.metadata?.group === id).map((n) => n.id)

  /** A legend entry dropped on the canvas or a step, or clicked. */
  const applyLegend = (index: number, at?: Point, over?: string) => {
    const f = s.getFile()
    const item = f.legend?.[index]
    if (!item) return
    const chosen = group.length >= 2 ? group : selectedStep ? [selectedStep] : []
    const dropped = over && !membersOf(over).length ? (chosen.includes(over) ? chosen : [over]) : []
    const on = at ? dropped : chosen
    if (item.shape === 'group' && on.length) return makeGroup(on, item.color)
    if (on.length) return void s.edit((x) => setLook(x, on, { shape: item.shape, color: item.color ?? null, entry: item.id }))
    const place = at ?? canvas.current?.middle() ?? { x: 0, y: 0 }
    const band = bandAt(layout(f), place.y + NODE_H / 2)
    const made = addStep(f, { type: item.shape === 'group' ? 'task' : typeFor(item.shape), lane: band?.id })
    let next = moveStep(made.file, made.id, place)
    let id = made.id
    if (item.shape === 'group') {
      const framed = groupSteps(next, [id], { color: item.color })!
      next = framed.file
      id = framed.id
    } else next = setLook(next, [id], { shape: item.shape, color: item.color ?? null, entry: item.id })
    s.edit(() => next)
    select({ kind: 'step', id })
    showPanel('details')
    askName({ kind: 'step', id })
  }

  const askName = (sel: NonNullable<Selection>) => setFocusReq(`${sel.kind}:${sel.id}`)
  const backToDiagram = (sel: NonNullable<Selection>) => {
    if (sel.kind === 'step') canvas.current?.focusStep(sel.id)
    else (document.activeElement as HTMLElement | null)?.blur()
  }

  const addAfter = (after?: string, type = 'task') => {
    const f = s.getFile()
    const anchor = after ?? selectedStep
    const made = addStep(f, { type, after: anchor })
    s.edit(() => made.file)
    setSelection({ kind: 'step', id: made.id })
    showPanel('details')
    askName({ kind: 'step', id: made.id })
    setTimeout(() => canvas.current?.reveal(made.id), 80)
  }

  const create = (source: string | undefined, at: Point, type = 'task') => {
    const f = s.getFile()
    const band = bandAt(layout(f), at.y + NODE_H / 2)
    const made = addStep(f, { type, after: source, lane: band?.id })
    s.edit(() => moveStep(made.file, made.id, at))
    setSelection({ kind: 'step', id: made.id })
    showPanel('details')
    askName({ kind: 'step', id: made.id })
  }

  const connect = (source: string, target: string) => {
    const f = s.getFile()
    const next = addLink(f, source, target)
    if (next === f) return void kit.toast(source === target ? 'A step cannot link to itself.' : 'Those steps are already linked.', 'info')
    s.edit(() => next)
    if (f.nodes.find((n) => n.id === source)?.type === 'decision') {
      const link = { kind: 'link' as const, id: next.edges[next.edges.length - 1].id }
      setSelection(link)
      showPanel('details')
      askName(link)
    }
  }

  const remove = (sel: NonNullable<Selection>) => {
    const f = s.getFile()
    if (sel.kind === 'step') {
      const name = f.nodes.find((n) => n.id === sel.id)?.label || 'the step'
      s.edit((x) => deleteStep(x, sel.id))
      kit.toast(`Deleted “${name}”`, 'info', { label: 'Undo', run: s.undo })
    } else {
      s.edit((x) => deleteLink(x, sel.id))
      kit.toast('Deleted the link', 'info', { label: 'Undo', run: s.undo })
    }
    setSelection(null)
  }

  const duplicate = (id: string) => {
    const made = duplicateStep(s.getFile(), id)
    s.edit(() => made.file)
    setSelection({ kind: 'step', id: made.id })
    showPanel('details')
    askName({ kind: 'step', id: made.id })
  }

  // ---- copy, cut and paste ----

  /** The steps the keyboard acts on: the group, or the one selected step. */
  const picked = () => (group.length >= 2 ? group : selectedStep ? [selectedStep] : [])
  /** Remembers the steps here and hands them to the system clipboard (through the copy event when there is one). */
  const copyNow = (ids: string[], via?: DataTransfer | null, say = true) => {
    const made = copySteps(s.getFile(), ids)
    if (!made) return false
    const text = JSON.stringify(made)
    setClip(made)
    if (via) via.setData('text/plain', text)
    else void navigator.clipboard?.writeText(text).catch(() => undefined)
    if (say) kit.toast(`Copied ${plural(made.nodes.length, 'step')}. Paste with Ctrl V, here or in another process.`, 'info')
    return true
  }
  const cutNow = (ids: string[], via?: DataTransfer | null) => {
    if (!copyNow(ids, via, false)) return
    s.edit((x) => deleteSteps(x, ids))
    setSelection(null)
    setGroup([])
    kit.toast(`Cut ${plural(ids.length, 'step')}. Paste with Ctrl V.`, 'info', { label: 'Undo', run: s.undo })
  }
  const pasteNow = (c: StepClip | null = clip) => {
    if (!c || !s.open) return
    const made = pasteSteps(s.getFile(), c)
    s.edit(() => made.file)
    pickGroup(made.ids)
    setTimeout(() => canvas.current?.reveal(made.ids[0]), 80)
    const said = (what: string, names: string[]) => (names.length ? [`${names.length === 1 ? `the ${what}` : `${names.length} ${what}s`} ${names.map((n) => `“${n}”`).join(', ')}`] : [])
    const added = [...said('lane', made.addedLanes), ...said('role', made.addedRoles)]
    kit.toast(`Pasted ${plural(made.ids.length, 'step')}.${added.length ? ` Added ${added.join(' and ')}.` : ''}`, 'success', { label: 'Undo', run: s.undo })
  }
  /** Copy, cut and paste as the browser reports them: the system clipboard is how steps travel between tabs. */
  const clipboardEvent = (kind: 'copy' | 'cut' | 'paste', e: ClipboardEvent) => {
    if (!s.open || typing(e.target) || document.querySelector('dialog[open]')) return
    if (kind === 'paste') {
      const text = e.clipboardData?.getData('text/plain') ?? ''
      const c = parseClip(text)
      e.preventDefault()
      if (c) pasteNow(c)
      // a RACI table from Excel, a Mermaid diagram, a process file: Import knows what to do with those
      else if (importable(text)) setDialog({ kind: 'import', text })
      else kit.toast(text.trim() ? 'That is not a set of steps copied from this app.' : 'Nothing to paste yet. Select some steps and press Ctrl C first.', 'info')
      return
    }
    // copying words from the page (the JSON, a notice) is left to the browser
    if (window.getSelection()?.toString()) return
    const ids = picked()
    if (!ids.length) return
    e.preventDefault()
    if (kind === 'copy') copyNow(ids, e.clipboardData)
    else cutNow(ids, e.clipboardData)
  }
  const duplicateGroup = (ids: string[]) => {
    const c = copySteps(s.getFile(), ids)
    if (c) pasteNow(c)
  }

  /** The menu for a right click: on a step (or several), a link, or empty space. */
  const openMenu = (target: ContextTarget, at: { x: number; y: number }) => {
    const f = s.getFile()
    const typeName: Record<string, string> = { task: 'Task', decision: 'Decision', start: 'Start', end: 'End', document: 'Document', process: 'Process' }
    const lanes = f.lanes ?? []
    let label = 'Menu'
    let items: MenuItem[] = []
    if (target.kind === 'step') {
      const inGroup = group.length >= 2 && group.includes(target.id)
      const step = f.nodes.find((n) => n.id === target.id)
      if (!step) return
      if (inGroup) {
        // several selected: what can be done to all of them
        label = `${group.length} steps`
        items = [
          { header: `${plural(group.length, 'step')} selected` },
          ...(lanes.length ? [{ header: 'Move them to lane' } as MenuItem, ...lanes.map((l): MenuItem => ({ label: l.name, onSelect: () => edit((x) => changeLanes(x, group, l.id)) }))] : []),
          ...(lanes.length ? ['sep' as const] : []),
          { label: `Duplicate ${plural(group.length, 'step')}`, icon: 'copy', hint: 'Ctrl+D', onSelect: () => duplicateGroup(group) },
          { label: `Copy ${plural(group.length, 'step')}`, hint: 'Ctrl+C', onSelect: () => void copyNow(group) },
          { label: `Cut ${plural(group.length, 'step')}`, hint: 'Ctrl+X', onSelect: () => cutNow(group) },
          'sep',
          { label: 'Group them', hint: 'Ctrl+G', onSelect: () => makeGroup(group) },
          { label: 'Deselect', onSelect: () => select(null) },
          { label: `Delete ${plural(group.length, 'step')}`, icon: 'trash', hint: 'Del', danger: true, onSelect: removeGroup },
        ]
      } else {
        const sel = { kind: 'step' as const, id: target.id }
        if (!(selection?.kind === 'step' && selection.id === target.id)) select(sel)
        label = step.label || 'Step'
        items = [
          { header: step.label || 'Untitled step' },
          { label: 'Rename', icon: 'edit', hint: 'Enter', onSelect: () => (showPanel('details'), askName(sel)) },
          { label: 'Add the next step', icon: 'plus', hint: 'N', disabled: step.type === 'end', onSelect: () => addAfter(step.id) },
          { label: 'Duplicate', icon: 'copy', hint: 'Ctrl+D', onSelect: () => duplicate(step.id) },
          { label: 'Copy', hint: 'Ctrl+C', onSelect: () => void copyNow([step.id]) },
          { label: 'Cut', hint: 'Ctrl+X', onSelect: () => cutNow([step.id]) },
          ...(step.metadata?.kind === 'group'
            ? [{ label: 'Select its steps', onSelect: () => pickGroup(membersOf(step.id)) } as MenuItem, { label: 'Ungroup', hint: 'Ctrl+Shift+G', onSelect: () => edit((x) => ungroup(x, step.id)) } as MenuItem]
            : [{ label: 'Group', hint: 'Ctrl+G', onSelect: () => makeGroup([step.id]) } as MenuItem]),
          'sep',
          { header: 'Change type' },
          ...STEP_TYPES.map((t): MenuItem => ({ label: typeName[t], checked: step.type === t, onSelect: () => edit((x) => setStepType(x, step.id, t)) })),
          ...(lanes.length
            ? [
                'sep' as const,
                { header: 'Move to lane' } as MenuItem,
                ...lanes.map((l): MenuItem => ({ label: l.name, checked: step.lane === l.id, onSelect: () => edit((x) => changeLane(x, step.id, l.id)) })),
              ]
            : []),
          'sep',
          { label: 'Delete', icon: 'trash', hint: 'Del', danger: true, onSelect: () => remove(sel) },
        ]
      }
    } else if (target.kind === 'link') {
      const link = f.edges.find((e) => e.id === target.id)
      if (!link) return
      const sel = { kind: 'link' as const, id: link.id }
      if (!(selection?.kind === 'link' && selection.id === link.id)) select(sel)
      const name = (id: string) => f.nodes.find((n) => n.id === id)?.label || id
      label = 'Link'
      items = [
        { header: `${name(link.source)} → ${name(link.target)}` },
        { label: 'Edit the label', icon: 'edit', hint: 'Enter', onSelect: () => (showPanel('details'), askName(sel)) },
        { label: 'Reverse the direction', icon: 'swap', onSelect: () => edit((x) => reverseLink(x, link.id)) },
        { label: 'Trace this line automatically', disabled: !link.metadata?.via, onSelect: () => edit((x) => setVia(x, link.id, undefined)) },
        'sep',
        { label: 'Delete the link', icon: 'trash', hint: 'Del', danger: true, onSelect: () => remove(sel) },
      ]
    } else {
      label = 'Diagram'
      items = [
        { label: 'Add a task here', icon: 'plus', onSelect: () => create(undefined, target.at) },
        { label: 'Add a decision here', icon: 'plus', onSelect: () => create(undefined, target.at, 'decision') },
        { label: 'Add a document here', icon: 'doc', onSelect: () => create(undefined, target.at, 'document') },
        { label: 'Add a process here', icon: 'plus', onSelect: () => create(undefined, target.at, 'process') },
        { label: 'Add a start here', icon: 'plus', onSelect: () => create(undefined, target.at, 'start') },
        { label: 'Add an end here', icon: 'plus', onSelect: () => create(undefined, target.at, 'end') },
        'sep',
        { label: clip ? `Paste ${plural(clip.nodes.length, 'step')}` : 'Paste', icon: 'copy', hint: 'Ctrl+V', disabled: !clip, onSelect: () => pasteNow() },
        { label: 'Tidy the layout', icon: 'sparkles', onSelect: doTidy },
        { label: 'Fit the diagram in the window', icon: 'fit', hint: 'F', onSelect: () => canvas.current?.fit() },
      ]
    }
    setMenu({ at, label, items })
  }

  const doTidy = () => {
    // Tidy traces every line afresh, hand-shaped ones too
    s.edit((f) => straightenAll(tidyUp(f)))
    setTimeout(() => canvas.current?.fit(), 60)
  }

  const printReport = async () => {
    if (!s.open) return
    let inside = false
    try {
      inside = window.self !== window.top
    } catch {
      inside = true
    }
    if (inside) kit.toast('This page is open inside another page, which often blocks printing. If nothing opens, export the Report page and print it from there.', 'info')
    const ok = await printHtml(exportText(s.getFile(), 'report', { report: { date: today() } }).text)
    if (!ok) kit.toast('The browser would not print from here. Export the Report page and print it from there.', 'error')
  }
  const edit = (fn: (f: ProcessFile) => ProcessFile, key?: string) => s.edit(fn, key)
  const walk = (dir: 'left' | 'right' | 'up' | 'down') => {
    const f = s.getFile()
    const order = flowOrder(f)
    let next: string | undefined
    if (!selectedStep) next = order[0]?.id
    else if (dir === 'right') next = f.edges.find((e) => e.source === selectedStep)?.target
    else if (dir === 'left') next = f.edges.find((e) => e.target === selectedStep)?.source
    else next = order[order.findIndex((n) => n.id === selectedStep) + (dir === 'down' ? 1 : -1)]?.id
    if (!next) return
    setGroup([])
    setSelection({ kind: 'step', id: next })
    canvas.current?.reveal(next)
  }

  /** Makes the process look as it did in an earlier version. It is an ordinary edit: undo brings the work back. */
  const restoreVersion = (n: number) => {
    const doc = versions.restore(n)
    if (!doc) return
    s.edit(() => ({ ...structuredClone(doc), id: s.getFile().id }))
    setSelection(null)
    setGroup([])
    kit.toast(`The process now looks as it did in version ${n}. Undo brings your work back; publish to keep it as a new version.`, 'info', { label: 'Undo', run: s.undo })
  }

  const openSample = async () => {
    await s.adopt(sampleFile(), 'Invoice approval')
    setDialog(null)
  }

  // ---- commands (palette and menus) ----

  const open = s.open
  const commands: Command[] = [
    { id: 'new', label: 'New process…', icon: 'plus', words: 'create blank template', run: () => setDialog({ kind: 'new' }) },
    { id: 'import', label: 'Import…', icon: 'upload', words: 'open paste csv markdown mermaid json excel visio vsdx drawing', run: () => setDialog({ kind: 'import' }) },
    { id: 'backups', label: 'Backups and older copies…', icon: 'undo', disabled: !open || !s.path, words: 'daily automatic restore revert older previous copy undo', run: () => setDialog({ kind: 'backups' }) },
    { id: 'review-export', label: 'Export for review…', icon: 'comment', words: 'send reviewer feedback share copy comments', run: () => setDialog({ kind: 'review-export' }) },
    { id: 'comments-import', label: 'Import comments…', icon: 'comment', words: 'review reviewer feedback returned', run: () => setDialog({ kind: 'comments' }) },
    { id: 'tab-comments', label: 'Show comments', icon: 'comment', disabled: !open, words: 'review feedback', run: () => showPanel('comments') },
    { id: 'sample', label: 'Open the sample process', icon: 'sparkles', words: 'example demo invoice', run: () => void openSample() },
    { id: 'save', label: 'Save', hint: 'Ctrl S', icon: 'save', disabled: !open, words: 'commit', run: () => void s.save() },
    { id: 'saveas', label: 'Save as…', hint: 'Ctrl Shift S', icon: 'save', disabled: !open, words: 'rename copy', run: () => void s.saveAs() },
    { id: 'export', label: 'Export…', icon: 'download', disabled: !open, words: 'svg png picture mermaid markdown csv excel monday board download visio vsdx drawing', run: () => setDialog({ kind: 'export' }) },
    { id: 'copy', label: 'Copy the selected steps', hint: 'Ctrl C', icon: 'copy', disabled: !open || !picked().length, words: 'clipboard duplicate', run: () => void copyNow(picked()) },
    { id: 'cut', label: 'Cut the selected steps', hint: 'Ctrl X', disabled: !open || !picked().length, words: 'clipboard move', run: () => cutNow(picked()) },
    { id: 'paste', label: clip ? `Paste ${plural(clip.nodes.length, 'step')}` : 'Paste steps', hint: 'Ctrl V', icon: 'copy', disabled: !open || !clip, words: 'clipboard', run: () => pasteNow() },
    { id: 'print', label: 'Print or save as PDF…', hint: 'Ctrl P', icon: 'print', disabled: !open, words: 'report paper pdf share', run: () => void printReport() },
    { id: 'undo', label: 'Undo', hint: 'Ctrl Z', icon: 'undo', disabled: !s.canUndo, run: s.undo },
    { id: 'redo', label: 'Redo', hint: 'Ctrl Shift Z', icon: 'redo', disabled: !s.canRedo, run: s.redo },
    { id: 'add-task', label: 'Add a task', hint: 'N', icon: 'plus', disabled: !open, words: 'step', run: () => addAfter() },
    { id: 'add-decision', label: 'Add a decision', icon: 'plus', disabled: !open, words: 'step branch yes no', run: () => addAfter(undefined, 'decision') },
    { id: 'add-start', label: 'Add a start', icon: 'plus', disabled: !open, run: () => addAfter(undefined, 'start') },
    { id: 'add-end', label: 'Add an end', icon: 'plus', disabled: !open, run: () => addAfter(undefined, 'end') },
    { id: 'add-document', label: 'Add a document', icon: 'doc', disabled: !open, words: 'record register file page paper form policy template', run: () => addAfter(undefined, 'document') },
    { id: 'add-process', label: 'Add a process step', icon: 'plus', disabled: !open, words: 'subprocess sub-process another linked', run: () => addAfter(undefined, 'process') },
    { id: 'group', label: 'Group the selected steps', hint: 'Ctrl G', disabled: !open || !picked().length, words: 'frame box around', run: () => makeGroup(picked()) },
    { id: 'legend', label: 'Edit the legend…', icon: 'palette', disabled: !open, words: 'key colours shapes styles default', run: () => setDialog({ kind: 'legend' }) },
    { id: 'tidy', label: 'Tidy the layout', icon: 'sparkles', disabled: !open, words: 'arrange organise clean', run: doTidy },
    { id: 'relayout', label: 'Lay the diagram out again from scratch', icon: 'sparkles', disabled: !open, words: 'arrange columns auto layout', run: () => s.edit(tidy) },
    { id: 'fit', label: 'Fit the diagram in the window', hint: 'F', icon: 'fit', disabled: !open, words: 'zoom', run: () => canvas.current?.fit() },
    { id: 'roles', label: 'Roles…', icon: 'users', disabled: !open, words: 'people columns', run: () => setDialog({ kind: 'setup', tab: 'roles' }) },
    { id: 'people', label: 'People and shared roles…', icon: 'person', words: 'team contact email phone icon workspace who fills role', run: () => setDialog({ kind: 'people' }) },
    { id: 'overview', label: 'All processes: roles, records and links…', icon: 'matrix', words: 'overview everything global role person who does what records register hand-offs cross process', run: () => openOverview() },
    { id: 'tab-records', label: 'Show the records', icon: 'file', disabled: !open, words: 'documents register where kept', run: () => showPanel('records') },
    { id: 'tab-versions', label: 'Show the versions and the change log', icon: 'history', disabled: !open, words: 'history notes diff publish released', run: () => showPanel('versions') },
    { id: 'publish', label: 'Publish this version…', icon: 'check', disabled: !open || !versions.canPublish, words: 'release version number record snapshot wip main', run: () => void versions.publish() },
    { id: 'changes', label: showChanges ? 'Hide the changes since the previous version' : 'Show the changes since the previous version', icon: 'diff', disabled: !open, words: 'diff compare red green wip published', run: () => setShowChanges((on) => !on) },
    { id: 'lanes', label: 'Lanes…', icon: 'rows', disabled: !open, words: 'swimlanes departments', run: () => setDialog({ kind: 'setup', tab: 'lanes' }) },
    { id: 'info', label: 'About this process…', icon: 'file', disabled: !open, words: 'name description rename', run: () => setDialog({ kind: 'info' }) },
    { id: 'tab-matrix', label: 'Show the RACI table', icon: 'matrix', disabled: !open, run: () => showPanel('matrix') },
    { id: 'tab-problems', label: 'Show problems', icon: 'alert', disabled: !open, words: 'check validate', run: () => showPanel('problems') },
    { id: 'tab-json', label: 'Show the JSON', icon: 'file', disabled: !open, words: 'source text', run: () => showPanel('json') },
    { id: 'files', label: explorer ? 'Hide the file list' : 'Show the file list', hint: 'B', icon: 'sidebar', run: toggleFiles },
    { id: 'panel', label: panelOn ? 'Hide the side panel' : 'Show the side panel', hint: 'M', icon: 'panel', run: () => set({ panel: !panelOn }) },
    { id: 'browser', label: 'Keep processes in this browser', icon: 'globe', words: 'workspace storage', run: () => void s.openBrowserStore() },
    { id: 'folder', label: 'Open a folder on this computer…', icon: 'folder', disabled: !supportsLocalFolders(), words: 'workspace storage disk local', run: () => void s.openFolder() },
    { id: 'github', label: 'Connect to a GitHub repository…', icon: 'github', words: 'workspace storage git', run: () => setDialog({ kind: 'github' }) },
    { id: 'theme-dark', label: 'Dark theme', icon: 'palette', words: 'appearance night', run: () => set({ theme: 'dark' }) },
    { id: 'theme-light', label: 'Light theme', icon: 'palette', words: 'appearance day', run: () => set({ theme: 'light' }) },
    { id: 'theme-system', label: 'Match the device theme', icon: 'palette', run: () => set({ theme: 'system' }) },
    { id: 'settings', label: 'Settings…', icon: 'sliders', words: 'preferences options', run: () => setDialog({ kind: 'settings' }) },
    { id: 'checks', label: 'Choose which checks run…', icon: 'sliders', words: 'rules validation problems', run: () => setDialog({ kind: 'settings', section: 'checks' }) },
    { id: 'help', label: 'Help and shortcuts', hint: '?', icon: 'help', words: 'keyboard raci guide', run: () => setDialog({ kind: 'help' }) },
    { id: 'close', label: 'Close this process', icon: 'close', disabled: !open, run: () => void s.closeDoc() },
  ]

  // ---- keyboard ----

  const keys = useRef<(e: KeyboardEvent) => void>(() => {})
  keys.current = (e) => {
    const mod = e.ctrlKey || e.metaKey
    const k = e.key.toLowerCase()
    const inDialog = !!(e.target as HTMLElement | null)?.closest?.('dialog') || !!document.querySelector('dialog[open]')
    const inMatrixCell = !!(e.target as HTMLElement | null)?.closest?.('[data-cell]')
    if (mod && k === 's') {
      e.preventDefault()
      if (open) void (e.shiftKey ? s.saveAs() : s.save())
      return
    }
    if (mod && k === 'k') {
      e.preventDefault()
      if (!inDialog) setDialog({ kind: 'palette' })
      return
    }
    if (mod && k === 'p' && open && !inDialog && !e.shiftKey && !e.altKey) {
      // the page's own printout is the app's buttons; what people want on paper is the process
      e.preventDefault()
      void printReport()
      return
    }
    if (inDialog) return
    if (mod && (k === 'z' || k === 'y')) {
      // the app keeps its own history, so the browser's per-field undo stays out of the way
      if ((e.target as HTMLElement | null)?.closest?.('.json-edit')) return
      e.preventDefault()
      if (k === 'y' || e.shiftKey) s.redo()
      else s.undo()
      return
    }
    if (typing(e.target) || e.altKey) return
    if (mod && k === 'g' && open) {
      e.preventDefault()
      const frame = s.getFile().nodes.find((n) => n.id === selectedStep && n.metadata?.kind === 'group')
      if (!e.shiftKey) makeGroup(picked())
      else if (frame) edit((x) => ungroup(x, frame.id))
      return
    }
    if (mod && k === 'd' && selectedStep) {
      e.preventDefault()
      if (group.length >= 2) duplicateGroup(group)
      else duplicate(selectedStep)
      return
    }
    if (mod) return
    if (e.key === '?' || (e.key === '/' && !e.shiftKey)) {
      e.preventDefault()
      setDialog({ kind: e.key === '?' ? 'help' : 'palette' })
      return
    }
    if ((e.target as HTMLElement | null)?.closest?.('[role="menu"]')) return
    if (!open) return
    if (k === 'n' && !inMatrixCell) (e.preventDefault(), addAfter())
    else if (k === 'f' && !inMatrixCell) (e.preventDefault(), canvas.current?.fit())
    else if (k === 'b' && !inMatrixCell) (e.preventDefault(), toggleFiles())
    else if (k === 'm' && !inMatrixCell) (e.preventDefault(), set({ panel: !panelOn }))
    else if ((e.key === 'Enter' || e.key === 'F2') && selection && group.length < 2 && !(e.target as HTMLElement | null)?.closest?.('button, a, summary')) {
      e.preventDefault()
      showPanel('details')
      askName(selection)
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selection && group.length >= 2 && !inMatrixCell) {
      e.preventDefault()
      removeGroup()
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selection && !inMatrixCell) {
      e.preventDefault()
      remove(selection)
    } else if (e.key === 'Escape') setSelection(null)
    else if (!inMatrixCell && e.key.startsWith('Arrow') && !(e.target as HTMLElement | null)?.closest?.('.react-flow__controls, .matrix, .explorer')) {
      e.preventDefault()
      walk(e.key === 'ArrowLeft' ? 'left' : e.key === 'ArrowRight' ? 'right' : e.key === 'ArrowUp' ? 'up' : 'down')
    }
  }
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e)
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [])
  // A file dropped anywhere on the window goes to Import. Without this the browser would leave the app to show the file.
  const dropped = useRef((_: File[]) => {})
  dropped.current = (files) => {
    if (document.querySelector('dialog[open]')) return
    setDialog({ kind: /\.comments\.json$/i.test(files[0].name) ? 'comments' : 'import', file: files[0] })
    if (files.length > 1) kit.toast('Only the first file was opened. Drop the others one at a time.', 'info')
  }
  useEffect(() => {
    let depth = 0
    const files = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')
    const enter = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      depth++
      if (!document.querySelector('dialog[open]')) setDropping(true)
    }
    const over = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const leave = (e: DragEvent) => {
      if (!files(e)) return
      depth = Math.max(0, depth - 1)
      if (!depth) setDropping(false)
    }
    const drop = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      depth = 0
      setDropping(false)
      const list = Array.from(e.dataTransfer?.files ?? [])
      if (list.length) dropped.current(list)
    }
    const end = () => ((depth = 0), setDropping(false))
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    window.addEventListener('dragend', end)
    return () => {
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
      window.removeEventListener('dragend', end)
    }
  }, [])

  const clipEvents = useRef(clipboardEvent)
  clipEvents.current = clipboardEvent
  useEffect(() => {
    const on = (kind: 'copy' | 'cut' | 'paste') => (e: ClipboardEvent) => clipEvents.current(kind, e)
    const handlers = { copy: on('copy'), cut: on('cut'), paste: on('paste') }
    for (const [k, h] of Object.entries(handlers)) document.addEventListener(k, h as EventListener)
    return () => {
      for (const [k, h] of Object.entries(handlers)) document.removeEventListener(k, h as EventListener)
    }
  }, [])

  // ---- pieces ----

  // On a phone the header only has room for the essentials, so the rest lives here.
  const phoneItems: MenuItem[] = wide
    ? []
    : [
        { label: 'Import…', icon: 'upload', onSelect: () => setDialog({ kind: 'import' }) },
        { label: 'Export…', icon: 'download', disabled: !open, onSelect: () => setDialog({ kind: 'export' }) },
        { label: 'Add a decision', icon: 'plus', disabled: !open, onSelect: () => addAfter(undefined, 'decision') },
        { label: 'Add a document', icon: 'doc', disabled: !open, onSelect: () => addAfter(undefined, 'document') },
        { label: 'Fit the diagram in the window', icon: 'fit', disabled: !open, onSelect: () => canvas.current?.fit() },
        { label: 'Tidy the layout', icon: 'sparkles', disabled: !open, onSelect: doTidy },
        { label: 'Roles and lanes…', icon: 'users', disabled: !open, onSelect: () => setDialog({ kind: 'setup' }) },
        { label: 'People and shared roles…', icon: 'person', onSelect: () => setDialog({ kind: 'people' }) },
        { label: showChanges ? 'Hide the changes' : 'Show the changes since the previous version', icon: 'diff', disabled: !open, onSelect: () => setShowChanges((on) => !on) },
        { label: 'Versions and the change log', icon: 'history', disabled: !open, onSelect: () => showPanel('versions') },
        'sep',
      ]
  const moreItems: MenuItem[] = [
    ...phoneItems,
    { label: 'Save as…', icon: 'save', hint: 'Ctrl+Shift+S', disabled: !open, onSelect: () => void s.saveAs() },
    { label: 'Discard changes since the last save', icon: 'undo', disabled: !open || s.isNew || !s.dirty, onSelect: () => void s.revert() },
    { label: 'All processes…', icon: 'matrix', onSelect: () => openOverview() },
    { label: 'Backups and older copies…', icon: 'undo', disabled: !open || !s.path, onSelect: () => setDialog({ kind: 'backups' }) },
    { label: 'Export for review…', icon: 'comment', onSelect: () => setDialog({ kind: 'review-export' }) },
    { label: 'Import comments…', icon: 'comment', onSelect: () => setDialog({ kind: 'comments' }) },
    { label: 'About this process…', icon: 'file', disabled: !open, onSelect: () => setDialog({ kind: 'info' }) },
    { label: 'Close this process', icon: 'close', disabled: !open, onSelect: () => void s.closeDoc() },
    'sep',
    { label: 'Settings…', icon: 'sliders', onSelect: () => setDialog({ kind: 'settings' }) },
    { label: 'Find or run a command…', icon: 'search', hint: 'Ctrl+K', onSelect: () => setDialog({ kind: 'palette' }) },
    { label: 'Help and shortcuts', icon: 'help', hint: '?', onSelect: () => setDialog({ kind: 'help' }) },
  ]
  const addItems: MenuItem[] = [
    { label: 'Task', icon: 'plus', hint: 'N', onSelect: () => addAfter() },
    { label: 'Decision', icon: 'plus', onSelect: () => addAfter(undefined, 'decision') },
    { label: 'Document', icon: 'doc', onSelect: () => addAfter(undefined, 'document') },
    { label: 'Process', icon: 'plus', onSelect: () => addAfter(undefined, 'process') },
    { label: 'Start', icon: 'plus', onSelect: () => addAfter(undefined, 'start') },
    { label: 'End', icon: 'plus', onSelect: () => addAfter(undefined, 'end') },
  ]

  /** The all-processes view, starting from whoever is in view here. */
  function openOverview(tab?: 'who' | 'records' | 'processes') {
    let initial: Viewer | undefined
    if (viewer?.kind === 'person') initial = viewer
    else if (viewer?.kind === 'role') {
      const role = file.roles.find((r) => r.id === viewer.id)
      if (role) initial = { kind: 'role', id: roleKey(s.workspace, role) }
    }
    setDialog({ kind: 'overview', tab, initial })
  }
  /** Opens a process from the all-processes view, and the step in it when one is named. */
  async function openAndSelect(path: string, stepId?: string) {
    setDialog(null)
    if (s.path !== path) await s.openPath(path)
    if (stepId) setPendingStep({ path, step: stepId })
  }

  const problemCount = issues.length
  const commentCount = useMemo(() => totalOpen(file), [file])

  // ---- suggested versions: at natural moments a note offers to publish one ----
  const [nudge, setNudge] = useState<{ path: string; text: string } | null>(null)
  const suggest = (text: string) => s.path && versions.canPublish && setNudge({ path: s.path, text })
  const openBefore = useRef<{ path?: string; open: number }>({ open: 0 })
  useEffect(() => {
    const was = openBefore.current
    openBefore.current = { path: s.path, open: commentCount }
    if (was.path === s.path && was.open > 0 && commentCount === 0 && allComments(file).some((c) => c.comment.resolved)) suggest('All comments are resolved. Publish a version to mark that?')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.path, commentCount])

  // every process in the workspace, so comments can be read and answered across all of them
  const [others, setOthers] = useState<{ path: string; file: ProcessFile }[]>([])
  useEffect(() => {
    let live = true
    void s.listProcesses().then((list) => live && setOthers(list))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.entries, s.savedAt, s.adapter])
  const procs = useMemo(() => {
    if (!s.open || !s.path) return others
    // the open process counts as it is now, unsaved edits included
    return others.some((o) => o.path === s.path) ? others.map((o) => (o.path === s.path ? { path: o.path, file } : o)) : [...others, { path: s.path, file }]
  }, [others, file, s.open, s.path])
  const [pendingSel, setPendingSel] = useState<NonNullable<Selection>>()
  const openProcess = useCallback(async (id: string, sel?: NonNullable<Selection>) => {
    const hit = procs.find((p) => p.file.id === id)
    if (!hit) return
    if (hit.path !== s.path) await s.openPath(hit.path)
    setPendingSel(sel)
  }, [procs, s])
  useEffect(() => {
    if (!pendingSel) return
    const here = pendingSel.kind === 'step' ? file.nodes.some((n) => n.id === pendingSel.id) : file.edges.some((e) => e.id === pendingSel.id)
    if (!here) return
    setSelection(pendingSel)
    // on the RACI or Records tab the pick is for commenting on that, so stay there
    setTab((t) => (t === 'records' || t === 'matrix' ? t : 'details'))
    if (pendingSel.kind === 'step') setTimeout(() => canvas.current?.reveal(pendingSel.id), 120)
    setPendingSel(undefined)
  }, [pendingSel, file])

  // ---- comments: what is being commented on, and a panel for them ----
  const curIdx = procs.findIndex((p) => p.path === s.path)
  const cStep = selection?.kind === 'step' ? file.nodes.find((n) => n.id === selection.id) : undefined
  const cLink = selection?.kind === 'link' ? file.edges.find((e) => e.id === selection.id) : undefined
  const cAbout: About = cStep && tab === 'matrix' && !['start', 'end', 'document'].includes(cStep.type) ? 'raci' : cStep && tab === 'records' && cStep.type === 'document' ? 'record' : undefined
  const cTarget: Target = cStep ? { kind: 'step', id: cStep.id } : cLink ? { kind: 'link', id: cLink.id } : { kind: 'process' }
  const stepOf = (f: { nodes: { id: string; label: string }[] }, id: string) => f.nodes.find((n) => n.id === id)?.label || id
  const cLabel = cStep ? `“${cStep.label || 'Untitled step'}”${cAbout === 'raci' ? ' (RACI)' : cAbout === 'record' ? ' (record)' : ''}` : cLink ? `the link ${stepOf(file, cLink.source)} → ${stepOf(file, cLink.target)}` : 'the whole process'
  const commentsOpen = settings.comments ?? window.innerWidth >= 1500
  const patchAt = (i: number, fn: (f: typeof file) => typeof file) => {
    const hit = procs[i]
    if (!hit) return
    if (hit.path === s.path) edit(fn)
    else void s.patchProcess(hit.path, fn, 'Update comments')
  }
  const goComment = (i: number, t: Target, a: About) => {
    const hit = procs[i]
    if (!hit) return
    setTab(a === 'raci' ? 'matrix' : a === 'record' ? 'records' : 'details')
    if (!settings.panel) set({ panel: true })
    if (t.kind === 'process') {
      if (hit.path !== s.path) void s.openPath(hit.path)
      else setSelection(null)
      return
    }
    void openProcess(hit.file.id, { kind: t.kind, id: t.id })
  }
  // when the window widens the comments move out to their own panel
  useEffect(() => { if (wide && tab === 'comments') setTab('matrix') }, [wide, tab])
  // the side panel grows to fit its table, but never past leaving the diagram some room
  useEffect(() => {
    if (!wide || !s.open) return
    const want = tab === 'records' ? 760 : tab === 'matrix' ? Math.min(760, Math.max(460, 220 + file.roles.length * 72)) : 0
    if (!want) return
    const room = window.innerWidth - (explorer ? settings.explorerWidth : 34) - (commentsOpen ? settings.commentsWidth : 34) - 340
    const target = Math.min(want, Math.max(400, room))
    if (settings.panelWidth < target) set({ panelWidth: target })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])
  const status = statusText(s, settings.autosave)
  const picked_ref = (() => {
    const step = selection?.kind === 'step' ? file.nodes.find((n) => n.id === selection.id) : undefined
    if (step) return { key: refOf(file, step), name: step.label || 'Untitled step' }
    const link = selection?.kind === 'link' ? file.edges.find((e) => e.id === selection.id) : undefined
    if (!link) return undefined
    const end = (id: string) => file.nodes.find((n) => n.id === id)
    return { key: refOf(file, link), name: `${refOf(file, end(link.source) ?? {})} → ${refOf(file, end(link.target) ?? {})}${link.label ? `, ${link.label}` : ''}` }
  })()
  const panel = (
    <section className="panel" aria-label="Side panel">
      {picked_ref && (
        <div className="ref-bar">
          <button type="button" title="Copy this key" onClick={() => void navigator.clipboard.writeText(picked_ref.key).then(() => kit.toast(`Copied ${picked_ref.key}`, 'success'))}>{picked_ref.key}</button>
          <span title={picked_ref.name}>{picked_ref.name}</span>
        </div>
      )}
      <div className="tabs" role="tablist" aria-label="Side panel">
        {TABS.filter(([id]) => !wide || id !== 'comments').map(([id, label]) => (
          <button key={id} role="tab" id={`tab-${id}`} aria-selected={tab === id} aria-controls="panel-body" onClick={() => setTab(id)}>
            {label}
            {id === 'comments' && commentCount > 0 && <span className="count bad">{commentCount}</span>}
            {id === 'problems' && <span className={`count${problemCount ? ' bad' : ''}`}>{problemCount}</span>}
          </button>
        ))}
      </div>
      <div className="panel-body" id="panel-body" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === 'matrix' && (
          <Matrix
            file={file}
            selected={selectedStep}
            issues={issues}
            order={settings.matrixOrder}
            focusRoles={focusRoles}
            focusLabel={focusLabel}
            changes={changes}
            onFocusRole={(id) => setViewer(id ? { kind: 'role', id } : undefined)}
            viewAs={viewAs}
            onPick={(id) => (setSelection({ kind: 'step', id }), canvas.current?.reveal(id))}
            onEdit={edit}
            onSetup={() => setDialog({ kind: 'setup', tab: 'roles' })}
          />
        )}
        {tab === 'records' && (
          <Records
            file={file}
            ws={s.workspace}
            path={s.path}
            viewer={viewer}
            focusRoles={focusRoles}
            focusLabel={focusLabel}
            changes={changes}
            viewAs={viewAs}
            selected={selectedStep}
            onPick={(id) => (setSelection({ kind: 'step', id }), canvas.current?.reveal(id))}
            onAddDocument={() => addAfter(undefined, 'document')}
            onClearViewer={() => setViewer(undefined)}
          />
        )}
        {tab === 'versions' && (
          <VersionsPanel
            v={versions}
            showChanges={showChanges}
            onShowChanges={setShowChanges}
            compareN={compareN}
            onCompare={setCompareN}
            onRestore={restoreVersion}
            onPick={(id) => (setSelection({ kind: 'step', id }), canvas.current?.reveal(id))}
            dirty={s.dirty}
            readOnly={s.readOnly}
            storeLabel={s.adapter?.label}
          />
        )}
        {tab === 'details' && group.length >= 2 && (
          <GroupEditor
            file={file}
            ids={group}
            onEdit={edit}
            onPick={(id) => select({ kind: 'step', id })}
            onDelete={removeGroup}
            onClear={() => select(null)}
            onGroupThem={() => makeGroup(group)}
          />
        )}
        {tab === 'details' && group.length < 2 && (
          <Editor
            file={file}
            selection={selection}
            issues={issues}
            focusReq={focusReq}
            onFocused={() => setFocusReq(null)}
            onLeave={backToDiagram}
            onEdit={edit}
            onSelect={(sel) => (setSelection(sel), sel?.kind === 'step' && canvas.current?.reveal(sel.id))}
            onDelete={remove}
            onDuplicate={duplicate}
            onAddAfter={(id) => addAfter(id)}
            onSetup={() => setDialog({ kind: 'setup', tab: 'roles' })}
            cat={cat}
            onSelectMembers={(id) => pickGroup(membersOf(id))}
          />
        )}
        {tab === 'comments' && <StudioComments procs={procs} at={curIdx} target={cTarget} about={cAbout} label={cLabel} picked={!!selection} onClearPick={() => select(null)} onPatch={patchAt} onGo={goComment} onImport={() => setDialog({ kind: 'comments' })} />}
        {tab === 'problems' && (
          <Problems
            issues={issues}
            file={file}
            onChecks={() => setDialog({ kind: 'settings', section: 'checks' })}
            onPick={(i) => {
              if (i.step) (setSelection({ kind: 'step', id: i.step }), canvas.current?.reveal(i.step), setTab('details'))
              else if (i.link) (setSelection({ kind: 'link', id: i.link }), setTab('details'))
              else if (i.role) (setViewer({ kind: 'role', id: i.role }), setTab('matrix'))
            }}
          />
        )}
        {tab === 'json' && <JsonPanel file={file} path={s.path} onApply={(next) => edit(() => next)} />}
      </div>
    </section>
  )

  const explorerEl = (
    <Explorer
      s={s}
      showImportable={settings.showImportable}
      rules={settings.rules}
      onNew={(folder, group) => setDialog({ kind: 'new', folder, group })}
      view={settings.explorerView}
      onView={(explorerView) => set({ explorerView })}
      onOverview={() => openOverview()}
      onMoveToGroup={(path) => setDialog({ kind: 'move', path })}
      onImport={() => setDialog({ kind: 'import' })}
      onGitHub={(prefill) => setDialog({ kind: 'github', prefill })}
      onClose={wide ? undefined : () => setOverlay(false)}
    />
  )

  return (
    <div className={`app${explorer ? ' with-explorer' : ''}`}>
      <header className="bar">
        <button className="icon-btn" aria-label={explorer ? 'Hide the file list' : 'Show the file list'} aria-pressed={explorer} title="Files (B)" onClick={toggleFiles}><Icon name="sidebar" /></button>
        <div className="doc">
          {open ? (
            <>
              <h1 className="sr-only">{file.name || file.id}</h1>
              <button className="doc-title" title="About this process" onClick={() => setDialog({ kind: 'info' })}>{file.name || file.id}</button>
              <button
                className={`status ${s.status}${s.readOnly ? ' failed' : ''}`}
                title={s.saveError ?? (s.path ? `${s.adapter?.label} · ${s.path}` : 'Not saved yet')}
                onClick={() => (s.status === 'failed' || s.dirty) && void s.save()}
              >
                <span className="status-dot" />
                <span className="status-text">{status}</span>
              </button>
              {versions.ready && (
                <button
                  className={`ver-chip ${versions.status.state === 'draft' ? 'wip' : 'published'}`}
                  data-testid="version-chip"
                  title={`${versions.status.state === 'draft' ? 'Work in progress' : 'Published'}${versions.branch ? ` on the branch ${versions.branch}` : ''}. Open the versions and the change log.`}
                  aria-label={versions.status.label}
                  onClick={() => showPanel('versions')}
                >
                  <span className="dot" />
                  <span>{versions.status.label.split(' · ')[0]}<span className="ver-state">{versions.status.label.includes(' · ') ? ` · ${versions.status.label.split(' · ').slice(1).join(' · ')}` : ''}</span></span>
                </button>
              )}
            </>
          ) : <span className="doc-title plain">Props Studio</span>}
        </div>
        <span className="spacer" />
        {open && (
          <>
            <button className="icon-btn" aria-label="Undo" title="Undo (Ctrl+Z)" disabled={!s.canUndo} onClick={s.undo}><Icon name="undo" /></button>
            <button className="icon-btn" aria-label="Redo" title="Redo (Ctrl+Shift+Z)" disabled={!s.canRedo} onClick={s.redo}><Icon name="redo" /></button>
            <span className="sep" />
            <Menu label="Add a step" icon="plus" text="Add step" items={addItems} className="btn hide-narrow" caret />
            <button className="btn hide-narrow lbl-2nd" onClick={doTidy} title="Tidy: line the blocks up, space them and retrace the lines"><Icon name="sparkles" size={16} /><span className="lbl">Tidy</span></button>
            <button className="icon-btn hide-narrow" aria-label="Fit the diagram in the window" title="Fit to window (F)" onClick={() => canvas.current?.fit()}><Icon name="fit" /></button>
            <button
              className={`btn hide-narrow changes-btn${showChanges ? ` on ${versions.status.state === 'draft' ? 'wip' : 'published'}` : ''}`}
              aria-pressed={showChanges}
              onClick={() => setShowChanges((on) => !on)}
              title={showChanges ? 'Hide the changes' : 'Show what changed since the previous version: red while it is work in progress, green once published'}
            >
              <Icon name="diff" size={16} /><span className="lbl">Changes</span>
            </button>
            <span className="sep hide-narrow" />
            <button className={`btn problems-btn${problemCount ? ' has' : ''}`} onClick={() => showPanel('problems')} title="Show problems">
              <Icon name={problemCount ? 'alert' : 'check'} size={16} /><span className="hide-narrow">{problemCount ? `${problemCount} to check` : 'All clear'}</span>
              <span className="show-narrow-inline">{problemCount || ''}</span>
            </button>
            <button className="btn hide-narrow lbl-2nd" onClick={() => setDialog({ kind: 'setup' })} title="Roles and lanes"><Icon name="users" size={16} /><span className="lbl">Roles and lanes</span></button>
            <button className="btn hide-narrow lbl-2nd" onClick={() => setDialog({ kind: 'people' })} title="People and shared roles"><Icon name="person" size={16} /><span className="lbl">People</span></button>
            <button className="btn hide-narrow lbl-2nd" onClick={() => setDialog({ kind: 'import' })} title="Import a table, a Mermaid diagram, a Visio drawing or a process file"><Icon name="upload" size={16} /><span className="lbl">Import</span></button>
            <button className="btn hide-narrow lbl-2nd" onClick={() => setDialog({ kind: 'export' })} title="Export a picture, a table, a board file or the process"><Icon name="download" size={16} /><span className="lbl">Export</span></button>
            <button className="btn primary" disabled={s.readOnly || (!s.dirty && !s.isNew)} onClick={() => void s.save()} title={!s.dirty && !s.isNew && s.adapter?.autosave ? 'Everything is saved: changes are written as you make them' : 'Save (Ctrl+S)'}><Icon name="save" size={16} /><span>{s.adapter?.autosave ? 'Save' : 'Commit'}</span></button>
          </>
        )}
        {!open && (
          <>
            <button className="btn" onClick={() => setDialog({ kind: 'new' })}><Icon name="plus" size={16} /><span>New</span></button>
            <button className="btn" onClick={() => setDialog({ kind: 'import' })}><Icon name="upload" size={16} /><span className="hide-narrow">Import</span></button>
          </>
        )}
        <Menu label="More" icon="more" items={moreItems} align="end" className="icon-btn more-btn" />
        {open && <button className="icon-btn" aria-label={panelOn ? 'Hide the side panel' : 'Show the side panel'} aria-pressed={panelOn} title="Side panel (M)" onClick={() => set({ panel: !panelOn })}><Icon name="panel" /></button>}
      </header>

      <div className="body">
        {explorer && !wide && <div className="scrim" onClick={() => setOverlay(false)} />}
        {wide
          ? (
            <Dock title="Files" side="left" open={explorer} onToggle={toggleFiles} width={settings.explorerWidth} onWidth={(n) => set({ explorerWidth: n })}>
              <div className="files-dock">
                {explorerEl}
              </div>
            </Dock>
          )
          : explorer && explorerEl}
        <main className="work">
          {open ? (
            <>
              <div className="canvas-wrap" data-tone={changes?.tone}>
                <Canvas
                  ref={canvas}
                  file={file}
                  docKey={docKey}
                  selection={selection}
                  group={group}
                  issues={issuesByStep}
                  roleNames={roleNames}
                  processNames={processNames}
                  focusRoles={focusRoles}
                  changes={marked}
                  settings={settings}
                  wide={wide}
                  onSelect={select}
                  onToggle={toggleStep}
                  onGroup={pickGroup}
                  onMove={(id, at) => s.edit((f) => moveStep(f, id, at))}
                  onMoveMany={moveMany}
                  onLegend={applyLegend}
                  onEditLegend={() => setDialog({ kind: 'legend' })}
                  onReshape={(id, via) => edit((x) => setVia(x, id, via))}
                  onRewire={(id, end, step) => edit((x) => moveEnd(x, id, end, step))}
                  onContext={openMenu}
                  onConnect={connect}
                  onCreate={create}
                  onAddAfter={(id) => addAfter(id)}
                  onEditRequest={(sel) => (setSelection(sel), showPanel('details'), askName(sel))}
                  onOpenProcess={openLinked}
                />
                {changes && <ChangesBar changes={changes} className="on-canvas" onHide={() => setShowChanges(false)} />}
                {viewer && (
                  <div className="focus-chip" role="status">
                    Showing {focusLabel}
                    <button className="icon-btn small" aria-label="Show everyone" onClick={() => setViewer(undefined)}><Icon name="close" size={14} /></button>
                  </div>
                )}
                {!file.nodes.length && (
                  <div className="canvas-empty">
                    <p><b>This process has no steps yet.</b></p>
                    <button className="btn primary" onClick={() => addAfter(undefined, 'start')}><Icon name="plus" size={16} /> Add the first step</button>
                  </div>
                )}
                {!wide && <button className="fab" aria-label="Add a step" onClick={() => addAfter()}><Icon name="plus" size={22} /></button>}
              </div>
              {wide
                ? (
                  <>
                    <Dock title="Details" side="right" open={panelOn} onToggle={() => set({ panel: !panelOn })} width={settings.panelWidth} onWidth={(n) => set({ panelWidth: n })}>{panel}</Dock>
                    <Dock title="Comments" side="right" open={commentsOpen} onToggle={() => set({ comments: !commentsOpen })} width={settings.commentsWidth} onWidth={(n) => set({ commentsWidth: n })} badge={commentCount}>
                      <StudioComments procs={procs} at={curIdx} target={cTarget} about={cAbout} label={cLabel} picked={!!selection} onClearPick={() => select(null)} onPatch={patchAt} onGo={goComment} onImport={() => setDialog({ kind: 'comments' })} />
                    </Dock>
                  </>
                )
                : panelOn && panel}
            </>
          ) : (
            <Welcome
              loading={!s.ready || s.loading}
              workspace={s.adapter?.label}
              hasFiles={s.entries.length > 0}
              onNew={() => setDialog({ kind: 'new' })}
              onImport={() => setDialog({ kind: 'import' })}
              onSample={() => void openSample()}
              onFolder={(r) => void s.openFolder(r)}
              onGitHub={(p) => setDialog({ kind: 'github', prefill: p })}
              onBrowser={() => void s.openBrowserStore()}
              onFiles={() => (wide ? set({ drawer: true }) : setOverlay(true))}
            />
          )}
        </main>
      </div>

      {menu && <ContextMenu at={menu.at} label={menu.label} items={menu.items} onClose={closeMenu} />}
      {dropping && (
        <div className="drop-hint" aria-hidden="true">
          <div>
            <Icon name="upload" size={28} />
            <b>Drop a file to import it</b>
            <span>A process (.raci.json), a RACI table (.csv), a Mermaid diagram (.mmd), a Markdown note (.md) or a Visio drawing (.vsdx)</span>
          </div>
        </div>
      )}
      {dialog?.kind === 'new' && (
        <NewDialog
          folder={dialog.folder}
          group={dialog.group ? groupPath(s.workspace, dialog.group).join(' / ') : undefined}
          onCreate={(t, name, folder) => {
            const group = dialog.group
            void s.newProcess(t, name, folder).then((id) => id && group && s.editWorkspace((w) => assignProcess(w, id, group)))
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'move' && <MoveToGroupDialog s={s} path={dialog.path} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'import' && (
        <ImportDialog
          open={open ? file : undefined}
          file={dialog.file}
          text={dialog.text}
          onReview={(text) => setDialog({ kind: 'comments', text })}
          onNew={(f, hint) => s.adopt(f, hint)}
          onMerge={(next) => edit(() => next)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'review-export' && <ReviewExportDialog load={s.listProcesses} current={s.path} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'comments' && (
        <ReviewImportDialog
          file={dialog.file}
          text={dialog.text}
          load={s.listProcesses}
          apply={(path, items) => (path === s.path && suggest('Review comments imported. Publish a version to mark what was reviewed?'), s.patchProcess(path, (f) => applyImport(f, items), 'Add review comments'))}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'export' && <ExportDialog file={file} path={s.path} notes={exportable} all={procs.map((p) => p.file)} onSigned={() => suggest('Sent for signature. Publish a version to mark what was sent?')} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'github' && <GitHubDialog prefill={dialog.prefill} onConnect={s.connectGitHub} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'setup' && <SetupDialog file={file} tab={dialog.tab} onEdit={edit} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'people' && (
        <PeopleDialog
          workspace={s.workspace}
          file={open ? file : undefined}
          onEditProcess={open ? edit : undefined}
          onEdit={s.editWorkspace}
          onSave={() => void s.saveWorkspace()}
          dirty={s.workspaceDirty}
          saving={s.workspaceSaving}
          autosave={!!s.adapter?.autosave && settings.autosave}
          storeLabel={s.adapter?.label ?? 'the workspace'}
          error={s.workspaceError}
          broken={s.workspaceBroken}
          tab={dialog.tab}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'overview' && <OverviewDialog s={s} tab={dialog.tab} initial={dialog.initial} onOpen={openAndSelect} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'settings' && <SettingsDialog settings={settings} section={dialog.section} onChange={set} onReset={reset} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'info' && (
        <InfoDialog
          file={file}
          path={s.path}
          storage={s.adapter?.label}
          onEdit={edit}
          onRenameFile={s.path && !s.isNew ? () => (setDialog(null), void s.renamePath(s.path!)) : undefined}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'backups' && s.adapter && s.path && <BackupsDialog store={s.adapter} path={s.path} file={file} entries={s.entries} readOnly={s.readOnly} onRestore={(older) => edit(() => older)} onClose={() => setDialog(null)} />}
      {nudge && nudge.path === s.path && versions.canPublish && (
        <div className="nudge" role="status">
          <span>{nudge.text}</span>
          <button className="btn small primary" onClick={() => (setNudge(null), void versions.publish())}>Publish…</button>
          <button className="btn small" onClick={() => setNudge(null)}>Not now</button>
        </div>
      )}
      {dialog?.kind === 'legend' && <LegendDialog file={file} onEdit={edit} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'help' && <HelpDialog onClose={() => setDialog(null)} onSample={() => (setDialog(null), void openSample())} />}
      {dialog?.kind === 'palette' && (
        <Palette
          commands={commands}
          steps={open ? file.nodes.map((n) => ({ id: n.id, label: n.label, lane: file.lanes?.find((l) => l.id === n.lane)?.name })) : []}
          onStep={(id) => (setSelection({ kind: 'step', id }), showPanel('details'), canvas.current?.center(id))}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  )
}

function Welcome(props: {
  loading: boolean
  workspace?: string
  hasFiles: boolean
  onNew(): void
  onImport(): void
  onSample(): void
  onFolder(r?: RecentFolder): void
  onGitHub(p?: SavedConnection): void
  onBrowser(): void
  onFiles(): void
}) {
  const [folders, setFolders] = useState<RecentFolder[]>([])
  const repos = savedConnections()
  useEffect(() => {
    void recentFolders().then(setFolders)
  }, [])
  return (
    <div className="welcome">
      <div className="welcome-card">
        <h1>Props Studio</h1>
        <p className="lead">Draw a process as swimlanes, say who is Responsible, Accountable, Consulted and Informed for each step, and keep it all in one plain file.</p>
        {props.loading
          ? <p className="hint">Opening your files…</p>
          : (
            <>
              <div className="welcome-actions">
                <button className="btn primary big" onClick={props.onNew}><Icon name="plus" size={18} /> New process</button>
                <button className="btn big" onClick={props.onImport}><Icon name="upload" size={18} /> Import a file or table</button>
                <button className="btn big" onClick={props.onSample}><Icon name="sparkles" size={18} /> Try the sample</button>
              </div>
              {props.hasFiles && <p className="hint">Or choose a process from the file list. <button className="link" onClick={props.onFiles}>Show the file list</button></p>}
              <h2>Where processes are kept</h2>
              <p className="hint">Now: <b>{props.workspace ?? 'this browser'}</b>. Change it any time from the file list.</p>
              <div className="welcome-places">
                <button className="btn" onClick={props.onBrowser}><Icon name="globe" size={16} /> This browser</button>
                <button className="btn" disabled={!supportsLocalFolders()} title={supportsLocalFolders() ? undefined : 'Needs Chrome or Edge'} onClick={() => props.onFolder()}><Icon name="folder" size={16} /> A folder on this computer</button>
                <button className="btn" onClick={() => props.onGitHub()}><Icon name="github" size={16} /> A GitHub repository</button>
              </div>
              {(folders.length > 0 || repos.length > 0) && (
                <ul className="recents">
                  {folders.map((f) => <li key={f.id}><button className="link" onClick={() => props.onFolder(f)}><Icon name="folder" size={14} /> {f.name}</button></li>)}
                  {repos.map((r) => <li key={`${r.owner}/${r.repo}/${r.path ?? ''}`}><button className="link" onClick={() => props.onGitHub(r)}><Icon name="github" size={14} /> {r.owner}/{r.repo}{r.path ? `/${r.path}` : ''}</button></li>)}
                </ul>
              )}
            </>
          )}
      </div>
    </div>
  )
}

export default function App() {
  return (
    <SettingsProvider>
      <KitProvider>
        <ReactFlowProvider>
          <Shell />
        </ReactFlowProvider>
      </KitProvider>
    </SettingsProvider>
  )
}

