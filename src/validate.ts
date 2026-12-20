// Checks on a process that do not stop it loading: RACI rules and map quality. Each rule can be switched off.
import { isNeighbour, needsRaci, type ProcessFile, type Step } from './types'

export type RuleId =
  | 'raci.noAccountable' | 'raci.manyAccountable' | 'raci.noResponsible' | 'raci.laneMismatch' | 'raci.unusedRole'
  | 'map.noStart' | 'map.manyStarts' | 'map.noEnd' | 'map.unconnected' | 'map.unreachable' | 'map.deadEnd'
  | 'map.decisionBranches' | 'map.unlabeledBranch' | 'map.emptyLabel' | 'map.noLane'
  | 'rec.noLocation' | 'rec.noEditor' | 'ref.noProcess' | 'ref.missingProcess' | 'ref.missingStep' | 'ref.wrongTarget'

export interface Rule { id: RuleId; group: 'RACI' | 'Map' | 'Records'; label: string; help: string; on: boolean }

export const RULES: Rule[] = [
  { id: 'raci.noAccountable', group: 'RACI', label: 'Step has no Accountable', help: 'Every task needs exactly one owner of the outcome.', on: true },
  { id: 'raci.manyAccountable', group: 'RACI', label: 'Step has more than one Accountable', help: 'Two owners usually means nobody owns it.', on: true },
  { id: 'raci.noResponsible', group: 'RACI', label: 'Step has no Responsible', help: 'Someone has to do the work.', on: true },
  { id: 'raci.laneMismatch', group: 'RACI', label: 'Responsible role is outside the step’s lane', help: 'Only for lanes that list their roles.', on: true },
  { id: 'raci.unusedRole', group: 'RACI', label: 'Role is not used on any step', help: 'A column in the matrix that nobody appears in.', on: false },
  { id: 'map.noStart', group: 'Map', label: 'Process has no start step', help: 'Needed to check that every step can be reached.', on: true },
  { id: 'map.manyStarts', group: 'Map', label: 'Process has more than one start step', help: 'Allowed, but often a mistake.', on: false },
  { id: 'map.noEnd', group: 'Map', label: 'Process has no end step', help: '', on: true },
  { id: 'map.unconnected', group: 'Map', label: 'Step has no links at all', help: 'Floating steps that belong to nothing.', on: true },
  { id: 'map.unreachable', group: 'Map', label: 'Step cannot be reached from a start', help: 'Follows the links forward from every start step.', on: true },
  { id: 'map.deadEnd', group: 'Map', label: 'Step leads nowhere', help: 'A step other than an end that has no outgoing link.', on: true },
  { id: 'map.decisionBranches', group: 'Map', label: 'Decision has fewer than two branches', help: '', on: true },
  { id: 'map.unlabeledBranch', group: 'Map', label: 'Decision branch has no label', help: 'Label the links out of a decision, such as Yes and No.', on: true },
  { id: 'map.emptyLabel', group: 'Map', label: 'Step has no name', help: '', on: true },
  { id: 'map.noLane', group: 'Map', label: 'Step is not in a lane', help: 'Only when the process has lanes.', on: true },
  { id: 'rec.noLocation', group: 'Records', label: 'Document has no location', help: 'A link or a path that says where the document is kept.', on: true },
  { id: 'rec.noEditor', group: 'Records', label: 'Document has nobody who can edit it', help: 'Name at least one role that may change it.', on: false },
  { id: 'ref.noProcess', group: 'Records', label: 'Process step names no process', help: 'Choose which process the step stands for.', on: true },
  { id: 'ref.missingProcess', group: 'Records', label: 'Link to a process that is not in the workspace', help: 'The other process was deleted, renamed or is in another folder.', on: true },
  { id: 'ref.missingStep', group: 'Records', label: 'Link to a step that is not in the other process', help: 'The step was deleted or its id changed.', on: true },
  { id: 'ref.wrongTarget', group: 'Records', label: 'Hand-off does not go from an end to a start, or to a document', help: 'A hand-off connects the end of one process to the start of another, or points at a document.', on: true },
]

export type RuleConfig = Partial<Record<RuleId, boolean>>

export interface Issue {
  rule: RuleId
  message: string
  step?: string
  link?: string
  role?: string
}

export const ruleOn = (cfg: RuleConfig | undefined, id: RuleId) => cfg?.[id] ?? RULES.find((r) => r.id === id)!.on

/** Finds another process of the workspace by id. Given to validate() so links between processes can be checked. */
export type ProcessLookup = (id: string) => Pick<ProcessFile, 'id' | 'name' | 'nodes'> | undefined

export function validate(file: ProcessFile, cfg?: RuleConfig, lookup?: ProcessLookup): Issue[] {
  const on = (id: RuleId) => ruleOn(cfg, id)
  const out: Issue[] = []
  const add = (rule: RuleId, message: string, extra: Partial<Issue> = {}) => on(rule) && out.push({ rule, message, ...extra })
  const name = (s: Step) => s.label || s.id

  for (const s of file.nodes) {
    if (needsRaci(s)) {
      const a = s.raci?.A?.length ?? 0
      const r = s.raci?.R ?? []
      // a document is looked after by whoever is Responsible for it, so it is not asked for an Accountable as well
      if (a === 0 && s.type !== 'document') add('raci.noAccountable', 'No Accountable', { step: s.id })
      if (a > 1) add('raci.manyAccountable', 'More than one Accountable', { step: s.id })
      if (r.length === 0) add('raci.noResponsible', 'No Responsible', { step: s.id })
      const lane = file.lanes?.find((l) => l.id === s.lane)
      if (lane?.roles?.length && r.some((id) => !lane.roles!.includes(id))) add('raci.laneMismatch', 'Responsible role is outside this lane', { step: s.id })
    }
    if (s.type === 'document' && !s.attachments?.length) add('rec.noLocation', 'Document has no location', { step: s.id })
    if (s.type === 'document' && !s.access?.editors?.length) add('rec.noEditor', 'Nobody is named who can edit this document', { step: s.id })
    if (s.type === 'process' && !s.subprocess?.process) add('ref.noProcess', 'This step names no process', { step: s.id })
    if (lookup) {
      const check = (ref: { process: string; step?: string }, kind: 'subprocess' | 'handoff') => {
        const other = ref.process === file.id ? file : lookup(ref.process)
        if (!other) return void add('ref.missingProcess', `The process “${ref.process}” is not in the workspace`, { step: s.id })
        if (!ref.step) return
        const target = other.nodes.find((n) => n.id === ref.step)
        if (!target) return void add('ref.missingStep', `${other.name ?? other.id} has no step “${ref.step}”`, { step: s.id })
        if (kind === 'handoff' && !((s.type === 'end' && target.type === 'start') || target.type === 'document')) add('ref.wrongTarget', `${name(s)} hands off to ${target.label || target.id}, which is neither a start nor a document`, { step: s.id })
      }
      if (s.subprocess?.process) check(s.subprocess, 'subprocess')
      for (const h of s.handoffs ?? []) check(h, 'handoff')
    }
    if (!s.label.trim()) add('map.emptyLabel', 'Step has no name', { step: s.id })
    if (file.lanes?.length && !file.lanes.some((l) => l.id === s.lane)) add('map.noLane', 'Step is not in a lane', { step: s.id })
  }

  const used = new Set(file.nodes.flatMap((s) => Object.values(s.raci ?? {}).flat()))
  for (const r of file.roles) if (!used.has(r.id)) add('raci.unusedRole', `${r.name} is not on any step`, { role: r.id })

  const out_ = new Map<string, string[]>(file.nodes.map((n) => [n.id, []]))
  const in_ = new Map<string, string[]>(file.nodes.map((n) => [n.id, []]))
  for (const e of file.edges) {
    out_.get(e.source)?.push(e.target)
    in_.get(e.target)?.push(e.source)
  }
  const starts = file.nodes.filter((n) => n.type === 'start')
  if (file.nodes.length) {
    if (!starts.length) add('map.noStart', 'The process has no start step')
    if (starts.length > 1) add('map.manyStarts', 'The process has more than one start step')
    if (!file.nodes.some((n) => n.type === 'end')) add('map.noEnd', 'The process has no end step')
  }
  const reached = new Set<string>(starts.map((s) => s.id))
  const queue = [...reached]
  while (queue.length) for (const t of out_.get(queue.pop()!) ?? []) if (!reached.has(t)) (reached.add(t), queue.push(t))
  for (const s of file.nodes) {
    // a document block is a record kept beside the flow, so it need not be linked in or lead anywhere
    if (s.type === 'document') continue
    // a frame drawn round steps is not a step of the flow unless lines go to it
    if (s.metadata?.kind === 'group' && !out_.get(s.id)?.length && !in_.get(s.id)?.length) continue
    // a step inside a group box is linked through the box
    if (file.nodes.some((g) => g.id === s.metadata?.group && (out_.get(g.id)?.length || in_.get(g.id)?.length))) continue
    const none = !out_.get(s.id)?.length && !in_.get(s.id)?.length
    if (none && file.nodes.length > 1) add('map.unconnected', `${name(s)} has no links`, { step: s.id })
    else if (starts.length && !reached.has(s.id)) add('map.unreachable', `${name(s)} cannot be reached from a start step`, { step: s.id })
    // a step that opens another process may be where this one stops
    if (!none && s.type !== 'end' && !isNeighbour(s) && !s.subprocess && !out_.get(s.id)?.length) add('map.deadEnd', `${name(s)} leads nowhere`, { step: s.id })
    if (s.type === 'decision') {
      const outs = file.edges.filter((e) => e.source === s.id)
      if (outs.length < 2) add('map.decisionBranches', `${name(s)} needs at least two branches`, { step: s.id })
      for (const e of outs) if (!e.label?.trim() && !e.condition?.trim()) add('map.unlabeledBranch', `A branch out of ${name(s)} has no label`, { step: s.id, link: e.id })
    }
  }
  return out
}

/** Messages grouped by step, for badges on the diagram and rows in the matrix. */
export function byStep(issues: Issue[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const i of issues) if (i.step) out.set(i.step, [...(out.get(i.step) ?? []), i.message])
  return out
}

export const stepsWithIssues = (issues: Issue[]) => new Set(issues.filter((i) => i.step).map((i) => i.step!))
