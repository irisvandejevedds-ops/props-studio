// The other way: process files back to the Microsoft files they came from. The RACI workbook is laid out as it was (the
// same rows, columns, merged headings and document-control block), read from the notes the import left in `metadata`
// and from the steps themselves, so edits made in Props Studio (a changed letter, a renamed role) are what gets written.
import { LETTERS, type Letter, type ProcessFile, type Raci } from '../types'
import { splitLetters } from './raciSheet'
import { colName, colIndex, parseRef, writeXlsx, type XCell, type XSheet } from './xlsx'

interface RaciMeta {
  sheetName: string
  merges: string[]
  headRow: number
  title: string
  headings: string[]
  roleColumns: { col: number; role?: string; department?: string }[]
  commentCol: number
  titleRows: { row: number; text: string }[]
  sections: { row: number; code?: string; label: string }[]
  otherSheets?: { name: string; cells: { cell: string; value: string | number | boolean }[]; merges?: string[] }[]
}
interface ControlItem { label: string; value: string | number; date?: boolean; note?: string; row: number; labelCol: number; valueCol?: number; noteCol?: number }

const KIND_A: Record<string, string> = { decision: 'Decision', active: 'Active Process', external: 'External Process' }

export interface Written { bytes: Uint8Array; warnings: string[] }

/** The RACI workbook of a process set: `overview` carries the layout, the others carry the rows. */
export function toRaciWorkbook(overview: ProcessFile, parts: ProcessFile[]): Written {
  const meta = overview.metadata?.raciSheet as RaciMeta | undefined
  if (!meta) throw new Error('This process was not imported from a RACI workbook, so there is no layout to write it back to.')
  const warnings: string[] = []
  const cells: XCell[] = []
  const put = (r: number, c: number, v: string | number, style?: XCell['style'], date?: boolean) => {
    if (v === '' || v === undefined) return
    cells.push({ r, c, v, ...(style ? { style } : {}), ...(date ? { date: true } : {}) })
  }
  const roleName = new Map(overview.roles.map((r) => [r.id, r.name]))
  const colOfRole = new Map<string, number>()
  for (const rc of meta.roleColumns) if (rc.role) colOfRole.set(rc.role, rc.col)

  // header: the title and role names above the "Activities" row, the departments and column headings on it
  put(meta.headRow - 1, 1, meta.title, 'bold')
  put(meta.headRow, 1, meta.headings[0] ?? 'Activities', 'header')
  put(meta.headRow, 2, meta.headings[1] ?? '', 'header')
  put(meta.headRow, meta.commentCol, meta.headings[2] ?? '', 'header')
  let prev: { col: number; department?: string } | undefined
  for (const rc of meta.roleColumns) {
    put(meta.headRow - 1, rc.col, (rc.role && roleName.get(rc.role)) || '', 'header')
    const contiguous = prev && prev.col === rc.col - 1 && prev.department === rc.department
    if (rc.department && !contiguous) put(meta.headRow, rc.col, rc.department, 'header')
    prev = rc
  }
  for (const t of meta.titleRows) put(t.row, 2, t.text, 'bold')
  for (const s of meta.sections) {
    put(s.row, 1, s.code ?? '', 'section')
    put(s.row, 2, s.label, 'section')
  }

  // the rows: one per step the workbook had a row for, at the row it had
  const seen = new Set<number>()
  for (const file of parts) {
    for (const n of file.nodes) {
      const row = n.metadata?.raciRow as { row: number; kind: string; code?: string; text?: string } | undefined
      if (!row) continue
      seen.add(row.row)
      put(row.row, 1, row.kind === 'step' ? row.code ?? '' : KIND_A[row.kind] ?? '')
      put(row.row, 2, row.text ?? n.label.replace(/^\d+\.\d+\s+/, ''))
      const stray = (n.metadata?.raciStray ?? {}) as Record<string, string>
      const byCol = new Map<number, Set<Letter>>()
      for (const l of LETTERS) for (const id of n.raci?.[l] ?? []) {
        const col = colOfRole.get(id)
        if (!col) {
          warnings.push(`${file.name ?? file.id}: "${n.label}" has a ${l} for "${roleName.get(id) ?? id}", which has no column in the workbook, so it was not written.`)
          continue
        }
        ;(byCol.get(col) ?? byCol.set(col, new Set()).get(col)!).add(l)
      }
      for (const [col, set] of byCol) {
        const letters = LETTERS.filter((l) => set.has(l))
        put(row.row, col, letters.join('/'), letters.length === 1 ? (letters[0] as XCell['style']) : 'bold')
      }
      for (const [col, text] of Object.entries(stray)) if (!byCol.has(Number(col))) put(row.row, Number(col), text)
      const comment = n.metadata?.raciComment
      if (typeof comment === 'string') put(row.row, meta.commentCol, comment, 'wrap')
    }
    // further rows that share a step's box
    for (const n of file.nodes) for (const extra of (n.metadata?.raciRowsAlso ?? []) as { row: number; kind: string; text: string; raci: Raci; comment?: string }[]) {
      put(extra.row, 1, KIND_A[extra.kind] ?? '')
      put(extra.row, 2, extra.text)
      for (const [col, rc] of meta.roleColumns.map((c) => [c.col, c.role] as const)) {
        const letters = LETTERS.filter((l) => rc && extra.raci[l]?.includes(rc))
        if (letters.length) put(extra.row, col, letters.join('/'), letters.length === 1 ? (letters[0] as XCell['style']) : 'bold')
      }
      if (extra.comment) put(extra.row, meta.commentCol, extra.comment, 'wrap')
    }
  }
  const extra = parts.flatMap((f) => f.nodes).filter((n) => n.raci && !n.metadata?.raciRow)
  if (extra.length) warnings.push(`${extra.length} step(s) added in Props Studio have RACI but no row in the workbook, so they are not in it: ${extra.slice(0, 5).map((n) => `"${n.label}"`).join(', ')}${extra.length > 5 ? '…' : ''}.`)

  // the document-control block
  const dc = overview.metadata?.documentControl as { raci?: ControlItem[] } | undefined
  for (const c of dc?.raci ?? []) {
    put(c.row, c.labelCol, `${c.label}:`, 'bold')
    if (c.valueCol) put(c.row, c.valueCol, c.value, undefined, c.date)
    if (c.noteCol && c.note) put(c.row, c.noteCol, c.note)
  }

  const sheets: XSheet[] = [{ name: meta.sheetName, cells, merges: meta.merges, widths: widthsFor(meta), freeze: { rows: meta.headRow } }]
  for (const o of meta.otherSheets ?? []) {
    sheets.push({ name: o.name, cells: o.cells.map((c) => { const p = parseRef(c.cell); return { r: p.r, c: p.c, v: c.value } }), ...(o.merges ? { merges: o.merges } : {}) })
  }
  return { bytes: writeXlsx(sheets), warnings }
}

function widthsFor(meta: RaciMeta): Record<number, number> {
  const w: Record<number, number> = { 1: 9, 2: 56, [meta.commentCol]: 60 }
  for (const rc of meta.roleColumns) w[rc.col] = 13
  return w
}

/** The register of documents and records: the same five columns, one row per record, in the order they were. */
export function toRegisterWorkbook(records: ProcessFile): Written {
  const reg = records.metadata?.register as { sheetName?: string; header?: string[] } | undefined
  const header = reg?.header ?? ['Document/Record Title', 'Responsible Full name', 'Location/Platform', 'Editors', 'Read-Only Users']
  const names = (ids: string[] | undefined) => (ids ?? []).map((id) => records.roles.find((r) => r.id === id)?.name ?? id).join(', ')
  const cells: XCell[] = header.map((h, i) => ({ r: 1, c: i + 1, v: h, style: 'header' as const }))
  const rows = records.nodes
    .filter((n) => n.metadata?.registerRow !== undefined)
    .sort((a, b) => Number(a.metadata!.registerRow) - Number(b.metadata!.registerRow))
  rows.forEach((n, i) => {
    const r = i + 2
    const vals = [n.label, names(n.raci?.R), String(n.metadata?.location ?? ''), names(n.access?.editors), names(n.access?.readers)]
    vals.forEach((v, c) => v && cells.push({ r, c: c + 1, v, style: 'wrap' }))
  })
  return { bytes: writeXlsx([{ name: reg?.sheetName ?? 'Records', cells, widths: { 1: 34, 2: 26, 3: 30, 4: 42, 5: 56 }, freeze: { rows: 1 } }]), warnings: [] }
}

export { colName, colIndex, splitLetters }
