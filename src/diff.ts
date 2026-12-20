// What changed between two versions of a process. Pure: it reads two files and returns a description.
// Steps, links, lanes and roles are matched by id. A step that only moved is "moved", not "changed".
import { withoutKey } from './refs'
import { LETTERS, type Letter, type Lane, type Link, type ProcessFile, type Role, type Step } from './types'

export type ChangeKind = 'added' | 'removed' | 'changed'

export interface FieldChange { field: string; from?: string; to?: string }
export interface RaciChange { role: string; letter: Letter; kind: 'added' | 'removed' }
/** A change to a list on a step: its files and links, its hand-offs, who may edit or read a document, the process it stands for. */
export interface ItemChange {
  list: 'attachments' | 'handoffs' | 'access' | 'subprocess'
  kind: ChangeKind
  /** Stable within the step: the attachment id, the hand-off id, "editors:role", or "subprocess" */
  id: string
  /** Readable: “Policy file”, “AP Clerk can edit” */
  text: string
  from?: string
  to?: string
}

export interface StepChange {
  id: string
  kind: ChangeKind
  /** The step as it is now, or as it was when it has been removed */
  step: Step
  fields: FieldChange[]
  raci: RaciChange[]
  items: ItemChange[]
  /** Only its position changed (or its position changed as well) */
  moved: boolean
}
export interface LinkChange { id: string; kind: ChangeKind; link: Link; fields: FieldChange[] }
export interface LaneChange { id: string; kind: ChangeKind; lane: Lane; fields: FieldChange[] }
export interface RoleChange { id: string; kind: ChangeKind; role: Role; fields: FieldChange[] }

export interface ProcessDiff {
  info: FieldChange[]
  steps: StepChange[]
  links: LinkChange[]
  lanes: LaneChange[]
  roles: RoleChange[]
  counts: { added: number; removed: number; changed: number; moved: number }
  /** Nothing differs, apart from where steps sit */
  same: boolean
}

const text = (v: unknown): string | undefined => (v === undefined || v === null || v === '' ? undefined : String(v))
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

function fieldsOf<T extends object>(a: T, b: T, names: string[]): FieldChange[] {
  const out: FieldChange[] = []
  for (const f of names) {
    const x = (a as Record<string, unknown>)[f]
    const y = (b as Record<string, unknown>)[f]
    if (!same(x, y)) out.push({ field: f, from: text(Array.isArray(x) ? x.join(', ') : x), to: text(Array.isArray(y) ? y.join(', ') : y) })
  }
  return out
}

function raciChanges(a: Step, b: Step): RaciChange[] {
  const out: RaciChange[] = []
  for (const letter of LETTERS) {
    const was = new Set(a.raci?.[letter] ?? [])
    const now = new Set(b.raci?.[letter] ?? [])
    for (const role of now) if (!was.has(role)) out.push({ role, letter, kind: 'added' })
    for (const role of was) if (!now.has(role)) out.push({ role, letter, kind: 'removed' })
  }
  return out
}

const STEP_FIELDS = ['label', 'type', 'lane', 'description', 'sla', 'notes']
const LINK_FIELDS = ['source', 'target', 'label', 'condition']
const NOT_REST = new Set(['id', 'position', 'raci', 'attachments', 'access', 'subprocess', 'handoffs', ...STEP_FIELDS])
const refText = (r: { process: string; step?: string } | undefined) => (r ? `${r.process}${r.step ? ` · ${r.step}` : ''}` : undefined)

function itemChanges(a: Step, b: Step, roleName: (id: string) => string): ItemChange[] {
  const out: ItemChange[] = []
  const was = new Map((a.attachments ?? []).map((x) => [x.id, x]))
  const now = new Map((b.attachments ?? []).map((x) => [x.id, x]))
  const place = (x: { title: string; url: string; platform?: string }) => `${x.title} (${x.url}${x.platform ? `, ${x.platform}` : ''})`
  for (const [id, x] of now) {
    const w = was.get(id)
    if (!w) out.push({ list: 'attachments', kind: 'added', id, text: x.title || x.url, to: place(x) })
    else if (w.title !== x.title || w.url !== x.url || (w.platform ?? '') !== (x.platform ?? '')) out.push({ list: 'attachments', kind: 'changed', id, text: x.title || x.url, from: place(w), to: place(x) })
  }
  for (const [id, w] of was) if (!now.has(id)) out.push({ list: 'attachments', kind: 'removed', id, text: w.title || w.url, from: place(w) })

  const hWas = new Map((a.handoffs ?? []).map((x) => [x.id, x]))
  const hNow = new Map((b.handoffs ?? []).map((x) => [x.id, x]))
  const hand = (x: { process: string; step: string; label?: string }) => `${refText(x)}${x.label ? ` (${x.label})` : ''}`
  for (const [id, x] of hNow) {
    const w = hWas.get(id)
    if (!w) out.push({ list: 'handoffs', kind: 'added', id, text: refText(x)!, to: hand(x) })
    else if (w.process !== x.process || w.step !== x.step || (w.label ?? '') !== (x.label ?? '')) out.push({ list: 'handoffs', kind: 'changed', id, text: refText(x)!, from: hand(w), to: hand(x) })
  }
  for (const [id, w] of hWas) if (!hNow.has(id)) out.push({ list: 'handoffs', kind: 'removed', id, text: refText(w)!, from: hand(w) })

  for (const [list, verb] of [['editors', 'can edit'], ['readers', 'can only read']] as const) {
    const before = new Set(a.access?.[list] ?? [])
    const after = new Set(b.access?.[list] ?? [])
    for (const r of after) if (!before.has(r)) out.push({ list: 'access', kind: 'added', id: `${list}:${r}`, text: `${roleName(r)} ${verb}` })
    for (const r of before) if (!after.has(r)) out.push({ list: 'access', kind: 'removed', id: `${list}:${r}`, text: `${roleName(r)} ${verb}` })
  }

  if (!same(a.subprocess, b.subprocess)) {
    out.push({ list: 'subprocess', kind: !a.subprocess ? 'added' : !b.subprocess ? 'removed' : 'changed', id: 'subprocess', text: refText(b.subprocess ?? a.subprocess)!, from: refText(a.subprocess), to: refText(b.subprocess) })
  }
  return out
}

/** What is left of a step once the fields above are set aside: extra fields and metadata. */
const rest = (s: Step) => Object.fromEntries(Object.entries(withoutKey(s)).filter(([k]) => !NOT_REST.has(k)))

/** Compares `base` (the earlier version) with `current`. With no base, everything counts as added. */
export function diffProcess(base: ProcessFile | undefined, current: ProcessFile): ProcessDiff {
  const old: ProcessFile = base ?? { schemaVersion: 1, id: current.id, roles: [], nodes: [], edges: [] }
  const info = base ? fieldsOf({ name: old.name, description: old.description }, { name: current.name, description: current.description }, ['name', 'description']) : []

  const steps: StepChange[] = []
  const names = new Map([...old.roles, ...current.roles].map((r) => [r.id, r.name]))
  const roleName = (id: string) => names.get(id) ?? id
  const oldSteps = new Map(old.nodes.map((n) => [n.id, n]))
  const nowSteps = new Map(current.nodes.map((n) => [n.id, n]))
  for (const n of current.nodes) {
    const was = oldSteps.get(n.id)
    if (!was) {
      steps.push({ id: n.id, kind: 'added', step: n, fields: [], raci: [], items: [], moved: false })
      continue
    }
    const fields = fieldsOf(was, n, STEP_FIELDS)
    const raci = raciChanges(was, n)
    const items = itemChanges(was, n, roleName)
    const moved = !same(was.position, n.position)
    const other = !same(rest(was), rest(n))
    if (fields.length || raci.length || items.length || moved || other) steps.push({ id: n.id, kind: 'changed', step: n, fields, raci, items, moved })
  }
  for (const n of old.nodes) if (!nowSteps.has(n.id)) steps.push({ id: n.id, kind: 'removed', step: n, fields: [], raci: [], items: [], moved: false })

  const links: LinkChange[] = []
  const oldLinks = new Map(old.edges.map((e) => [e.id, e]))
  const nowLinks = new Map(current.edges.map((e) => [e.id, e]))
  for (const e of current.edges) {
    const was = oldLinks.get(e.id)
    if (!was) links.push({ id: e.id, kind: 'added', link: e, fields: [] })
    else {
      const fields = fieldsOf(was, e, LINK_FIELDS)
      if (fields.length) links.push({ id: e.id, kind: 'changed', link: e, fields })
    }
  }
  for (const e of old.edges) if (!nowLinks.has(e.id)) links.push({ id: e.id, kind: 'removed', link: e, fields: [] })

  const lanes: LaneChange[] = []
  const oldLanes = new Map((old.lanes ?? []).map((l) => [l.id, l]))
  const nowLanes = new Map((current.lanes ?? []).map((l) => [l.id, l]))
  for (const l of current.lanes ?? []) {
    const was = oldLanes.get(l.id)
    if (!was) lanes.push({ id: l.id, kind: 'added', lane: l, fields: [] })
    else {
      const fields = [...fieldsOf(was, l, ['name', 'roles']), ...fieldsOf({ color: was.metadata?.color }, { color: l.metadata?.color }, ['color'])]
      if (fields.length) lanes.push({ id: l.id, kind: 'changed', lane: l, fields })
    }
  }
  for (const l of old.lanes ?? []) if (!nowLanes.has(l.id)) lanes.push({ id: l.id, kind: 'removed', lane: l, fields: [] })

  const roles: RoleChange[] = []
  const oldRoles = new Map(old.roles.map((r) => [r.id, r]))
  const nowRoles = new Map(current.roles.map((r) => [r.id, r]))
  for (const r of current.roles) {
    const was = oldRoles.get(r.id)
    if (!was) roles.push({ id: r.id, kind: 'added', role: r, fields: [] })
    else {
      const fields = fieldsOf(was, r, ['name', 'department'])
      if (fields.length) roles.push({ id: r.id, kind: 'changed', role: r, fields })
    }
  }
  for (const r of old.roles) if (!nowRoles.has(r.id)) roles.push({ id: r.id, kind: 'removed', role: r, fields: [] })

  const counts = { added: 0, removed: 0, changed: 0, moved: 0 }
  for (const s of steps) {
    if (s.kind === 'added') counts.added++
    else if (s.kind === 'removed') counts.removed++
    else if (s.fields.length || s.raci.length || s.items.length || !s.moved) counts.changed++
    if (s.kind === 'changed' && s.moved) counts.moved++
  }
  const real = steps.some((s) => s.kind !== 'changed' || s.fields.length || s.raci.length || s.items.length || !s.moved) || !!info.length || !!links.length || !!lanes.length || !!roles.length
  return { info, steps, links, lanes, roles, counts, same: !real }
}

/** True when a step really changed, not only moved on the canvas. */
export const isRealChange = (s: StepChange): boolean => s.kind !== 'changed' || s.fields.length > 0 || s.raci.length > 0 || s.items.length > 0 || !s.moved

/** A few words: "2 steps added, 1 changed, 3 links". */
export function summarizeDiff(d: ProcessDiff): string {
  if (d.same) return d.counts.moved ? `Only layout changed (${d.counts.moved} ${d.counts.moved === 1 ? 'step' : 'steps'} moved)` : 'No changes'
  const bits: string[] = []
  const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`
  if (d.counts.added) bits.push(`${n(d.counts.added, 'step')} added`)
  if (d.counts.removed) bits.push(`${n(d.counts.removed, 'step')} removed`)
  if (d.counts.changed) bits.push(`${d.counts.changed} changed`)
  const l = d.links.length
  if (l) bits.push(n(l, 'link'))
  const r = d.roles.length + d.lanes.length
  if (r) bits.push(n(r, 'role or lane change', 'role and lane changes'))
  if (d.info.length) bits.push('name or description')
  return bits.join(', ')
}

export interface DiffIndex {
  steps: Map<string, StepChange>
  links: Map<string, LinkChange>
  /** Steps that were in the earlier version and are gone now */
  removedSteps: StepChange[]
  removedLinks: LinkChange[]
  /** step id → role id → letters added or removed, for tinting RACI cells */
  cells: Map<string, Map<string, RaciChange[]>>
}

/** The diff laid out for quick lookups while drawing. */
export function indexDiff(d: ProcessDiff): DiffIndex {
  const steps = new Map(d.steps.map((s) => [s.id, s]))
  const cells = new Map<string, Map<string, RaciChange[]>>()
  for (const s of d.steps) {
    if (s.kind === 'removed') continue
    const per = new Map<string, RaciChange[]>()
    if (s.kind === 'added') {
      for (const letter of LETTERS) for (const role of s.step.raci?.[letter] ?? []) per.set(role, [...(per.get(role) ?? []), { role, letter, kind: 'added' }])
    } else for (const c of s.raci) per.set(c.role, [...(per.get(c.role) ?? []), c])
    if (per.size) cells.set(s.id, per)
  }
  return { steps, links: new Map(d.links.map((l) => [l.id, l])), removedSteps: d.steps.filter((s) => s.kind === 'removed'), removedLinks: d.links.filter((l) => l.kind === 'removed'), cells }
}
