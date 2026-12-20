// Excel workbooks (.xlsx): a zip of XML parts. Reading gives every sheet's cell values (with formulas, merged ranges and
// which cells hold dates); writing makes a plain workbook with a little styling. Nothing here needs a browser.
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { kid, kids, parseXml, type XNode } from './xml'

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const isXlsxName = (name: string) => /\.xlsx$/i.test(name)

export interface XCell {
  /** 1-based row and column */
  r: number
  c: number
  v: string | number | boolean
  /** the formula, when the cell holds one (v is then what it last worked out to) */
  f?: string
  /** the number is a date or time (an Excel serial number) */
  date?: boolean
  /** how a cell is dressed when written: see STYLES */
  style?: keyof typeof STYLES
}
export interface XSheet {
  name: string
  cells: XCell[]
  /** merged ranges such as "D3:E3" */
  merges?: string[]
  /** column widths in characters, by 1-based column */
  widths?: Record<number, number>
  /** rows and columns kept in view when scrolling */
  freeze?: { rows?: number; cols?: number }
}

// ---- helpers ----

export const colName = (c: number): string => {
  let s = ''
  for (let n = c; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  return s
}
export const colIndex = (name: string): number => [...name].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0)
export const refOf = (r: number, c: number) => `${colName(c)}${r}`
export function parseRef(ref: string): { r: number; c: number } {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)
  if (!m) throw new Error(`Not a cell reference: ${ref}`)
  return { r: Number(m[2]), c: colIndex(m[1]!) }
}

const resolve = (dir: string, target: string) => {
  const out: string[] = []
  for (const seg of (target.startsWith('/') ? target.slice(1) : dir + target).split('/')) {
    if (seg === '..') out.pop()
    else if (seg && seg !== '.') out.push(seg)
  }
  return out.join('/')
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58])
/** A custom number format that shows a date or time (letters d, m, y, h, s outside quotes and brackets). */
const isDateFormat = (code: string) => /[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''))

// ---- reading ----

/** Reads every worksheet of a workbook. Throws an Error with a readable message when the file is not a workbook. */
export function readXlsx(data: Uint8Array): XSheet[] {
  let parts: Record<string, Uint8Array>
  try {
    parts = unzipSync(data, { filter: (f) => /^(\[Content_Types\]\.xml|_rels\/|xl\/(workbook\.xml|styles\.xml|sharedStrings\.xml|_rels\/|worksheets\/[^/]+\.xml$))/i.test(f.name) && f.originalSize < 100_000_000 })
  } catch {
    throw new Error('This is not an Excel workbook. Only .xlsx files can be read; open older .xls files in Excel and save them as .xlsx first.')
  }
  const read = (p: string) => (parts[p] ? strFromU8(parts[p]) : '')
  if (!parts['xl/workbook.xml']) throw new Error('This file is not an Excel workbook: it has no xl/workbook.xml inside.')

  const strings: string[] = []
  if (parts['xl/sharedStrings.xml']) for (const si of kids(parseXml(read('xl/sharedStrings.xml')).children[0], 'si')) strings.push(si.text)

  // which style numbers show a date
  const dateStyle = new Set<number>()
  if (parts['xl/styles.xml']) {
    const styles = parseXml(read('xl/styles.xml')).children[0]
    const custom = new Map<number, string>()
    for (const n of kids(kid(styles, 'numFmts'), 'numFmt')) custom.set(Number(n.attrs.numFmtId), n.attrs.formatCode ?? '')
    kids(kid(styles, 'cellXfs'), 'xf').forEach((xf, i) => {
      const id = Number(xf.attrs.numFmtId ?? 0)
      if (BUILTIN_DATE_FORMATS.has(id) || (custom.has(id) && isDateFormat(custom.get(id)!))) dateStyle.add(i)
    })
  }

  const rels: Record<string, string> = {}
  for (const r of kids(parseXml(read('xl/_rels/workbook.xml.rels')).children[0], 'Relationship')) rels[r.attrs.Id ?? ''] = r.attrs.Target ?? ''

  const sheets: XSheet[] = []
  for (const s of kids(kid(parseXml(read('xl/workbook.xml')).children[0], 'sheets'), 'sheet')) {
    const path = resolve('xl/', rels[s.attrs['r:id'] ?? ''] ?? '')
    if (!parts[path]) continue
    const root = parseXml(read(path)).children[0]!
    const cells: XCell[] = []
    for (const row of kids(kid(root, 'sheetData'), 'row')) {
      for (const c of kids(row, 'c')) {
        const { r, c: col } = parseRef(c.attrs.r ?? '')
        const t = c.attrs.t
        const raw = kid(c, 'v')?.text
        let v: string | number | boolean | undefined
        if (t === 'inlineStr') v = kid(c, 'is')?.text
        else if (raw === undefined) v = undefined
        else if (t === 's') v = strings[Number(raw)]
        else if (t === 'b') v = raw === '1'
        else if (t === 'str' || t === 'e') v = raw
        else v = Number(raw)
        const f = kid(c, 'f')?.text
        if ((v === undefined || v === '') && !f) continue
        const cell: XCell = { r, c: col, v: v ?? '' }
        if (f) cell.f = f
        if (typeof v === 'number' && dateStyle.has(Number(c.attrs.s ?? 0))) cell.date = true
        cells.push(cell)
      }
    }
    const merges = kids(kid(root, 'mergeCells'), 'mergeCell').map((m) => m.attrs.ref ?? '').filter(Boolean)
    sheets.push({ name: s.attrs.name ?? `Sheet${sheets.length + 1}`, cells, ...(merges.length ? { merges } : {}) })
  }
  return sheets
}

/** A sheet as rows of text, for reading and comparing: empty cells are "", numbers keep their shortest form. */
export function gridOf(sheet: XSheet): string[][] {
  const rows = Math.max(0, ...sheet.cells.map((c) => c.r))
  const cols = Math.max(0, ...sheet.cells.map((c) => c.c))
  const grid = Array.from({ length: rows }, () => Array<string>(cols).fill(''))
  for (const c of sheet.cells) grid[c.r - 1]![c.c - 1] = String(c.v)
  return grid
}

// ---- writing ----

// fills (ARGB) and the cell formats that use them
const FILLS = ['FF1F3A4D', 'FFE2F0D9', 'FFFCE4D6', 'FFDDEBF7', 'FFEDEDED', 'FFF2F2F2']
// index into cellXfs: [fontId, fillId (0 none), horizontal, wrap, numFmtId, border]
const XF: [number, number, string | null, boolean, number, boolean][] = [
  [0, 0, null, false, 0, false], // 0 plain
  [1, 0, null, false, 0, false], // 1 bold
  [2, 2, 'center', true, 0, true], // 2 header: white bold on dark
  [0, 0, null, true, 0, false], // 3 wrap
  [0, 0, 'left', false, 14, false], // 4 date
  [1, 3, 'center', false, 0, true], // 5 R
  [1, 4, 'center', false, 0, true], // 6 A
  [1, 5, 'center', false, 0, true], // 7 C
  [1, 6, 'center', false, 0, true], // 8 I
  [1, 7, null, true, 0, false], // 9 section: bold on light grey
]
export const STYLES = { plain: 0, bold: 1, header: 2, wrap: 3, date: 4, R: 5, A: 6, C: 7, I: 8, section: 9 } as const

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!)
// characters XML 1.0 cannot hold at all
const clean = (s: string) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
const PROLOG = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
const RNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

function stylesXml(): string {
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>', ...FILLS.map((rgb) => `<fill><patternFill patternType="solid"><fgColor rgb="${rgb}"/><bgColor indexed="64"/></patternFill></fill>`)]
  const xfs = XF.map(([font, fill, horiz, wrap, fmt, border]) => {
    const fillId = fill === 0 ? 0 : fill + 1
    const align = horiz || wrap ? `<alignment${horiz ? ` horizontal="${horiz}"` : ''} vertical="${wrap ? 'top' : 'center'}"${wrap ? ' wrapText="1"' : ''}/>` : ''
    return `<xf numFmtId="${fmt}" fontId="${font}" fillId="${fillId}" borderId="${border ? 1 : 0}" xfId="0"${fmt ? ' applyNumberFormat="1"' : ''}${fillId ? ' applyFill="1"' : ''}${font ? ' applyFont="1"' : ''}${border ? ' applyBorder="1"' : ''}${align ? ' applyAlignment="1">' + align + '</xf>' : '/>'}`
  })
  return (
    PROLOG +
    `<styleSheet ${NS}>` +
    '<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>' +
    `<fills count="${fills.length}">${fills.join('')}</fills>` +
    '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFBFBFBF"/></left><right style="thin"><color rgb="FFBFBFBF"/></right><top style="thin"><color rgb="FFBFBFBF"/></top><bottom style="thin"><color rgb="FFBFBFBF"/></bottom><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
  )
}

function sheetXml(sheet: XSheet): string {
  const byRow = new Map<number, XCell[]>()
  for (const c of sheet.cells) (byRow.get(c.r) ?? byRow.set(c.r, []).get(c.r)!).push(c)
  const rows = [...byRow.entries()].sort((a, b) => a[0] - b[0])
  const maxR = rows.length ? rows[rows.length - 1]![0] : 1
  const maxC = Math.max(1, ...sheet.cells.map((c) => c.c))
  const body = rows
    .map(([r, cs]) => {
      const cells = cs
        .sort((a, b) => a.c - b.c)
        .map((c) => {
          const style = c.style ? STYLES[c.style] : c.date ? STYLES.date : 0
          const s = style ? ` s="${style}"` : ''
          const f = c.f ? `<f>${esc(clean(c.f))}</f>` : ''
          if (typeof c.v === 'number') return `<c r="${refOf(c.r, c.c)}"${s}>${f}<v>${c.v}</v></c>`
          if (typeof c.v === 'boolean') return `<c r="${refOf(c.r, c.c)}"${s} t="b">${f}<v>${c.v ? 1 : 0}</v></c>`
          if (c.f) return `<c r="${refOf(c.r, c.c)}"${s} t="str">${f}<v>${esc(clean(c.v))}</v></c>`
          return `<c r="${refOf(c.r, c.c)}"${s} t="inlineStr"><is><t xml:space="preserve">${esc(clean(c.v))}</t></is></c>`
        })
        .join('')
      return `<row r="${r}">${cells}</row>`
    })
    .join('')
  const widths = Object.entries(sheet.widths ?? {}).sort((a, b) => Number(a[0]) - Number(b[0]))
  const cols = widths.length ? `<cols>${widths.map(([c, w]) => `<col min="${c}" max="${c}" width="${w}" customWidth="1"/>`).join('')}</cols>` : ''
  const fr = sheet.freeze
  const pane = fr && (fr.rows || fr.cols) ? `<sheetViews><sheetView workbookViewId="0"><pane${fr.cols ? ` xSplit="${fr.cols}"` : ''}${fr.rows ? ` ySplit="${fr.rows}"` : ''} topLeftCell="${refOf((fr.rows ?? 0) + 1, (fr.cols ?? 0) + 1)}" activePane="${fr.rows && fr.cols ? 'bottomRight' : fr.rows ? 'bottomLeft' : 'topRight'}" state="frozen"/></sheetView></sheetViews>` : ''
  const merges = sheet.merges?.length ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : ''
  return `${PROLOG}<worksheet ${NS}><dimension ref="A1:${refOf(maxR, maxC)}"/>${pane}${cols}<sheetData>${body}</sheetData>${merges}</worksheet>`
}

/** A workbook with these sheets. */
export function writeXlsx(sheets: XSheet[]): Uint8Array {
  if (!sheets.length) throw new Error('A workbook needs at least one sheet.')
  const safe = (name: string, i: number) => name.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31).trim() || `Sheet${i + 1}`
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `${PROLOG}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
    ),
    '_rels/.rels': strToU8(`${PROLOG}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${RNS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml': strToU8(`${PROLOG}<workbook ${NS} xmlns:r="${RNS}"><sheets>${sheets.map((s, i) => `<sheet name="${esc(safe(s.name, i))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`${PROLOG}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${RNS}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${RNS}/styles" Target="styles.xml"/></Relationships>`),
    'xl/styles.xml': strToU8(stylesXml()),
  }
  sheets.forEach((s, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(s))))
  return zipSync(files)
}

export type { XNode }
