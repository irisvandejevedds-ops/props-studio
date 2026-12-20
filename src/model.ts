import type { ShapeKind } from './types'
// Edits on a process file. Every function returns a new file; nothing is changed in place.
import { titleFromAddress } from './attachments'
import { COL_W, GAP, LABEL_W, LANE_H, NODE_H, NODE_W, PAD, bandAt, layout, columns, neaten } from './layout'
import { LETTERS, SHAPES, STEP_TYPES, hasRaci, type Access, type Attachment, type Handoff, type Letter, type Lane, type Link, type Point, type ProcessFile, type ProcessRef, type Raci, type Role, type Step } from './types'

export * from './types'
export { COL_W, GAP, LABEL_W, LANE_H, NODE_H, NODE_W, PAD, layout, columns } from './layout'

export const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/

/** Lower-case, hyphenated id made from free text. Always matches ID_PATTERN. */
export function slug(text: string, fallback = 'item'): string {
  const s = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const out = s || fallback
  return /^[a-z]/.test(out) ? out : `${fallback}-${out}`
}

export function uniqueId(taken: Iterable<string>, base: string): string {
  const set = taken instanceof Set ? taken : new Set(taken)
  if (!set.has(base)) return base
  for (let n = 2; ; n++) if (!set.has(`${base}-${n}`)) return `${base}-${n}`
}

const nextEdgeId = (file: ProcessFile) => {
  const taken = new Set(file.edges.map((e) => e.id))
  for (let n = file.edges.length + 1; ; n++) if (!taken.has(`e${n}`)) return `e${n}`
}

const round = (p: Point): Point => ({ x: Math.round(p.x), y: Math.round(p.y) })

// ---- process ----

export function setProcessInfo(file: ProcessFile, patch: { name?: string; description?: string; title?: string; legend?: ProcessFile['legend'] }): ProcessFile {
  const next = { ...file }
  if ('title' in patch) next.title = patch.title || undefined
  if ('legend' in patch) next.legend = patch.legend?.length ? patch.legend : undefined
  if ('name' in patch) next.name = patch.name || undefined
  if ('description' in patch) next.description = patch.description || undefined
  return next
}

// ---- steps ----

export function updateStep(file: ProcessFile, id: string, change: (s: Step) => Step): ProcessFile {
  return { ...file, nodes: file.nodes.map((n) => (n.id === id ? change(n) : n)) }
}

/** The nearest spot at or below `p` that does not sit on another step in the same lane. */
function freeSpot(file: ProcessFile, lane: string | undefined, p: Point, ignore?: string): Point {
  const L = layout(file)
  const laned = !!file.lanes?.length
  const peers = file.nodes.filter((n) => n.id !== ignore && (!laned || n.lane === lane))
  let y = p.y
  for (let guard = 0; guard < 60; guard++) {
    const hit = peers.find((n) => {
      const r = L.rel.get(n.id)!
      return Math.abs(r.x - p.x) < NODE_W + 8 && Math.abs(r.y - y) < NODE_H + 8
    })
    if (!hit) break
    y = L.rel.get(hit.id)!.y + NODE_H + GAP
  }
  return round({ x: p.x, y })
}

export interface AddStepOptions { type?: string; lane?: string; after?: string; label?: string }

/** A new step: after another step (and linked to it), or at the end of a lane. */
export function addStep(file: ProcessFile, opts: AddStepOptions = {}): { file: ProcessFile; id: string } {
  const type = opts.type ?? 'task'
  const label = opts.label ?? (type === 'task' ? 'New step' : type[0].toUpperCase() + type.slice(1))
  const id = uniqueId(file.nodes.map((n) => n.id), slug(label, type))
  const L = layout(file)
  const anchor = opts.after ? file.nodes.find((n) => n.id === opts.after) : undefined
  const laned = !!file.lanes?.length
  const lane = laned ? (opts.lane ?? anchor?.lane ?? file.lanes![0].id) : undefined
  const peers = file.nodes.filter((n) => !laned || n.lane === lane)
  const base = anchor && (!opts.lane || opts.lane === anchor.lane) ? L.rel.get(anchor.id)! : undefined
  const x = base ? base.x + COL_W : peers.length ? Math.max(...peers.map((n) => L.rel.get(n.id)!.x)) + COL_W : PAD
  const y = base ? base.y : laned ? (LANE_H - NODE_H) / 2 : PAD
  const position = freeSpot(file, lane, { x, y })
  const step: Step = { id, type, label, lane, position }
  const edges = anchor && anchor.type !== 'end' ? [...file.edges, { id: nextEdgeId(file), source: anchor.id, target: id }] : file.edges
  return { file: { ...file, nodes: [...file.nodes, step], edges }, id }
}

export function duplicateStep(file: ProcessFile, id: string): { file: ProcessFile; id: string } {
  const s = file.nodes.find((n) => n.id === id)
  if (!s) return { file, id }
  const L = layout(file)
  const r = L.rel.get(id)!
  const copyId = uniqueId(file.nodes.map((n) => n.id), `${s.id}-copy`)
  const copy: Step = { ...s, id: copyId, label: `${s.label} (copy)`, position: freeSpot(file, s.lane, { x: r.x + 24, y: r.y }) }
  const at = file.nodes.findIndex((n) => n.id === id)
  const nodes = [...file.nodes.slice(0, at + 1), copy, ...file.nodes.slice(at + 1)]
  return { file: { ...file, nodes }, id: copyId }
}

/** Removes a step and every link that touches it. */
export function deleteStep(file: ProcessFile, id: string): ProcessFile {
  return deleteSteps(file, [id])
}

/** Removes several steps, and every link that touched one of them, as one edit. */
export function deleteSteps(file: ProcessFile, ids: Iterable<string>): ProcessFile {
  const gone = new Set(ids)
  // a group whose last step goes, goes with it
  for (const g of file.nodes) {
    if (g.metadata?.kind !== 'group') continue
    const members = file.nodes.filter((n) => n.metadata?.group === g.id)
    if (members.length && members.every((n) => gone.has(n.id))) gone.add(g.id)
  }
  return {
    ...file,
    nodes: file.nodes.filter((n) => !gone.has(n.id)).map((n) => (gone.has(n.metadata?.group as string) ? inGroup(n, undefined) : n)),
    edges: file.edges.filter((e) => !gone.has(e.source) && !gone.has(e.target)),
  }
}

// ---- groups and looks ----

function inGroup(step: Step, group: string | undefined): Step {
  const { group: _old, ...rest } = step.metadata ?? {}
  const metadata = group ? { ...rest, group } : rest
  return { ...step, metadata: Object.keys(metadata).length ? metadata : undefined }
}

/** Draws a frame round the steps. A step is in one group at a time, and a group left empty is removed. */
export function groupSteps(file: ProcessFile, ids: Iterable<string>, opts: { label?: string; color?: string } = {}): { file: ProcessFile; id: string } | null {
  const want = new Set(ids)
  const members = file.nodes.filter((n) => want.has(n.id) && n.metadata?.kind !== 'group')
  if (!members.length) return null
  const chosen = new Set(members.map((n) => n.id))
  const id = uniqueId(file.nodes.map((n) => n.id), 'group')
  const L = layout(file)
  const position = { x: Math.min(...members.map((n) => L.rel.get(n.id)!.x)), y: Math.min(...members.map((n) => L.rel.get(n.id)!.y)) }
  const frame: Step = { id, type: 'task', label: opts.label ?? 'Group', lane: members[0]!.lane, position, metadata: { kind: 'group', ...(opts.color ? { look: { color: opts.color } } : {}) } }
  const nodes = [frame, ...file.nodes.map((n) => (chosen.has(n.id) ? inGroup(n, id) : n))]
  const holds = (list: Step[], g: string) => list.some((n) => n.metadata?.group === g)
  const emptied = file.nodes.filter((g) => g.metadata?.kind === 'group' && holds(file.nodes, g.id) && !holds(nodes, g.id)).map((g) => g.id)
  return { file: deleteSteps({ ...file, nodes }, emptied), id }
}

/** Takes the frame away and leaves its steps where they are. */
export function ungroup(file: ProcessFile, id: string): ProcessFile {
  return deleteSteps({ ...file, nodes: file.nodes.map((n) => (n.metadata?.group === id ? inGroup(n, undefined) : n)) }, [id])
}

/** Sets or clears (null) the shape and colour of steps; what is not mentioned stays. */
export function setLook(file: ProcessFile, ids: Iterable<string>, patch: { shape?: ShapeKind | null; color?: string | null; entry?: string }): ProcessFile {
  const want = new Set(ids)
  return {
    ...file,
    nodes: file.nodes.map((n) => {
      if (!want.has(n.id)) return n
      const { look: old, ...rest } = n.metadata ?? {}
      const look: { shape?: ShapeKind; color?: string; entry?: string } = { ...(old as object | undefined) }
      // a style chosen by hand no longer follows a legend entry
      delete look.entry
      if (patch.entry) look.entry = patch.entry
      if (patch.shape === null) delete look.shape
      else if (patch.shape) look.shape = patch.shape
      if (patch.color === null) delete look.color
      else if (patch.color) look.color = patch.color
      const metadata = Object.keys(look).length ? { ...rest, look } : rest
      return { ...n, metadata: Object.keys(metadata).length ? metadata : undefined }
    }),
  }
}

// ---- copy and paste ----

export const CLIP_KIND = 'process-raci-studio/steps'

/** Steps lifted out of a process with the links between them and the roles and lanes they use. They can be pasted into any process. */
export interface StepClip {
  kind: typeof CLIP_KIND
  version: 1
  /** id of the process they were copied from */
  from: string
  roles: Role[]
  lanes: Lane[]
  nodes: Step[]
  edges: Link[]
}

/** The steps with these ids as a clip, or null when none of them exist. Positions are written out so a paste keeps the arrangement. */
export function copySteps(file: ProcessFile, ids: Iterable<string>): StepClip | null {
  const want = new Set(ids)
  const L = layout(file)
  const nodes = file.nodes.filter((n) => want.has(n.id)).map((n) => ({ ...structuredClone(n), position: { ...L.rel.get(n.id)! } }))
  if (!nodes.length) return null
  const have = new Set(nodes.map((n) => n.id))
  const roleIds = new Set(nodes.flatMap((n) => [...LETTERS.flatMap((l) => n.raci?.[l] ?? []), ...(n.access?.editors ?? []), ...(n.access?.readers ?? [])]))
  const laneIds = new Set(nodes.map((n) => n.lane).filter((l): l is string => !!l))
  return {
    kind: CLIP_KIND,
    version: 1,
    from: file.id,
    roles: file.roles.filter((r) => roleIds.has(r.id)).map((r) => structuredClone(r)),
    lanes: (file.lanes ?? []).filter((l) => laneIds.has(l.id)).map((l) => ({ ...structuredClone(l), ...(l.roles ? { roles: l.roles.filter((r) => roleIds.has(r)) } : {}) })),
    nodes,
    edges: file.edges.filter((e) => have.has(e.source) && have.has(e.target)).map((e) => structuredClone(e)),
  }
}

/** A clip from text (the clipboard, a file), or null when the text is not one. Strict, because anything can be on the clipboard. */
export function parseClip(text: string): StepClip | null {
  const t = text.trim()
  if (!t.startsWith('{') || t.length > 2_000_000) return null
  let data: Partial<StepClip> | null
  try {
    data = JSON.parse(t)
  } catch {
    return null
  }
  if (!data || data.kind !== CLIP_KIND || data.version !== 1 || !Array.isArray(data.nodes) || !data.nodes.length) return null
  const clip = { roles: [], lanes: [], edges: [], ...data } as StepClip
  try {
    // the same checks a file gets on opening: shapes, unique ids, and every reference points at something in the clip
    const checked = checkProcess({ schemaVersion: 1, id: 'clip', roles: clip.roles, lanes: clip.lanes, nodes: clip.nodes, edges: clip.edges })
    clip.nodes = checked.nodes
  } catch {
    return null
  }
  return { ...clip, from: typeof clip.from === 'string' ? clip.from : '' }
}

export interface Pasted { file: ProcessFile; ids: string[]; addedRoles: string[]; addedLanes: string[] }

const norm = (s: string | undefined) => (s ?? '').trim().toLowerCase()

/**
 * Puts a clip into a process. Roles and lanes are matched by name, so a clip from another process lines up with this
 * one, and are added when they are missing (a process with no lanes stays without). Steps and links get fresh ids, and
 * nothing lands on top of a step that is already there. Into the process it came from, the copy sits a little to the side.
 */
export function pasteSteps(file: ProcessFile, clip: StepClip, opts: { nudge?: number } = {}): Pasted {
  let work = file
  const addedRoles: string[] = []
  const addedLanes: string[] = []

  const roleMap = new Map<string, string>()
  for (const r of clip.roles) {
    const same = work.roles.filter((x) => norm(x.name) === norm(r.name))
    const match = same.find((x) => norm(x.department) === norm(r.department)) ?? same[0]
    if (match) {
      roleMap.set(r.id, match.id)
      continue
    }
    const id = uniqueId(work.roles.map((x) => x.id), r.id)
    work = { ...work, roles: [...work.roles, { ...structuredClone(r), id }] }
    roleMap.set(r.id, id)
    addedRoles.push(r.name)
  }

  const laneMap = new Map<string, string>()
  if (work.lanes?.length) {
    for (const l of clip.lanes) {
      const match = work.lanes!.find((x) => norm(x.name) === norm(l.name))
      if (match) {
        laneMap.set(l.id, match.id)
        continue
      }
      const id = uniqueId(work.lanes!.map((x) => x.id), l.id)
      const lane: Lane = { ...structuredClone(l), id, ...(l.roles ? { roles: l.roles.map((r) => roleMap.get(r)).filter((r): r is string => !!r) } : {}) }
      work = { ...work, lanes: [...work.lanes!, lane] }
      laneMap.set(l.id, id)
      addedLanes.push(l.name)
    }
  }

  const taken = new Set(work.nodes.map((n) => n.id))
  const idMap = new Map<string, string>()
  for (const n of clip.nodes) {
    const id = uniqueId(taken, n.id)
    taken.add(id)
    idMap.set(n.id, id)
  }
  const shift = (opts.nudge ?? (clip.from === file.id ? 1 : 0)) * 24
  const ids: string[] = []
  for (const n of clip.nodes) {
    const lane = n.lane ? laneMap.get(n.lane) : undefined
    const raci: Raci = {}
    for (const l of LETTERS) {
      const mapped = (n.raci?.[l] ?? []).map((r) => roleMap.get(r)).filter((r): r is string => !!r)
      if (mapped.length) raci[l] = [...new Set(mapped)]
    }
    const { lane: _lane, raci: _raci, position: _position, access: _access, ...rest } = structuredClone(n)
    // a pasted step stays with its group only when the group came with it
    if (rest.metadata?.group) {
      const group = idMap.get(rest.metadata.group as string)
      if (group) rest.metadata.group = group
      else delete rest.metadata.group
    }
    const at = freeSpot(work, lane, { x: (n.position?.x ?? 20) + shift, y: (n.position?.y ?? 20) + shift })
    const access = cleanAccess({
      editors: (n.access?.editors ?? []).map((r) => roleMap.get(r)).filter((r): r is string => !!r),
      readers: (n.access?.readers ?? []).map((r) => roleMap.get(r)).filter((r): r is string => !!r),
    })
    const step: Step = { ...rest, id: idMap.get(n.id)!, ...(lane ? { lane } : {}), position: at, ...(Object.keys(raci).length ? { raci } : {}), ...(access ? { access } : {}) }
    work = { ...work, nodes: [...work.nodes, step] }
    ids.push(step.id)
  }

  const edges = [...work.edges]
  for (const e of clip.edges) {
    const source = idMap.get(e.source)
    const target = idMap.get(e.target)
    if (!source || !target) continue
    const used = new Set(edges.map((x) => x.id))
    let n = edges.length + 1
    while (used.has(`e${n}`)) n++
    edges.push({ ...structuredClone(e), id: `e${n}`, source, target })
  }
  return { file: { ...work, edges }, ids, addedRoles, addedLanes }
}

/**
 * A drag on the canvas, written back as lane plus lane-relative position. Several steps can be dropped at once:
 * every drop is read against the layout as it was before the drag, so moving a group across lanes stays consistent.
 */
export function moveSteps(file: ProcessFile, moves: { id: string; at: Point }[]): ProcessFile {
  const L = layout(file)
  const to = new Map(moves.map((m) => [m.id, m.at]))
  return {
    ...file,
    nodes: file.nodes.map((s) => {
      const at = to.get(s.id)
      if (!at) return s
      const band = bandAt(L, at.y + NODE_H / 2)
      if (!band) return { ...s, position: round(at) }
      const position = round({
        x: Math.max(4, at.x - LABEL_W),
        y: Math.min(Math.max(4, band.h - NODE_H - 4), Math.max(4, at.y - band.y)),
      })
      return { ...s, lane: band.id, position }
    }),
  }
}

export const moveStep = (file: ProcessFile, id: string, at: Point): ProcessFile => moveSteps(file, [{ id, at }])

/** Several steps to one lane, each placed where it does not sit on another step. */
export function changeLanes(file: ProcessFile, ids: string[], lane: string | undefined): ProcessFile {
  return ids.reduce((f, id) => changeLane(f, id, lane), file)
}

export function changeLane(file: ProcessFile, id: string, lane: string | undefined): ProcessFile {
  const r = layout(file).rel.get(id)
  if (!r) return file
  const position = freeSpot(file, lane, { x: Math.max(4, r.x), y: (LANE_H - NODE_H) / 2 }, id)
  return updateStep(file, id, (s) => ({ ...s, lane, position }))
}

export function setStepType(file: ProcessFile, id: string, type: string): ProcessFile {
  return updateStep(file, id, (s) => ({ ...s, type }))
}

// ---- attachments, access, hand-offs ----

const nextItemId = (items: { id: string }[], prefix: string) => uniqueId(items.map((i) => i.id), `${prefix}${items.length + 1}`)

/** Adds a hyperlink or storage path to a step. A blank address adds nothing. */
export function addAttachment(step: Step, draft: { url: string; title?: string; platform?: string }): Step {
  const url = draft.url.trim()
  if (!url) return step
  const list = step.attachments ?? []
  const item: Attachment = { id: nextItemId(list, 'a'), title: (draft.title ?? '').trim() || titleFromAddress(url), url, ...(draft.platform ? { platform: draft.platform } : {}) }
  return { ...step, attachments: [...list, item] }
}

export function updateAttachment(step: Step, id: string, patch: Partial<Pick<Attachment, 'title' | 'url' | 'platform'>>): Step {
  if (!step.attachments) return step
  const attachments = step.attachments.map((a) => {
    if (a.id !== id) return a
    const next = { ...a, ...patch }
    if (!next.platform) delete next.platform
    return next
  })
  return { ...step, attachments }
}

export function removeAttachment(step: Step, id: string): Step {
  const attachments = (step.attachments ?? []).filter((a) => a.id !== id)
  const { attachments: _gone, ...rest } = step
  return attachments.length ? { ...rest, attachments } : rest
}

export function moveAttachment(step: Step, id: string, delta: number): Step {
  const list = step.attachments ?? []
  const from = list.findIndex((a) => a.id === id)
  const to = from + delta
  if (from < 0 || to < 0 || to >= list.length) return step
  const next = [...list]
  next.splice(to, 0, next.splice(from, 1)[0])
  return { ...step, attachments: next }
}

function withoutRole(a: Access, role: string): Access {
  return { editors: a.editors?.filter((r) => r !== role), readers: a.readers?.filter((r) => r !== role) }
}
/** Access without empty lists, or undefined when nobody is named. */
export function cleanAccess(a: Access | undefined): Access | undefined {
  if (!a) return undefined
  const out: Access = {}
  if (a.editors?.length) out.editors = [...new Set(a.editors)]
  if (a.readers?.length) out.readers = [...new Set(a.readers)]
  return out.editors || out.readers ? out : undefined
}

/** Gives a role edit or read-only access to a document, or takes it away. Someone who can edit can also read, so the two lists never overlap. */
export function setAccess(step: Step, role: string, level: 'editors' | 'readers' | 'none'): Step {
  const base = withoutRole(step.access ?? {}, role)
  if (level !== 'none') base[level] = [...(base[level] ?? []), role]
  const access = cleanAccess(base)
  const { access: _old, ...rest } = step
  return access ? { ...rest, access } : rest
}
export const accessOf = (step: Step, role: string): 'editors' | 'readers' | 'none' =>
  step.access?.editors?.includes(role) ? 'editors' : step.access?.readers?.includes(role) ? 'readers' : 'none'

export function addHandoff(step: Step, to: ProcessRef & { step: string }, label?: string): Step {
  const list = step.handoffs ?? []
  if (list.some((h) => h.process === to.process && h.step === to.step)) return step
  const item: Handoff = { id: nextItemId(list, 'h'), process: to.process, step: to.step, ...(to.path ? { path: to.path } : {}), ...(label?.trim() ? { label: label.trim() } : {}) }
  return { ...step, handoffs: [...list, item] }
}

export function updateHandoff(step: Step, id: string, patch: Partial<Pick<Handoff, 'label' | 'process' | 'step' | 'path'>>): Step {
  if (!step.handoffs) return step
  return {
    ...step,
    handoffs: step.handoffs.map((h) => {
      if (h.id !== id) return h
      const next = { ...h, ...patch }
      if (!next.label) delete next.label
      if (!next.path) delete next.path
      return next
    }),
  }
}

export function removeHandoff(step: Step, id: string): Step {
  const handoffs = (step.handoffs ?? []).filter((h) => h.id !== id)
  const { handoffs: _gone, ...rest } = step
  return handoffs.length ? { ...rest, handoffs } : rest
}

export function setSubprocess(step: Step, ref: ProcessRef | undefined): Step {
  const { subprocess: _old, ...rest } = step
  return ref ? { ...rest, subprocess: { process: ref.process, ...(ref.step ? { step: ref.step } : {}), ...(ref.path ? { path: ref.path } : {}) } } : rest
}

// ---- links ----

/** Keeps the corners someone gave a line, or forgets them (undefined), so that it is traced again. */
export function setVia(file: ProcessFile, id: string, via: Point[] | undefined): ProcessFile {
  return {
    ...file,
    edges: file.edges.map((e) => {
      if (e.id !== id) return e
      const { via: _old, ...rest } = e.metadata ?? {}
      const metadata = via?.length ? { ...rest, via: via.map(round) } : rest
      return { ...e, metadata: Object.keys(metadata).length ? metadata : undefined }
    }),
  }
}

/** Forgets every hand-made line shape. */
export const straightenAll = (file: ProcessFile): ProcessFile => file.edges.reduce((f, e) => (e.metadata?.via ? setVia(f, e.id, undefined) : f), file)

/** A line whose two blocks moved together keeps its shape and goes with them. */
export function carryBends(before: ProcessFile, after: ProcessFile): ProcessFile {
  const a = layout(before).at
  const b = layout(after).at
  const delta = (id: string) => ({ x: (b.get(id)?.x ?? 0) - (a.get(id)?.x ?? 0), y: (b.get(id)?.y ?? 0) - (a.get(id)?.y ?? 0) })
  return after.edges.reduce((f, e) => {
    const via = e.metadata?.via as Point[] | undefined
    if (!via) return f
    const s = delta(e.source)
    const t = delta(e.target)
    if ((!s.x && !s.y) || Math.abs(s.x - t.x) > 1 || Math.abs(s.y - t.y) > 1) return f
    return setVia(f, e.id, via.map((p) => ({ x: p.x + s.x, y: p.y + s.y })))
  }, after)
}

export function addLink(file: ProcessFile, source: string, target: string, label?: string): ProcessFile {
  if (source === target || file.edges.some((e) => e.source === source && e.target === target)) return file
  if (!file.nodes.some((n) => n.id === source) || !file.nodes.some((n) => n.id === target)) return file
  return { ...file, edges: [...file.edges, { id: nextEdgeId(file), source, target, ...(label ? { label } : {}) }] }
}

/** Moves one end of a link to another block. Nothing changes if that would loop on itself or double an existing link. */
export function moveEnd(file: ProcessFile, id: string, end: 'source' | 'target', step: string): ProcessFile {
  const e = file.edges.find((x) => x.id === id)
  if (!e || e[end] === step || !file.nodes.some((n) => n.id === step)) return file
  const next = { ...e, [end]: step }
  if (next.source === next.target || file.edges.some((x) => x.id !== id && x.source === next.source && x.target === next.target)) return file
  // the shape it was dragged into belonged to the old blocks
  return setVia({ ...file, edges: file.edges.map((x) => (x.id === id ? next : x)) }, id, undefined)
}

export function updateLink(file: ProcessFile, id: string, patch: Partial<Pick<Link, 'label' | 'condition'>>): ProcessFile {
  return {
    ...file,
    edges: file.edges.map((e) => {
      if (e.id !== id) return e
      const next = { ...e, ...patch }
      if (!next.label) delete next.label
      if (!next.condition) delete next.condition
      return next
    }),
  }
}

export const deleteLink = (file: ProcessFile, id: string): ProcessFile => ({ ...file, edges: file.edges.filter((e) => e.id !== id) })

export function reverseLink(file: ProcessFile, id: string): ProcessFile {
  const e = file.edges.find((x) => x.id === id)
  if (!e || file.edges.some((x) => x.source === e.target && x.target === e.source)) return file
  return { ...file, edges: file.edges.map((x) => (x.id === id ? { ...x, source: x.target, target: x.source } : x)) }
}

// ---- RACI ----

export const lettersFor = (step: Step, role: string): Letter[] => LETTERS.filter((l) => step.raci?.[l]?.includes(role))

export function setLetters(step: Step, role: string, letters: Letter[]): Step {
  const raci: Raci = {}
  for (const l of LETTERS) {
    const current = step.raci?.[l] ?? []
    const has = current.includes(role)
    const want = letters.includes(l)
    const list = want && !has ? [...current, role] : !want && has ? current.filter((r) => r !== role) : current
    if (list.length) raci[l] = list
  }
  return { ...step, raci: Object.keys(raci).length ? raci : undefined }
}

const CYCLE: Letter[][] = [[], ['R'], ['A'], ['A', 'R'], ['C'], ['I']]

/** The value a matrix cell takes when tapped. */
export function nextLetters(current: Letter[]): Letter[] {
  const at = CYCLE.findIndex((c) => c.join() === [...current].sort().join())
  return at < 0 ? [] : CYCLE[(at + 1) % CYCLE.length]
}

export function toggleLetter(step: Step, role: string, letter: Letter): Step {
  const now = lettersFor(step, role)
  return setLetters(step, role, now.includes(letter) ? now.filter((x) => x !== letter) : [...now, letter])
}

/** Puts a letter for a role on every listed step (other than start and end steps), or takes it off them all. */
export function setLetterOn(file: ProcessFile, ids: string[], role: string, letter: Letter, on: boolean): ProcessFile {
  const picked = new Set(ids)
  return {
    ...file,
    nodes: file.nodes.map((n) => {
      if (!picked.has(n.id) || n.type === 'start' || n.type === 'end') return n
      const now = lettersFor(n, role)
      if (now.includes(letter) === on) return n
      return setLetters(n, role, on ? [...now, letter] : now.filter((x) => x !== letter))
    }),
  }
}

/** How many steps each role is R, A, C or I on. */
export function tally(file: ProcessFile): Map<string, Record<Letter, number>> {
  const out = new Map<string, Record<Letter, number>>(file.roles.map((r) => [r.id, { A: 0, R: 0, C: 0, I: 0 }]))
  for (const s of file.nodes) for (const l of LETTERS) for (const r of s.raci?.[l] ?? []) if (out.has(r)) out.get(r)![l]++
  return out
}

// ---- roles ----

export function addRole(file: ProcessFile, name: string, department?: string): { file: ProcessFile; id: string } {
  const id = uniqueId(file.roles.map((r) => r.id), slug(name, 'role'))
  const role: Role = { id, name: name.trim() || 'New role', ...(department?.trim() ? { department: department.trim() } : {}) }
  return { file: { ...file, roles: [...file.roles, role] }, id }
}

export function updateRole(file: ProcessFile, id: string, patch: Partial<Pick<Role, 'name' | 'department'>>): ProcessFile {
  return {
    ...file,
    roles: file.roles.map((r) => {
      if (r.id !== id) return r
      const next = { ...r, ...patch }
      if (!next.department?.trim()) delete next.department
      return next
    }),
  }
}

/** Removes a role from the list, from every assignment and from every lane. */
export function deleteRole(file: ProcessFile, id: string): ProcessFile {
  return {
    ...file,
    roles: file.roles.filter((r) => r.id !== id),
    lanes: file.lanes?.map((l) => (l.roles ? { ...l, roles: l.roles.filter((r) => r !== id) } : l)),
    nodes: file.nodes.map((n) => {
      let s = n
      if (n.raci) for (const l of LETTERS) if (n.raci[l]?.includes(id)) s = setLetters(s, id, lettersFor(s, id).filter((x) => x !== l))
      if (s.access && (s.access.editors?.includes(id) || s.access.readers?.includes(id))) s = { ...s, access: cleanAccess(withoutRole(s.access, id)) }
      return s
    }),
  }
}

function moveItem<T>(list: T[], index: number, delta: number): T[] {
  const to = index + delta
  if (index < 0 || to < 0 || to >= list.length) return list
  const next = [...list]
  next.splice(to, 0, next.splice(index, 1)[0])
  return next
}

export function moveRole(file: ProcessFile, id: string, delta: number): ProcessFile {
  const roles = moveItem(file.roles, file.roles.findIndex((r) => r.id === id), delta)
  return roles === file.roles ? file : { ...file, roles }
}

// ---- lanes ----

export function addLane(file: ProcessFile, name: string, roles?: string[]): { file: ProcessFile; id: string } {
  const id = uniqueId((file.lanes ?? []).map((l) => l.id), slug(name, 'lane'))
  const lane: Lane = { id, name: name.trim() || 'New lane', ...(roles ? { roles } : {}) }
  if (file.lanes?.length) return { file: { ...file, lanes: [...file.lanes, lane] }, id }
  // the first lane takes every existing step
  const first = { ...file, lanes: [lane], nodes: file.nodes.map((n) => ({ ...n, lane: id, position: undefined })) }
  return { file: tidy(first), id }
}

export function updateLane(file: ProcessFile, id: string, patch: Partial<Pick<Lane, 'name' | 'roles'>>): ProcessFile {
  return {
    ...file,
    lanes: file.lanes?.map((l) => {
      if (l.id !== id) return l
      const next = { ...l, ...patch }
      if (!next.roles?.length) delete next.roles
      return next
    }),
  }
}

export function setLaneColor(file: ProcessFile, id: string, color: string | undefined): ProcessFile {
  return {
    ...file,
    lanes: file.lanes?.map((l) => {
      if (l.id !== id) return l
      const metadata = { ...l.metadata }
      if (color) metadata.color = color
      else delete metadata.color
      return { ...l, metadata: Object.keys(metadata).length ? metadata : undefined }
    }),
  }
}

/** Removes a lane; its steps go to `to`, or to "No lane". */
export function deleteLane(file: ProcessFile, id: string, to?: string): ProcessFile {
  let next: ProcessFile = { ...file, lanes: file.lanes?.filter((l) => l.id !== id) }
  for (const n of file.nodes) if (n.lane === id) next = changeLane({ ...next, nodes: next.nodes.map((m) => (m.id === n.id ? { ...m, lane: to && to !== id ? to : undefined } : m)) }, n.id, to && to !== id ? to : undefined)
  if (!next.lanes?.length) {
    const { lanes: _gone, ...rest } = next
    return tidy({ ...rest, nodes: rest.nodes.map((n) => ({ ...n, lane: undefined, position: undefined })) })
  }
  return next
}

export function moveLane(file: ProcessFile, id: string, delta: number): ProcessFile {
  if (!file.lanes) return file
  const lanes = moveItem(file.lanes, file.lanes.findIndex((l) => l.id === id), delta)
  return lanes === file.lanes ? file : { ...file, lanes }
}

// ---- layout tools ----

/** Writes a clean layout (columns by flow, stacked rows in a lane) into every step. */
export function tidy(file: ProcessFile): ProcessFile {
  const bare = { ...file, nodes: file.nodes.map((n) => ({ ...n, position: undefined })) }
  const L = layout(bare)
  return { ...file, nodes: file.nodes.map((n) => ({ ...n, position: round(L.rel.get(n.id)!) })) }
}

/** Tidy: keeps the arrangement and neatens it. With lanes, or before anything has a place, it is laid out afresh. */
export function tidyUp(file: ProcessFile): ProcessFile {
  const placed = file.nodes.filter((n) => n.position && n.metadata?.kind !== 'group')
  if (file.lanes?.length || placed.length < file.nodes.filter((n) => n.metadata?.kind !== 'group').length) return tidy(file)
  const at = new Map(placed.map((n) => [n.id, { ...n.position! }]))
  const points = [...at.values()]
  neaten(points, NODE_H / 2)
  const minX = Math.min(...points.map((p) => p.x))
  const minY = Math.min(...points.map((p) => p.y))
  return { ...file, nodes: file.nodes.map((n) => (at.has(n.id) ? { ...n, position: { x: Math.round(at.get(n.id)!.x - minX + PAD), y: Math.round(at.get(n.id)!.y - minY + PAD) } } : n)) }
}

/** Rebuilds the lanes from the roles: one lane per role, or one per department. Returns the same file if no step has a role. */
export function regroup(file: ProcessFile, by: 'role' | 'department'): ProcessFile {
  const role = new Map(file.roles.map((r) => [r.id, r]))
  const label = (r: Role) => (by === 'role' ? r.name : r.department?.trim() || r.name)
  const owner = (s: Step) => {
    const id = [...(s.raci?.R ?? []), ...(s.raci?.A ?? [])].find((x) => role.has(x))
    return id ? label(role.get(id)!) : undefined
  }
  const laneOf = new Map<string, string>()
  for (const s of file.nodes) {
    const o = owner(s)
    if (o) laneOf.set(s.id, o)
  }
  if (!laneOf.size) return file
  // steps without an owner (start, end, decisions) follow the step before them, or else the one after
  const near = (id: string, dir: 'in' | 'out') => file.edges.filter((e) => (dir === 'in' ? e.target : e.source) === id).map((e) => (dir === 'in' ? e.source : e.target))
  for (let pass = 0; pass < file.nodes.length; pass++) {
    let changed = false
    for (const s of file.nodes) {
      if (laneOf.has(s.id)) continue
      const from = [...near(s.id, 'in'), ...near(s.id, 'out')].find((x) => laneOf.has(x))
      if (from) {
        laneOf.set(s.id, laneOf.get(from)!)
        changed = true
      }
    }
    if (!changed) break
  }
  const names: string[] = []
  for (const r of file.roles) if ([...laneOf.values()].includes(label(r)) && !names.includes(label(r))) names.push(label(r))
  for (const v of laneOf.values()) if (!names.includes(v)) names.push(v)
  const ids = new Map<string, string>()
  for (const n of names) ids.set(n, uniqueId(ids.values(), slug(n, 'lane')))
  const lanes: Lane[] = names.map((n) => ({
    id: ids.get(n)!,
    name: n,
    roles: file.roles.filter((r) => label(r) === n).map((r) => r.id),
  }))
  const fallback = lanes[0].id
  const nodes = file.nodes.map((s) => ({ ...s, lane: ids.get(laneOf.get(s.id) ?? '') ?? fallback }))
  return tidy({ ...file, lanes, nodes })
}

/** Steps in flow order (by column, then file order). */
export function flowOrder(file: ProcessFile): Step[] {
  const col = columns(file)
  return file.nodes.map((n, i) => ({ n, i })).sort((a, b) => (col.get(a.n.id)! - col.get(b.n.id)!) || a.i - b.i).map((x) => x.n)
}

export const raciSteps = (file: ProcessFile) => file.nodes.filter(hasRaci)

// ---- files ----

const KEYS = {
  file: ['$schema', 'schemaVersion', 'id', 'name', 'title', 'description', 'legend', 'roles', 'lanes', 'nodes', 'edges', 'comments', 'metadata'],
  role: ['id', 'name', 'department', 'metadata'],
  lane: ['id', 'name', 'roles', 'metadata'],
  node: ['id', 'type', 'label', 'lane', 'position', 'description', 'sla', 'notes', 'raci', 'attachments', 'access', 'subprocess', 'handoffs', 'comments', 'metadata'],
  attachment: ['id', 'title', 'url', 'platform'],
  access: ['editors', 'readers'],
  ref: ['process', 'step', 'path'],
  handoff: ['id', 'process', 'step', 'path', 'label'],
  edge: ['id', 'source', 'target', 'label', 'condition', 'comments', 'metadata'],
}

function ordered(o: object, keys: string[]): Record<string, unknown> {
  const src = o as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k]
  for (const k of Object.keys(src)) if (!(k in out) && src[k] !== undefined) out[k] = src[k]
  return out
}

/** The file as text: stable key order so version-control diffs show only real changes. */
export function serialize(file: ProcessFile): string {
  const out = ordered(file, KEYS.file)
  // a role or lane must have a name for the file to open again, so an empty one is written as its id
  out.roles = file.roles.map((r) => ordered({ ...r, name: r.name || r.id }, KEYS.role))
  if (file.lanes) out.lanes = file.lanes.map((l) => ordered({ ...l, name: l.name || l.id }, KEYS.lane))
  out.nodes = file.nodes.map((n) => {
    const node = ordered(n, KEYS.node)
    if (n.position) node.position = { x: n.position.x, y: n.position.y }
    if (n.raci) node.raci = ordered(n.raci, ['R', 'A', 'C', 'I'])
    if (n.attachments) node.attachments = n.attachments.map((a) => ordered(a, KEYS.attachment))
    if (n.access) node.access = ordered(n.access, KEYS.access)
    if (n.subprocess) node.subprocess = ordered(n.subprocess, KEYS.ref)
    if (n.handoffs) node.handoffs = n.handoffs.map((h) => ordered(h, KEYS.handoff))
    return node
  })
  out.edges = file.edges.map((e) => ordered(e, KEYS.edge))
  return JSON.stringify(out, null, 2) + '\n'
}

// ---- reading files ----

/** Problems in the shape of parsed JSON: wrong types, bad ids, missing fields. */
export function shapeProblems(data: unknown): string[] {
  const out: string[] = []
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  const id = (v: unknown, what: string) => {
    if (typeof v !== 'string' || !ID_PATTERN.test(v)) out.push(`${what} needs an id of letters, digits, - or _ that starts with a letter (got ${JSON.stringify(v)})`)
  }
  if (!isObj(data)) return ['Not a process file']
  if (data.schemaVersion === undefined) out.push('Missing schemaVersion')
  else if (data.schemaVersion !== 1) out.push(`Unsupported schemaVersion ${JSON.stringify(data.schemaVersion)} (this app reads version 1)`)
  id(data.id, 'The process')
  for (const key of ['roles', 'nodes', 'edges'] as const) if (!Array.isArray(data[key])) out.push(`"${key}" must be a list`)
  if (data.lanes !== undefined && !Array.isArray(data.lanes)) out.push('"lanes" must be a list')
  const commentProblems = (v: unknown, what: string) => {
    if (v === undefined) return
    if (!Array.isArray(v)) return void out.push(`${what} comments must be a list`)
    for (const c of v) {
      if (!isObj(c) || typeof c.id !== 'string' || typeof c.text !== 'string' || typeof c.author !== 'string' || typeof c.at !== 'string' || (c.resolved !== undefined && typeof c.resolved !== 'boolean') || (c.about !== undefined && c.about !== 'raci' && c.about !== 'record')) {
        return void out.push(`${what} has a comment that needs an id, author, at, and text`)
      }
    }
  }
  commentProblems(data.comments, 'The process')
  if (data.title !== undefined && typeof data.title !== 'string') out.push('"title" must be text')
  if (data.legend !== undefined && !(Array.isArray(data.legend) && data.legend.every((i) => isObj(i) && typeof i.label === 'string' && (SHAPES as readonly unknown[]).includes(i.shape) && (i.color === undefined || typeof i.color === 'string')))) out.push(`"legend" must be a list of {label, shape, color}, with shape one of ${SHAPES.join(', ')}`)
  const list = (key: string) => (Array.isArray(data[key]) ? (data[key] as unknown[]) : [])
  list('roles').forEach((r, i) => {
    if (!isObj(r)) return void out.push(`Role ${i + 1} is not an object`)
    id(r.id, `Role ${i + 1}`)
    if (typeof r.name !== 'string' || !r.name) out.push(`Role "${String(r.id)}" needs a name`)
  })
  list('lanes').forEach((l, i) => {
    if (!isObj(l)) return void out.push(`Lane ${i + 1} is not an object`)
    id(l.id, `Lane ${i + 1}`)
    if (typeof l.name !== 'string' || !l.name) out.push(`Lane "${String(l.id)}" needs a name`)
    if (l.roles !== undefined && !(Array.isArray(l.roles) && l.roles.every((x) => typeof x === 'string'))) out.push(`Lane "${String(l.id)}" roles must be a list of role ids`)
  })
  list('nodes').forEach((n, i) => {
    if (!isObj(n)) return void out.push(`Step ${i + 1} is not an object`)
    id(n.id, `Step ${i + 1}`)
    const name = `Step "${String(n.id)}"`
    if (typeof n.type !== 'string' || !((STEP_TYPES as readonly string[]).includes(n.type) || /^x-[A-Za-z0-9_-]+$/.test(n.type))) out.push(`${name} has an unknown type ${JSON.stringify(n.type)}`)
    if (typeof n.label !== 'string') out.push(`${name} needs a label`)
    if (n.lane !== undefined && typeof n.lane !== 'string') out.push(`${name} lane must be a lane id`)
    if (n.position !== undefined && !(isObj(n.position) && typeof n.position.x === 'number' && typeof n.position.y === 'number')) out.push(`${name} position must be {x, y} numbers`)
    for (const k of ['description', 'sla', 'notes']) if (n[k] !== undefined && typeof n[k] !== 'string') out.push(`${name} ${k} must be text`)
    if (n.attachments !== undefined) {
      if (!Array.isArray(n.attachments)) out.push(`${name} attachments must be a list`)
      else
        n.attachments.forEach((a: unknown, k: number) => {
          if (!isObj(a)) return void out.push(`${name} attachment ${k + 1} is not an object`)
          id(a.id, `${name} attachment ${k + 1}`)
          if (typeof a.title !== 'string') out.push(`${name} attachment ${k + 1} needs a title`)
          if (typeof a.url !== 'string' || !a.url.trim()) out.push(`${name} attachment ${k + 1} needs an address`)
          if (a.platform !== undefined && typeof a.platform !== 'string') out.push(`${name} attachment ${k + 1} platform must be text`)
        })
    }
    if (n.access !== undefined) {
      if (!isObj(n.access)) out.push(`${name} access must be an object`)
      else for (const k of ['editors', 'readers']) if (n.access[k] !== undefined && !(Array.isArray(n.access[k]) && (n.access[k] as unknown[]).every((x) => typeof x === 'string'))) out.push(`${name} access.${k} must be a list of role ids`)
    }
    if (n.subprocess !== undefined && !(isObj(n.subprocess) && typeof n.subprocess.process === 'string' && n.subprocess.process)) out.push(`${name} subprocess must name a process`)
    if (n.handoffs !== undefined) {
      if (!Array.isArray(n.handoffs)) out.push(`${name} handoffs must be a list`)
      else
        n.handoffs.forEach((h: unknown, k: number) => {
          if (!isObj(h)) return void out.push(`${name} hand-off ${k + 1} is not an object`)
          id(h.id, `${name} hand-off ${k + 1}`)
          if (typeof h.process !== 'string' || !h.process || typeof h.step !== 'string' || !h.step) out.push(`${name} hand-off ${k + 1} needs a process and a step`)
        })
    }
    commentProblems(n.comments, name)
    // the fields the Props Studio line used before the two lines were merged: still read, then turned into the ones above
    if (n.opens !== undefined && (typeof n.opens !== 'string' || !ID_PATTERN.test(n.opens))) out.push(`${name} opens must be the id of another process`)
    if (n.record !== undefined) {
      if (!isObj(n.record)) out.push(`${name} record must be an object`)
      else {
        for (const k of ['responsible', 'readers', 'editors']) if (n.record[k] !== undefined && !(Array.isArray(n.record[k]) && (n.record[k] as unknown[]).every((x) => typeof x === 'string'))) out.push(`${name} record.${k} must be a list of role ids`)
        if (n.record.link !== undefined && typeof n.record.link !== 'string') out.push(`${name} record.link must be text`)
      }
    }
    if (n.raci !== undefined) {
      if (!isObj(n.raci)) out.push(`${name} raci must be an object`)
      else for (const l of LETTERS) if (n.raci[l] !== undefined && !(Array.isArray(n.raci[l]) && (n.raci[l] as unknown[]).every((x) => typeof x === 'string'))) out.push(`${name} raci.${l} must be a list of role ids`)
    }
  })
  list('edges').forEach((e, i) => {
    if (!isObj(e)) return void out.push(`Link ${i + 1} is not an object`)
    id(e.id, `Link ${i + 1}`)
    if (typeof e.source !== 'string' || typeof e.target !== 'string') out.push(`Link "${String(e.id)}" needs a source and a target`)
    commentProblems(e.comments, `Link "${String(e.id)}"`)
  })
  return out
}

/** Duplicate ids and references to things that are not there. Empty means the canvas can show it. */
export function integrity(file: ProcessFile): string[] {
  const out: string[] = []
  const dupes = (items: { id: string }[], what: string) => {
    const seen = new Set<string>()
    for (const i of items) {
      if (seen.has(i.id)) out.push(`Duplicate ${what} id "${i.id}"`)
      seen.add(i.id)
    }
  }
  dupes(file.roles, 'role')
  dupes(file.lanes ?? [], 'lane')
  dupes(file.nodes, 'step')
  dupes(file.edges, 'link')
  const roles = new Set(file.roles.map((r) => r.id))
  const steps = new Set(file.nodes.map((n) => n.id))
  const lanes = new Set((file.lanes ?? []).map((l) => l.id))
  for (const e of file.edges) {
    if (!steps.has(e.source)) out.push(`Link "${e.id}" starts at missing step "${e.source}"`)
    if (!steps.has(e.target)) out.push(`Link "${e.id}" ends at missing step "${e.target}"`)
  }
  for (const n of file.nodes) {
    if (n.lane && !lanes.has(n.lane)) out.push(`Step "${n.id}" is in missing lane "${n.lane}"`)
    for (const l of LETTERS) for (const r of n.raci?.[l] ?? []) if (!roles.has(r)) out.push(`Step "${n.id}" ${l} uses missing role "${r}"`)
    for (const k of ['editors', 'readers'] as const) for (const r of n.access?.[k] ?? []) if (!roles.has(r)) out.push(`Step "${n.id}" ${k} uses missing role "${r}"`)
    for (const [list, what] of [[n.attachments, 'attachment'], [n.handoffs, 'hand-off']] as const) {
      const seen = new Set<string>()
      for (const i of list ?? []) {
        if (seen.has(i.id)) out.push(`Step "${n.id}" has two ${what}s with the id "${i.id}"`)
        seen.add(i.id)
      }
    }
  }
  for (const l of file.lanes ?? []) for (const r of l.roles ?? []) if (!roles.has(r)) out.push(`Lane "${l.id}" lists missing role "${r}"`)
  return out
}

const summarize = (list: string[]) => list.slice(0, 5).join('. ') + (list.length > 5 ? ` (and ${list.length - 5} more)` : '')

/** Checks parsed JSON and returns it as a process file. Throws an Error with a readable message. */
export function checkProcess(data: unknown): ProcessFile {
  const shape = shapeProblems(data)
  if (shape.length) throw new Error(summarize(shape))
  const file = upgradeLegacy(data as ProcessFile)
  const refs = integrity(file)
  if (refs.length) throw new Error(summarize(refs))
  return file
}

// ---- files written by the Props Studio line ----

/** What that line wrote on a step: who looks after a document and where it is in `record`, and the process a step opens in `opens`. */
interface LegacyStep extends Step { opens?: string; record?: { responsible?: string[]; readers?: string[]; editors?: string[]; link?: string } }

function upgradeStep(n: Step): Step {
  const { opens, record, ...rest } = n as LegacyStep
  if (opens === undefined && record === undefined) return n
  let step: Step = rest
  if (opens && !step.subprocess) step = { ...step, subprocess: { process: opens } }
  if (record) {
    // who looks after a document is its R in the RACI, like for any other step
    const R = [...new Set([...(step.raci?.R ?? []), ...(record.responsible ?? [])])]
    if (R.length) step = { ...step, raci: { ...step.raci, R } }
    const access = cleanAccess({
      editors: [...new Set([...(step.access?.editors ?? []), ...(record.editors ?? [])])],
      readers: [...new Set([...(step.access?.readers ?? []), ...(record.readers ?? [])])],
    })
    if (access) step = { ...step, access }
    const url = record.link?.trim()
    if (url && !(step.attachments ?? []).some((a) => a.url === url)) {
      const taken = (step.attachments ?? []).map((a) => a.id)
      step = { ...step, attachments: [...(step.attachments ?? []), { id: uniqueId(taken, 'link'), title: titleFromAddress(url), url }] }
    }
  }
  return step
}

/**
 * Files saved before the two lines of this app were merged may use `record` and `opens`. They mean what `raci.R`,
 * `access`, `attachments` and `subprocess` mean here, so they are read as those and not kept: nothing is lost, and the
 * next save writes the new fields. A file without them comes back unchanged.
 */
export function upgradeLegacy(file: ProcessFile): ProcessFile {
  return file.nodes.some((n) => 'opens' in n || 'record' in n) ? { ...file, nodes: file.nodes.map(upgradeStep) } : file
}

/** Parses a .raci.json text. Throws an Error with a readable message. */
export function parseProcess(text: string): ProcessFile {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('Not valid JSON')
  }
  return checkProcess(data)
}

export function blankProcess(name = 'New process'): ProcessFile {
  return { schemaVersion: 1, id: slug(name, 'process'), name, roles: [], nodes: [], edges: [] }
}
