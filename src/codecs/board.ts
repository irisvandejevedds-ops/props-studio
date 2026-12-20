// A task-board export: one row per step, ready to import into monday, Asana, Trello, Jira, Notion or a spreadsheet.
import { flowOrder } from '../model'
import { LETTERS, needsRaci, type ProcessFile, type Step } from '../types'
import { csvText, type ExportResult } from './csv'

export interface BoardOptions {
  /** what the Group column holds */
  group?: 'lane' | 'process' | 'none'
  /** also list start, decision and end steps (as milestones) */
  milestones?: boolean
  people?: boolean
  dependsOn?: boolean
  status?: boolean
  details?: boolean
  stepId?: boolean
  delimiter?: string
}

/** One board for several processes: every step of every process, grouped by process. */
export function toBoardCsvAll(files: ProcessFile[], opts: BoardOptions = {}): ExportResult {
  const parts = files.map((f) => toBoardCsv(f, { ...opts, group: 'process' }))
  const [first, ...rest] = parts
  if (!first) return { text: '', warnings: ['There are no processes to export.'] }
  const body = rest.map((p) => p.text.replace(/^\uFEFF/, '').split(/\r?\n/).slice(1).join('\r\n')).filter((t) => t.trim())
  const text = [first.text.replace(/\s+$/, ''), ...body].join('\r\n') + '\r\n'
  return { text, warnings: [...new Set(parts.flatMap((p) => p.warnings))] }
}

export function toBoardCsv(file: ProcessFile, opts: BoardOptions = {}): ExportResult {
  const { group = 'lane', people = true, dependsOn = true, status = true, details = true } = opts
  const steps = flowOrder(file).filter((s) => needsRaci(s) || !!s.raci || opts.milestones)
  const role = new Map(file.roles.map((r) => [r.id, r.name]))
  const label = new Map(file.nodes.map((n) => [n.id, n.label || n.id]))
  const names = (s: Step, l: (typeof LETTERS)[number]) => (s.raci?.[l] ?? []).map((id) => role.get(id) ?? id).join(', ')
  const groupOf = (s: Step) => (group === 'lane' ? (file.lanes?.find((l) => l.id === s.lane)?.name ?? '') : group === 'process' ? (file.name ?? file.id) : '')
  const head = [
    'Name',
    ...(group !== 'none' ? ['Group'] : []),
    ...(people ? ['Owner (Responsible)', 'Accountable', 'Consulted', 'Informed'] : []),
    ...(status ? ['Status'] : []),
    ...(dependsOn ? ['Depends on'] : []),
    ...(details ? ['SLA', 'Description', 'Notes'] : []),
    ...(opts.milestones ? ['Type'] : []),
    ...(opts.stepId ? ['Step ID'] : []),
  ]
  const rows = steps.map((s) => [
    s.label || s.id,
    ...(group !== 'none' ? [groupOf(s)] : []),
    ...(people ? [names(s, 'R'), names(s, 'A'), names(s, 'C'), names(s, 'I')] : []),
    ...(status ? ['Not started'] : []),
    ...(dependsOn ? [file.edges.filter((e) => e.target === s.id && steps.some((x) => x.id === e.source)).map((e) => label.get(e.source)).join(', ')] : []),
    ...(details ? [s.sla ?? '', s.description ?? '', s.notes ?? ''] : []),
    ...(opts.milestones ? [s.type] : []),
    ...(opts.stepId ? [s.id] : []),
  ])
  const warnings = ['Task tools map columns on import, so check the mapping the first time. People columns arrive as text.']
  if (!steps.length) warnings.push('There are no task steps to export.')
  return { text: csvText([head, ...rows], opts.delimiter ?? ','), warnings }
}
