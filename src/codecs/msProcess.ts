// Brings a process drawn in Visio and assigned in a RACI workbook into process files. The drawing gives the steps, the
// flow, the notes and the legend; the workbook gives who is Responsible, Accountable, Consulted and Informed for each
// row, matched to the drawing by step number (or, for decisions and other processes, by name). Whatever cannot be
// placed (legend shapes, signature blocks, rows with no shape) is kept in `metadata` or listed in the report, never dropped.
import { type Letter, type ProcessFile, type Raci, type Role, type Step } from '../types'
import { slug, tidy, uniqueId } from '../model'
import { COL_W, NODE_H, NODE_W, PAD, neaten } from '../layout'
import type { RaciSheet, RaciSheetRow } from './raciSheet'
import { drawingParts, fromVsdx, vsdxPages, type DrawingMeta } from './vsdx'

const norm = (s: string) => s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim()
const clip = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
/** Names compared loosely: no spaces, and a plural "s" does not matter ("AfterSales" = "After Sales", "system" = "systems"). */
const squash = (s: string) => norm(s).split(' ').map((w) => (w.length > 3 ? w.replace(/s$/, '') : w)).join('')
const same = (a: string, b: string) => {
  const x = squash(a)
  const y = squash(b)
  if (!x || !y) return false
  return x.startsWith(y) || y.startsWith(x) || (Math.min(x.length, y.length) >= 12 && (x.includes(y) || y.includes(x)))
}

/** Shapes that explain the drawing itself (its legend and icons), not the process. */
const LEGEND = new Set(['legend', 'task activity', '+', 'subprocess', 'internal step of the same process', 'core process', 'notes', 'input output', 'database', 'document', 'gateway', 'group', 'smes', 'external process processes external to the core processes'])

export interface Signatory { title: string; name: string; signs?: boolean }
export interface DocumentControl { number?: string; revision?: string; date?: string; text?: string; signatories?: Signatory[] }

export interface MsPage {
  /** the page's own name in the drawing, e.g. "01 Product Onboarding Process" */
  page: string
  /** the leading number of the page name: "00" for the overview, "01", "02"... */
  code: string
  file: ProcessFile
  notes: string[]
  control?: DocumentControl
  junctions: number
  report: string[]
}

/** Parses "Full Title: X First Last Name: Y" runs from a signature block. */
function signatories(text: string): Signatory[] {
  const out: Signatory[] = []
  for (const m of text.matchAll(/Full\s*T[Ii]tle:\s*(.+?)\s+(?:(Signature):\s*)?First\s*Last\s*Name:\s*(.+?)(?=\s+Full\s*T[Ii]tle:|$)/g)) {
    out.push({ title: m[1]!.trim(), name: m[3]!.trim(), ...(m[2] ? { signs: true } : {}) })
  }
  return out
}

/** One page of the drawing as a clean process: legend, title block, notes and junction shapes taken out of the flow. */
export function readPage(data: Uint8Array, index: number): MsPage {
  const res = fromVsdx(data, 'page', { page: index })
  const raw = vsdxPages(data)[index]!
  const byShape = new Map(raw.shapes.map((s) => [s.id, s]))
  const round = (n: number) => Math.round(n * 1000) / 1000
  const boxOf = (s: { x: number; y: number; w: number; h: number }) => ({ x: round(s.x), y: round(s.y), w: round(s.w), h: round(s.h) })
  const page = res.pages[index]!.trim()
  const code = /^(\d+)/.exec(page)?.[1] ?? String(index)
  const f = res.file
  const report: string[] = []
  const degree = new Map<string, number>()
  for (const e of f.edges) for (const id of [e.source, e.target]) degree.set(id, (degree.get(id) ?? 0) + 1)
  const pageTitle = norm(page.replace(/^\d+\s*/, ''))

  const drop = new Set<string>()
  const notes: string[] = []
  const noteBoxes: DrawingMeta['notes'] & {} = []
  const attached = new Map<string, string[]>() // step id -> notes glued to it
  const sigs: Signatory[] = []
  let control: DocumentControl | undefined
  let junctions = 0
  let edges = f.edges.map((e) => ({ ...e }))
  const neighbours = (id: string) => edges.filter((e) => e.source === id || e.target === id).map((e) => (e.source === id ? e.target : e.source))

  for (const n of f.nodes) {
    const label = n.label.replace(/\s+/g, ' ').trim()
    const k = norm(label)
    const deg = degree.get(n.id) ?? 0
    if (LEGEND.has(k) || LEGEND.has(label) || /^(task|step|process)\s*\/\s*activity$/i.test(label)) {
      // a stray icon or key word outside the key itself
      drop.add(n.id)
    } else if (/^full\s*t[i]tle:/i.test(label)) {
      drop.add(n.id)
      sigs.push(...signatories(label))
    } else if (/^document number:/i.test(label)) {
      drop.add(n.id)
      control = {
        number: /Document Number:\s*([^\s]+)/i.exec(label)?.[1],
        revision: /Revision:\s*([^\s]+)/i.exec(label)?.[1],
        date: /Date Approved:\s*([0-9/.-]+)/i.exec(label)?.[1],
        text: label,
      }
    } else if (k === pageTitle || (/^\d+\s/.test(label) && deg === 0 && (norm(label.replace(/^\d+\s*/, '')) === pageTitle || (/process$/i.test(label) && label.slice(0, 2) === page.slice(0, 2))))) {
      drop.add(n.id)
    } else if (/^step \d+$/i.test(label)) {
      // a bare junction: a line that runs through it is joined up, a point where three or more lines meet stays as a
      // step (it is a real hub in the flow, such as "any of 2.2, 2.3, 2.4"), and a dangling one is dropped
      junctions++
      const into = edges.filter((e) => e.target === n.id)
      const out = edges.filter((e) => e.source === n.id)
      if (deg >= 3) {
        n.label = `Junction ${label.replace(/^step\s*/i, '')}`
        n.metadata = { ...(n.metadata ?? {}), kind: 'junction' }
        report.push(`Kept the blank shape "${label}" (${deg} lines meet there).`)
      } else {
        drop.add(n.id)
        if (into.length === 1 && out.length === 1) {
          const path = [...((into[0]!.metadata?.path as number[][]) ?? []), ...((out[0]!.metadata?.path as number[][]) ?? [])]
        const bridged = { ...out[0]!, source: into[0]!.source, ...(into[0]!.label && !out[0]!.label ? { label: into[0]!.label } : {}), metadata: { ...(out[0]!.metadata ?? {}), path } }
          edges = [...edges.filter((e) => e !== into[0] && e !== out[0]), bridged]
        } else report.push(`Dropped the blank shape "${label}" (${deg} line${deg === 1 ? '' : 's'}).`)
      }
    } else if (/^(general )?note:?/i.test(label)) {
      const text = label.replace(/^(general )?note:?\s*/i, (m) => (/general/i.test(m) ? 'General note: ' : ''))
      const host = neighbours(n.id).find((id) => !drop.has(id) && !/^(general )?note:?/i.test(f.nodes.find((x) => x.id === id)?.label ?? ''))
      drop.add(n.id)
      const shape = byShape.get(res.shapeOf[n.id]!)
      if (shape) {
        const color = shape.cells.FillForegnd
        const links = edges
          .filter((e) => (e.source === n.id || e.target === n.id) && e.source !== e.target)
          .map((e) => ({ step: e.source === n.id ? e.target : e.source, toNote: e.target === n.id, path: e.metadata?.path as [number, number][] | undefined }))
        noteBoxes.push({ text: label, ...boxOf(shape), ...(color ? { color } : {}), ...(links.length ? { links } : {}) })
      }
      if (host) (attached.get(host) ?? attached.set(host, []).get(host)!).push(text)
      else notes.push(text)
    }
  }
  edges = edges.filter((e) => !drop.has(e.source) && !drop.has(e.target))
  // renumber the lines and drop duplicates a bridge may have made
  const seen = new Set<string>()
  edges = edges.filter((e) => {
    const key = `${e.source}>${e.target}>${e.label ?? ''}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  const taken: string[] = []
  const idMap = new Map<string, string>()
  const nodes: Step[] = f.nodes
    .filter((n) => !drop.has(n.id))
    .map((n) => {
      const code = /^(\d+\.\d+)\s/.exec(n.label)?.[1]
      const id = uniqueId(taken, code ? `step-${code.replace('.', '-')}` : slug(n.label, 'step').slice(0, 48))
      taken.push(id)
      idMap.set(n.id, id)
      const extra = attached.get(n.id)
      const shape = byShape.get(res.shapeOf[n.id]!)
      const all = [...new Set([...(n.notes ?? '').split('\n'), ...(extra ?? [])].filter(Boolean))]
      return { ...n, id, label: n.label.replace(/\s+/g, ' ').trim(), ...(all.length ? { notes: all.join('\n') } : {}), metadata: { ...(n.metadata ?? {}), ...(shape ? { box: boxOf(shape), shape: shape.id } : {}) } }
    })
  const file: ProcessFile = {
    ...f,
    id: slug(page.replace(/^\d+\s*/, ''), 'process'),
    name: page.replace(/^\d+\s*/, '').replace(/\s*process$/i, ' process').trim(),
    nodes,
    edges: edges.map((e, i) => ({ ...e, id: `e${i + 1}`, source: idMap.get(e.source)!, target: idMap.get(e.target)! })).filter((e) => e.source && e.target),
  }
  if (sigs.length) control = { ...(control ?? {}), signatories: sigs.filter((s, i) => sigs.findIndex((x) => x.title === s.title && x.name === s.name && x.signs === s.signs) === i) }
  // where the title, the key and the header stamp sat, so the page can be drawn as it was
  const parts = drawingParts(raw.shapes, raw.connects, raw.height)
  const keyBoxes = parts.legendShapes.filter((s) => s.text && s.text !== '+' && s.w < raw.width * 0.5)
  const union = keyBoxes.length
    ? (() => {
        const x = Math.min(...keyBoxes.map((s) => s.x))
        const y = Math.min(...keyBoxes.map((s) => s.y))
        return boxOf({ x, y, w: Math.max(...keyBoxes.map((s) => s.x + s.w)) - x, h: Math.max(...keyBoxes.map((s) => s.y + s.h)) - y })
      })()
    : undefined
  const stamps = raw.shapes.filter((s) => /^document number:/i.test(s.text)).map((s) => ({ text: s.text, ...boxOf(s) }))
  for (const note of noteBoxes) {
    if (!note.links) continue
    note.links = note.links.filter((l) => idMap.has(l.step)).map((l) => ({ ...l, step: idMap.get(l.step)! }))
  }
  const marker = raw.shapes.find((s) => /^(legend|key)$/i.test(s.text))
  const drawing: DrawingMeta = {
    ...(marker?.cells.FillForegnd ? { legendColor: marker.cells.FillForegnd } : {}),
    page: raw.name.trim(),
    ...(parts.title ? { titleBox: boxOf(parts.title) } : {}),
    ...(union ? { legendBox: union, keys: keyBoxes.map((s) => ({ label: s.text, ...boxOf(s) })) } : {}),
    ...(noteBoxes.length ? { notes: noteBoxes } : {}),
    ...(stamps.length ? { stamps } : {}),
  }
  file.metadata = { ...(file.metadata ?? {}), drawing }
  for (const w of res.warnings) if (/not glued|not attached/.test(w)) report.push(w)
  const mended = edges.filter((e) => e.metadata?.mended)
  const name = (id: string) => clip(f.nodes.find((n) => n.id === id)?.label.replace(/\s+/g, ' ') ?? id, 40)
  for (const e of mended) report.push(`Joined by position: "${name(e.source)}" → "${name(e.target)}"${e.label ? ` [${e.label}]` : ''}.`)
  return { page, code, file, notes, control, junctions, report }
}

// ---- joining the workbook ----

const KIND_LABEL: Record<string, string> = { active: 'Active Process', external: 'External Process', decision: 'Decision', step: 'Activity' }

/** The question of a decision row: its text up to where the routing ("Yes: It Goes to...") starts. */
const questionOf = (text: string) => {
  const m = /\s(?:Yes|No|Approved|Not Approved|Documents? (?:Not )?Validated|Plan (?:Not )?Approved)\s*:\s*(?:it\s+goes|goes)/i.exec(text) ?? /\s(?:Yes|No)\s*:/i.exec(text)
  return (m ? text.slice(0, m.index) : text).trim()
}

export interface Merged { file: ProcessFile; report: string[] }

/**
 * Puts the RACI rows of one section onto a page's steps. `rows` are the rows between the section heading and the next
 * one, `roleIds` maps a role column to its role id.
 */
export function joinRows(page: MsPage, rows: RaciSheetRow[], roleIds: Map<number, string>, section?: RaciSheetRow): Merged {
  const report = [...page.report]
  const file: ProcessFile = { ...page.file, nodes: page.file.nodes.map((n) => ({ ...n })) }
  const used = new Set<string>()
  const byCode = new Map(file.nodes.map((n) => [/^step-(\d+)-(\d+)$/.exec(n.id) ? n.id.slice(5).replace('-', '.') : '', n]))
  const raciOf = (row: RaciSheetRow): Raci => {
    const raci: Raci = {}
    for (const [col, letters] of Object.entries(row.letters)) {
      const role = roleIds.get(Number(col))
      if (!role) continue
      for (const l of letters as Letter[]) (raci[l] ?? (raci[l] = [])).push(role)
    }
    return raci
  }
  const apply = (n: Step, row: RaciSheetRow): Step => {
    const raci = raciOf(row)
    return {
      ...n,
      ...(Object.keys(raci).length ? { raci } : {}),
      metadata: { ...(n.metadata ?? {}), raciRow: { row: row.row, kind: row.kind, ...(row.code ? { code: row.code } : {}), text: row.label }, ...(row.comment ? { raciComment: row.comment } : {}), ...(row.stray ? { raciStray: row.stray } : {}) },
    }
  }
  const replace = (n: Step) => (file.nodes[file.nodes.findIndex((x) => x.id === n.id)] = n)

  for (const row of rows) {
    if (row.kind === 'section' || row.kind === 'title') continue
    let node: Step | undefined
    if (row.kind === 'step') node = byCode.get(row.code ?? '')
    else if (row.kind === 'decision') {
      // the question only: the routing after it ("Yes: It Goes to ...") names other decisions
      const text = questionOf(row.label)
      node = file.nodes
        .filter((n) => n.type === 'decision' && !used.has(n.id) && same(text, n.label))
        .sort((a, b) => squash(b.label).length - squash(a.label).length)[0]
    } else {
      node = file.nodes.find((n) => !used.has(n.id) && n.type !== 'decision' && !/^step-\d/.test(n.id) && row.label.length >= 6 && same(row.label, n.label))
    }
    if (node) {
      used.add(node.id)
      const next = apply(node, row)
      if (row.kind === 'active' || row.kind === 'external') next.metadata = { ...next.metadata, kind: row.kind === 'active' ? 'active-process' : 'external-process' }
      replace(next)
    } else if ((row.kind === 'active' || row.kind === 'external') && (node = file.nodes.find((n) => n.type !== 'decision' && !/^step-\d/.test(n.id) && same(row.label, n.label)))) {
      // the workbook lists this neighbouring process again, but the drawing has one box for it: keep the row on that box
      const extra = { row: row.row, kind: row.kind, text: row.label, raci: raciOf(row), ...(row.comment ? { comment: row.comment } : {}) }
      replace({ ...node, metadata: { ...(node.metadata ?? {}), raciRowsAlso: [...((node.metadata?.raciRowsAlso as unknown[]) ?? []), extra] } })
      report.push(`RACI row ${row.row} ("${clip(row.label)}") shares its box with another row.`)
    } else {
      // a row with no shape in the drawing: kept as a step with no links, and said so
      const label = row.kind === 'decision' ? questionOf(row.label) : row.label
      const id = uniqueId(file.nodes.map((n) => n.id), row.code ? `step-${row.code.replace('.', '-')}` : slug(label, 'step').slice(0, 48))
      const added = apply({ id, type: row.kind === 'decision' ? 'decision' : 'task', label }, row)
      file.nodes.push(added)
      used.add(id)
      report.push(`RACI row ${row.row} (${KIND_LABEL[row.kind] ?? row.kind}${row.code ? ` ${row.code}` : ''}: "${clip(row.label)}") has no shape in the drawing, so it was added with no links.`)
    }
  }
  // numbered shapes in the drawing that the workbook has no row for
  for (const n of file.nodes) if (/^step-\d+-\d+$/.test(n.id) && !n.metadata?.raciRow) report.push(`Step ${n.id.slice(5).replace('-', '.')} ("${clip(n.label)}") is in the drawing but has no row in the workbook.`)

  // shapes joined to one step and nothing else, not numbered and not in the workbook: documents and databases
  const degree = new Map<string, number>()
  for (const e of file.edges) for (const id of [e.source, e.target]) degree.set(id, (degree.get(id) ?? 0) + 1)
  for (const n of file.nodes) {
    if (n.metadata?.raciRow || n.type !== 'task' || /^step-\d/.test(n.id)) continue
    const deg = degree.get(n.id) ?? 0
    const peers = file.edges.filter((e) => e.source === n.id || e.target === n.id).map((e) => file.nodes.find((x) => x.id === (e.source === n.id ? e.target : e.source))!)
    const comment = peers.map((p) => String(p?.metadata?.raciComment ?? '')).join(' ')
    const isDb = /database|\.com\b|osirus|monday|shopify|happyfox/i.test(`${n.label} ${comment}`) && !/doc:/i.test(comment.replace(/database:[^|]*/gi, ''))
    if (deg >= 1 && deg <= 2 && peers.some((p) => p?.metadata?.raciRow) && !/process$/i.test(n.label) && !/^(end|factory)$/i.test(n.label)) {
      n.type = 'document'
      n.metadata = { ...(n.metadata ?? {}), kind: isDb ? 'database' : 'document' }
    }
  }

  // what is left are boxes for other processes and parties ("Factory", "Product Marketing Process") that this process
  // hands to or receives from; they have no RACI row here, so they are hand-off points, not tasks
  for (const n of file.nodes) {
    const row = n.metadata?.raciRow as { kind?: string } | undefined
    const listed = row && (row.kind === 'active' || row.kind === 'external')
    if (n.type !== 'task' || (row && !listed) || n.raci || /^step-\d/.test(n.id)) continue
    if (n.metadata?.kind && !listed) continue
    const ins = file.edges.filter((e) => e.target === n.id).length
    const outs = file.edges.filter((e) => e.source === n.id).length
    if (ins && !outs) n.type = 'end'
    else {
      if (!ins && !outs) report.push(`"${clip(n.label)}" has no lines in the drawing.`)
      continue
    }
    n.metadata = { ...(n.metadata ?? {}), kind: n.metadata?.kind ?? 'external-process' }
  }

  markNeighbours(file)

  // a blank box drawn around steps is a group: a line to the box is a line to every step in it
  type Area = { x: number; y: number; w: number; h: number }
  for (const g of file.nodes) {
    const a = g.metadata?.box as Area | undefined
    if (g.metadata?.kind !== 'junction' || !a) continue
    const members = file.nodes.filter((n) => {
      const b = n.metadata?.box as Area | undefined
      return n !== g && b && b.w * b.h < a.w * a.h && b.x + b.w / 2 > a.x && b.x + b.w / 2 < a.x + a.w && b.y + b.h / 2 > a.y && b.y + b.h / 2 < a.y + a.h
    })
    if (!members.length) continue
    const codes = members.map((n) => /^\d+\.\d+/.exec(n.label.trim())?.[0])
    g.label = members.length <= 4 && codes.every(Boolean) ? `Group: ${codes.sort().join(', ')}` : `Group of ${members.length} steps`
    g.metadata = { ...g.metadata, kind: 'group' }
    for (const m of members) m.metadata = { ...(m.metadata ?? {}), group: g.id }
    report.push(`"${g.label}" is a box drawn around steps; lines to it apply to each step inside.`)
  }

  if (section) file.metadata = { ...(file.metadata ?? {}), raciSection: { code: section.code, label: section.label, row: section.row } }
  return { file, report }
}

/** A neighbouring process or party that lines also leave from is still not a task of this process. */
function markNeighbours(file: ProcessFile): void {
  for (const n of file.nodes) {
    if (n.type !== 'task' || n.raci || n.subprocess || n.metadata?.raciRow || n.metadata?.kind || /^step-\d+-\d/.test(n.id)) continue
    if (/^\d+\.\s|process$|process \(.*\)$|^factory$/i.test(n.label.trim())) n.metadata = { ...(n.metadata ?? {}), kind: 'external-process' }
  }
}

// ---- where the blocks go ----

/** Blocks where the drawing has them, stretched to the canvas's block shape, with room between them. */
export function asDrawn(file: ProcessFile): ProcessFile {
  type Area = { x: number; y: number; w: number; h: number }
  const box = (n: Step) => n.metadata?.box as Area | undefined
  const drawn = file.nodes.filter((n) => box(n) && n.metadata?.kind !== 'group')
  if (!drawn.length) return tidy(file)
  const median = (list: number[]) => [...list].sort((a, b) => a - b)[list.length >> 1]! || 1
  const sx = (NODE_W * 1.4) / median(drawn.map((n) => box(n)!.w))
  const sy = (NODE_H * 1.7) / median(drawn.map((n) => box(n)!.h))
  const left = Math.min(...drawn.map((n) => box(n)!.x + box(n)!.w / 2))
  const top = Math.max(...drawn.map((n) => box(n)!.y + box(n)!.h / 2))
  // the drawing's y goes up, the canvas's goes down
  const at = new Map(drawn.map((n) => [n.id, { x: (box(n)!.x + box(n)!.w / 2 - left) * sx, y: (top - (box(n)!.y + box(n)!.h / 2)) * sy }]))
  const points = [...at.values()]
  neaten(points)
  const minX = Math.min(...points.map((p) => p.x))
  const minY = Math.min(...points.map((p) => p.y))
  const bottom = Math.max(...points.map((p) => p.y)) - minY + PAD
  let spare = 0
  return {
    ...file,
    nodes: file.nodes.map((n) => {
      const p = at.get(n.id)
      // anything with no shape in the drawing (a row only the workbook has) goes in a row underneath
      const position = p ? { x: Math.round(p.x - minX + PAD), y: Math.round(p.y - minY + PAD) } : { x: PAD + spare++ * COL_W, y: Math.round(bottom + NODE_H * 2) }
      return { ...n, position }
    }),
  }
}

// ---- roles and the finished set ----

export function rolesOf(sheet: RaciSheet): { roles: Role[]; ids: Map<number, string> } {
  const roles: Role[] = []
  const ids = new Map<number, string>()
  for (const r of sheet.roles) {
    const id = uniqueId(roles.map((x) => x.id), slug(r.name, 'role'))
    roles.push({ id, name: r.name, ...(r.department ? { department: r.department } : {}) })
    ids.set(r.col, id)
  }
  return { roles, ids }
}

/** A workbook with no drawing beside it: one process per section, the rows as steps in sheet order and no links. */
export function buildRaciOnly(sheet: RaciSheet): MsSet {
  const { roles, ids } = rolesOf(sheet)
  const sections = sheet.rows.filter((r) => r.kind === 'section')
  const files: ProcessFile[] = []
  const pages: MsPage[] = []
  for (const section of sections) {
    const next = sections.find((s) => s.row > section.row)
    const rows = sheet.rows.filter((r) => r.row > section.row && (!next || r.row < next.row))
    const name = `${section.code} ${section.label}`
    const page: MsPage = { page: name, code: String(section.code).padStart(2, '0'), file: { schemaVersion: 1, id: slug(section.label, 'process'), name: section.label, roles: [], nodes: [], edges: [] }, notes: [], junctions: 0, report: [] }
    const merged = joinRows(page, rows, ids, section)
    const used = new Set(merged.file.nodes.flatMap((n) => Object.values(n.raci ?? {}).flat()))
    files.push({ ...merged.file, roles: roles.filter((r) => used.has(r.id)), metadata: { ...(merged.file.metadata ?? {}), source: { workbookOnly: true } } })
    pages.push(page)
  }
  return { files, report: ['This version has no drawing beside it, so the steps are in workbook order with no links.'], pages }
}

export interface MsSet {
  /** the overview and one process per section, in order */
  files: ProcessFile[]
  report: string[]
  pages: MsPage[]
}

/** The whole drawing and its workbook as process files: an overview that opens one process per numbered section. */
export function buildMsProcesses(drawing: Uint8Array, sheet: RaciSheet | undefined): MsSet {
  const first = fromVsdx(drawing, 'x')
  const report: string[] = []
  const pages = first.pages.map((_, i) => readPage(drawing, i))
  const { roles, ids } = sheet ? rolesOf(sheet) : { roles: [] as Role[], ids: new Map<number, string>() }

  const sectionRows = sheet ? sheet.rows.filter((r) => r.kind === 'section') : []
  const files: ProcessFile[] = []
  const overviewPage = pages.find((p) => p.code === '00')
  const sectionPages = pages.filter((p) => p.code !== '00')

  for (const p of sectionPages) {
    const section = sectionRows.find((s) => s.code === String(Number(p.code)))
    let rows: RaciSheetRow[] = []
    if (sheet && section) {
      const next = sectionRows.find((s) => s.row > section.row)
      rows = sheet.rows.filter((r) => r.row > section.row && (!next || r.row < next.row))
    } else report.push(`Page "${p.page}" has no matching section in the workbook, so it has no RACI.`)
    const merged = joinRows(p, rows, ids, section)
    report.push(...merged.report.map((m) => `[${p.page}] ${m}`))
    let file = merged.file
    const used = new Set(file.nodes.flatMap((n) => Object.values(n.raci ?? {}).flat()))
    file = { ...file, roles: roles.filter((r) => used.has(r.id)) }
    // lanes only when the drawing has them: the editor can add them later (Roles and lanes)
    file = asDrawn(file)
    file.metadata = {
      ...(file.metadata ?? {}),
      ...(p.notes.length ? { notes: p.notes } : {}),
      ...(p.control ? { documentControl: { drawing: p.control } } : {}),
      source: { drawingPage: p.page },
    }
    files.push(file)
  }

  // the overview: its shapes plus a step per numbered section that opens that process
  if (overviewPage) {
    let overview: ProcessFile = { ...overviewPage.file, roles }
    for (const n of overview.nodes) {
      const num = /^(\d+)\.\s/.exec(n.label)?.[1]
      const target = num ? files.find((f) => (f.metadata?.source as { drawingPage?: string } | undefined)?.drawingPage?.startsWith(num.padStart(2, '0'))) : undefined
      if (target) n.subprocess = { process: target.id }
    }
    markNeighbours(overview)
    overview.metadata = {
      ...(overviewPage.file.metadata ?? {}),
      ...(sheet ? { raciSheet: { sheetName: sheet.sheetName, merges: sheet.merges, headRow: sheet.headRow, title: sheet.title, headings: sheet.headings, roleColumns: sheet.roles.map((r) => ({ col: r.col, role: ids.get(r.col), ...(r.department ? { department: r.department } : {}) })), commentCol: sheet.commentCol, titleRows: sheet.rows.filter((r) => r.kind === 'title').map((r) => ({ row: r.row, text: r.label })), sections: sectionRows.map((r) => ({ row: r.row, code: r.code, label: r.label })) } } : {}),
      ...(overviewPage.notes.length ? { notes: overviewPage.notes } : {}),
      documentControl: { ...(overviewPage.control ? { drawing: overviewPage.control } : {}), ...(sheet?.control.length ? { raci: sheet.control.map((c) => ({ label: c.label, value: c.value, ...(c.date ? { date: true } : {}), ...(c.note ? { note: c.note } : {}), row: c.row, labelCol: c.labelCol, ...(c.valueCol ? { valueCol: c.valueCol } : {}), ...(c.noteCol ? { noteCol: c.noteCol } : {}) })) } : {}) },
      source: { drawingPage: overviewPage.page },
    }
    overview = asDrawn(overview)
    files.unshift(overview)
    report.push(...overviewPage.report.map((m) => `[${overviewPage.page}] ${m}`))
  }
  if (sheet?.unread.length) report.push(`${sheet.unread.length} workbook row(s) were not recognised: ${sheet.unread.map((u) => u.row).join(', ')}.`)
  return { files, report, pages }
}
