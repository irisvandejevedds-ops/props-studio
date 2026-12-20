// The documents of some processes as one register, and the outline of the processes that open one another.
// The review page reads them through this (it has no workspace or catalog); the app's own Records tab and overview use views.ts.
import { platformLabel, platformOf } from './attachments'
import type { ProcessFile, Step } from './types'

export interface RegisterRow {
  process: string
  processName: string
  /** where the process file is kept, when known */
  path?: string
  step: string
  name: string
  lane?: string
  /** the platforms its files are kept on, or else the lane it sits in */
  location: string
  kind: string
  description: string
  responsible: string[]
  readers: string[]
  editors: string[]
  /** the files and web pages it is kept in */
  links: { title: string; url: string }[]
}

export const isDocument = (s: Step) => s.type === 'document'

/** Every document step in these processes, in process order then reading order. */
export function registerOf(files: { path?: string; file: ProcessFile }[]): RegisterRow[] {
  return files.flatMap(({ path, file }) => {
    const roles = new Map(file.roles.map((r) => [r.id, r.name]))
    const names = (ids?: string[]) => (ids ?? []).map((id) => roles.get(id) ?? id)
    return file.nodes.filter(isDocument).map((s): RegisterRow => {
      const lane = file.lanes?.find((l) => l.id === s.lane)?.name
      const kept = [...new Set((s.attachments ?? []).map((a) => platformLabel(platformOf(a))))].join(', ')
      return {
        process: file.id,
        processName: file.name ?? file.id,
        path,
        step: s.id,
        name: s.label || s.id,
        lane,
        location: kept || lane || '',
        kind: String(s.metadata?.kind ?? 'document').replace(/-/g, ' '),
        description: s.description ?? '',
        responsible: names(s.raci?.R),
        readers: names(s.access?.readers),
        editors: names(s.access?.editors),
        links: (s.attachments ?? []).map((a) => ({ title: a.title, url: a.url })),
      }
    })
  })
}

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)

/** The register as CSV for Excel: one row per document. */
export function registerCsv(rows: RegisterRow[]): string {
  const head = ['Document', 'Process', 'Lane', 'Responsible', 'Readers', 'Editors', 'Description', 'Links']
  const lines = rows.map((r) => [r.name, r.processName, r.lane ?? '', r.responsible.join('; '), r.readers.join('; '), r.editors.join('; '), r.description, r.links.map((l) => l.url).join('; ')].map(cell).join(','))
  return '\ufeff' + [head.join(','), ...lines].join('\r\n') + '\r\n'
}

/** A link a person can click: web addresses only, so a record cannot hide a script. */
export function safeLink(url: string): string | undefined {
  try {
    const u = new URL(url.trim())
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined
  } catch {
    return undefined
  }
}

/** The processes a step stands for, by id (a step that is another process, wherever it is kept). */
const opensOf = (n: Step) => n.subprocess?.process

/** The processes as an outline: the ones nothing opens at the top, and under each the processes its steps open. */
export function outline(files: ProcessFile[]): { index: number; depth: number }[] {
  const at = new Map(files.map((f, i) => [f.id, i]))
  const opened = new Set(files.flatMap((f) => f.nodes.map(opensOf).filter((x): x is string => !!x && at.has(x) && x !== f.id)))
  const out: { index: number; depth: number }[] = []
  const seen = new Set<number>()
  const walk = (i: number, depth: number) => {
    if (seen.has(i)) return
    seen.add(i)
    out.push({ index: i, depth })
    for (const n of files[i].nodes) {
      const to = opensOf(n)
      if (to && at.has(to)) walk(at.get(to)!, depth + 1)
    }
  }
  files.forEach((f, i) => { if (!opened.has(f.id)) walk(i, 0) })
  files.forEach((_, i) => walk(i, 0))
  return out
}
