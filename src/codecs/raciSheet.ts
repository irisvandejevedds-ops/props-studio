// Reads a RACI workbook laid out like Active's "RACI Discipline" sheet: a header with the roles across (and their
// departments as merged headings above), then one row per activity, decision or other process, with R, A, C and I in the
// role columns, a comments column, and a document-control block (number, revision, date, signatures) underneath.
// The columns are found from the header, so versions where roles moved or were added read the same way.
import { type XCell, type XSheet, colName, parseRef } from './xlsx'

export type RaciRowKind = 'section' | 'step' | 'decision' | 'active' | 'external' | 'title'

export interface RaciSheetRole { col: number; name: string; department?: string }
export interface RaciSheetRow {
  /** the row number in the sheet */
  row: number
  kind: RaciRowKind
  /** the number in column A: "1" for a section, "2.1" for a step */
  code?: string
  label: string
  /** role column -> the letters in that cell, e.g. 5 -> ["R", "A"] */
  letters: Record<number, string[]>
  comment?: string
  /** anything in a role column that is not R, A, C or I (a stray "00"), by column */
  stray?: Record<number, string>
}
export interface RaciControlItem { row: number; label: string; value: string | number; date?: boolean; note?: string; labelCol: number; valueCol?: number; noteCol?: number }
export interface RaciSheet {
  /** the sheet's name and its merged ranges, kept so the workbook can be written the same way */
  sheetName: string
  merges: string[]
  /** the row with the "Activities" heading; the role names sit in the row above it */
  headRow: number
  title: string
  /** the "Activities" / "Process/Sub-Process" / "Comments..." headings, in order */
  headings: string[]
  roles: RaciSheetRole[]
  commentCol: number
  rows: RaciSheetRow[]
  control: RaciControlItem[]
  /** the rows that were not recognised, so nothing is silently lost */
  unread: { row: number; cells: { col: string; value: string }[] }[]
}

const LETTERS = new Set(['R', 'A', 'C', 'I'])
const str = (c: XCell | undefined) => (c === undefined ? '' : String(c.v).replace(/\s+/g, ' ').trim())

/** "R/A" and "R, A" both mean two letters. */
export const splitLetters = (text: string): string[] | undefined => {
  const parts = text.toUpperCase().split(/[\s/,&+]+/).filter(Boolean)
  return parts.length && parts.every((p) => LETTERS.has(p)) ? [...new Set(parts)] : undefined
}

export function parseRaciSheet(sheet: XSheet): RaciSheet {
  const at = new Map<string, XCell>()
  for (const c of sheet.cells) at.set(`${c.r},${c.c}`, c)
  const cell = (r: number, c: number) => at.get(`${r},${c}`)
  const maxRow = Math.max(0, ...sheet.cells.map((c) => c.r))
  const maxCol = Math.max(0, ...sheet.cells.map((c) => c.c))

  // the header: the row that starts with "Activities"
  const headRow = Array.from({ length: Math.min(maxRow, 12) }, (_, i) => i + 1).find((r) => /^activities$/i.test(str(cell(r, 1))))
  if (!headRow) throw new Error('No "Activities" heading was found, so this does not look like a RACI matrix sheet.')
  const roleRow = headRow - 1
  const commentCol = Array.from({ length: maxCol }, (_, i) => i + 1).find((c) => /^comments?\b/i.test(str(cell(headRow, c))))
  if (!commentCol) throw new Error('No "Comments" column was found in the RACI header.')

  // a department is a heading in the row under the roles; a merged heading covers every column it spans
  const spans = new Map<number, number>() // first column -> last column, for merges in the heading row
  for (const m of sheet.merges ?? []) {
    const [a, b] = m.split(':')
    if (!a || !b) continue
    const from = parseRef(a)
    const to = parseRef(b)
    if (from.r <= headRow && to.r >= headRow && to.c > from.c) spans.set(from.c, to.c)
  }
  const deptOf = (col: number): string | undefined => {
    for (let c = col; c >= 3; c--) {
      const text = str(cell(headRow, c))
      if (text) return (spans.get(c) ?? c) >= col ? text : undefined
    }
    return undefined
  }
  const roles: RaciSheetRole[] = []
  for (let c = 3; c < commentCol; c++) {
    const name = str(cell(roleRow, c))
    if (name) roles.push({ col: c, name, ...(deptOf(c) ? { department: deptOf(c)! } : {}) })
  }
  const roleCols = new Set(roles.map((r) => r.col))

  const rows: RaciSheetRow[] = []
  const unread: RaciSheet['unread'] = []
  const control: RaciControlItem[] = []
  let lastStep = headRow
  for (let r = headRow + 1; r <= maxRow; r++) {
    const cells = sheet.cells.filter((c) => c.r === r).sort((a, b) => a.c - b.c)
    if (!cells.length) continue
    const a = str(cell(r, 1))
    const b = str(cell(r, 2))
    const letters: Record<number, string[]> = {}
    const stray: Record<number, string> = {}
    for (const rc of roles) {
      const text = str(cell(r, rc.col))
      if (!text) continue
      const split = splitLetters(text)
      if (split) letters[rc.col] = split
      else stray[rc.col] = text
    }
    const comment = str(cell(r, commentCol)) || undefined
    const base = { row: r, label: b, letters, ...(comment ? { comment } : {}), ...(Object.keys(stray).length ? { stray } : {}) }
    if (/^\d+$/.test(a)) rows.push({ ...base, kind: 'section', code: a })
    else if (/^\d+\.\d+$/.test(a)) rows.push({ ...base, kind: 'step', code: a })
    else if (/^decision$/i.test(a)) rows.push({ ...base, kind: 'decision' })
    else if (/^active process$/i.test(a)) rows.push({ ...base, kind: 'active' })
    else if (/^external process$/i.test(a)) rows.push({ ...base, kind: 'external' })
    else if (!a && b && r < headRow + 4) rows.push({ ...base, kind: 'title' })
    else {
      // the document-control block: "Label:" followed by its value (and maybe "Signature" beyond)
      const labelAt = cells.findIndex((c) => typeof c.v === 'string' && /:\s*$/.test(c.v.trim()))
      if (labelAt >= 0 && r > lastStep) {
        const label = String(cells[labelAt]!.v).replace(/\s+/g, ' ').trim().replace(/:$/, '')
        const value = cells[labelAt + 1]
        const rest = cells.slice(labelAt + 2).filter((c) => str(c))
        const note = rest.map((c) => str(c)).join(' ')
        control.push({
          row: r,
          label,
          value: value ? (typeof value.v === 'boolean' ? String(value.v) : value.v) : '',
          ...(value?.date ? { date: true } : {}),
          ...(note ? { note } : {}),
          labelCol: cells[labelAt]!.c,
          ...(value ? { valueCol: value.c } : {}),
          ...(rest.length ? { noteCol: rest[0]!.c } : {}),
        })
      } else unread.push({ row: r, cells: cells.map((c) => ({ col: colName(c.c), value: String(c.v) })) })
      continue
    }
    if (roleCols.size) lastStep = r
  }
  return {
    sheetName: sheet.name,
    merges: [...(sheet.merges ?? [])],
    headRow,
    title: str(cell(roleRow, 1)),
    headings: [str(cell(headRow, 1)), str(cell(headRow, 2)), str(cell(headRow, commentCol))],
    roles,
    commentCol,
    rows,
    control,
    unread,
  }
}
