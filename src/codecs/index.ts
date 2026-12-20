// The list of formats the app can read and write, and how to tell them apart.
import { checkProcess, parseProcess, serialize } from '../model'
import type { ProcessFile } from '../types'
import { toBoardCsv, toBoardCsvAll, type BoardOptions } from './board'
import { toCommentsCsv } from './commentsCsv'
import { fromRaciCsv, mergeTable, parseCsv, readTable, toRaciCsv, type ImportResult, type RaciCsvOptions } from './csv'
import { fromMarkdown, toMarkdown, type MarkdownOptions } from './markdown'
import { fromMermaid, toMermaid } from './mermaid'
import { toReport, type ReportOptions } from './report'
import { toSvg, type SvgOptions } from './svg'

export type { ImportResult } from './csv'
export { markdownTables } from './markdown'
export { VSDX_MIME, fromVsdx, isOldVisioName, isVisioName, toVsdx, toVsdxSet, type VsdxOptions } from './vsdx'

export type ImportFormat = 'json' | 'markdown' | 'mermaid' | 'csv'
export type ExportFormat = 'json' | 'pdf' | 'report' | 'markdown' | 'mermaid' | 'csv' | 'board' | 'comments' | 'vsdx' | 'svg' | 'png'

export const IMPORT_FORMATS: { id: ImportFormat; label: string; hint: string }[] = [
  { id: 'json', label: 'Process file (.raci.json)', hint: 'Exactly what this app saves' },
  { id: 'markdown', label: 'Markdown note (.md)', hint: 'A note with a Mermaid diagram and RACI table' },
  { id: 'mermaid', label: 'Mermaid flowchart (.mmd)', hint: 'Steps, links and subgraphs as lanes' },
  { id: 'csv', label: 'RACI table (.csv, .tsv)', hint: 'One step per row, one column per role. Pasted from Excel works too.' },
]

export interface ExportInfo {
  id: ExportFormat
  label: string
  ext: string
  mime: string
  description: string
  /** what this format cannot hold */
  loses: string
}

export const EXPORT_FORMATS: ExportInfo[] = [
  { id: 'json', label: 'Process file', ext: '.raci.json', mime: 'application/json', description: 'The complete process. Open it again here, keep it in git.', loses: 'Nothing is lost.' },
  { id: 'pdf', label: 'PDF to sign', ext: '.html', mime: 'text/html', description: 'The report with a last page for signatures: a line for each stakeholder and a fingerprint of this exact version. Save it as a PDF from the print window, then send it for e-signing.', loses: 'The ability to open it here again. If the process changes afterwards, export a new PDF: the fingerprint will differ.' },
  { id: 'report', label: 'Report page', ext: '.html', mime: 'text/html', description: 'The diagram, who does what and the step details as one page anyone can open, print or save as a PDF.', loses: 'The ability to open it here again. It is a page for reading.' },
  { id: 'markdown', label: 'Markdown note', ext: '.md', mime: 'text/markdown', description: 'A note with the diagram, RACI table and step details. For GitHub, Obsidian and wikis.', loses: 'Nothing when the hidden extras comment is kept.' },
  { id: 'mermaid', label: 'Mermaid flowchart', ext: '.mmd', mime: 'text/plain', description: 'The diagram as text that GitHub, Notion and Obsidian can draw.', loses: 'Roles, RACI, details and layout.' },
  { id: 'csv', label: 'RACI table', ext: '.csv', mime: 'text/csv', description: 'Steps by roles, for Excel or Google Sheets. Edit it there and import it back.', loses: 'Links and layout.' },
  { id: 'board', label: 'monday.com board (CSV)', ext: '.csv', mime: 'text/csv', description: 'One row per step with owners, groups and dependencies. In monday: Add items, Import from Excel/CSV. Works for Asana, Trello and Jira too, and can cover every process at once.', loses: 'Layout. Tools read columns as text, so check the mapping on first import.' },
  { id: 'comments', label: 'Comments (CSV)', ext: '.csv', mime: 'text/csv', description: 'Every review comment as a row: process, step, RACI or record, author, date and whether it is open. For tracking feedback in monday.', loses: 'Everything but the comments.' },
  { id: 'vsdx', label: 'Visio drawing', ext: '.vsdx', mime: 'application/vnd.ms-visio.drawing', description: 'Swimlanes, steps and connectors as a drawing Visio can open and edit. Each step carries who is involved and its details as Shape Data.', loses: 'Colours and the exact layout are simplified. New and not yet tried in Visio itself.' },
  { id: 'svg', label: 'Diagram picture (SVG)', ext: '.svg', mime: 'image/svg+xml', description: 'The swimlane diagram as a sharp picture for slides and documents.', loses: 'The RACI matrix.' },
  { id: 'png', label: 'Diagram picture (PNG)', ext: '.png', mime: 'image/png', description: 'The same picture as a PNG.', loses: 'The RACI matrix.' },
]

export interface ExportOptions { /** the processes a board or comments export covers; defaults to the one given */ files?: ProcessFile[]; resolved?: boolean; markdown?: MarkdownOptions; csv?: RaciCsvOptions; board?: BoardOptions; svg?: SvgOptions; report?: ReportOptions }

/** Text for the formats that are text (everything except the Visio drawing and the PNG picture). */
export function exportText(file: ProcessFile, format: Exclude<ExportFormat, 'png' | 'vsdx'>, opts: ExportOptions = {}): { text: string; warnings: string[] } {
  switch (format) {
    case 'json': return { text: serialize(file), warnings: [] }
    case 'report': return toReport(file, opts.report)
    case 'pdf': return toReport(file, { ...opts.report, signoff: true })
    case 'markdown': return toMarkdown(file, opts.markdown)
    case 'mermaid': return toMermaid(file)
    case 'csv': return toRaciCsv(file, opts.csv)
    case 'board': return opts.files && opts.files.length > 1 ? toBoardCsvAll(opts.files, opts.board) : toBoardCsv(file, opts.board)
    case 'comments': return toCommentsCsv(opts.files ?? [file], { delimiter: opts.board?.delimiter, resolved: opts.resolved })
    case 'svg': return { text: toSvg(file, opts.svg).text, warnings: [] }
  }
}

export function detectFormat(name: string, text: string): ImportFormat | null {
  const n = name.toLowerCase()
  if (/\.json$/.test(n)) return 'json'
  if (/\.(md|markdown)$/.test(n)) return 'markdown'
  if (/\.(mmd|mermaid)$/.test(n)) return 'mermaid'
  if (/\.(csv|tsv)$/.test(n)) return 'csv'
  const t = text.replace(/^\uFEFF/, '').trimStart()
  if (t.startsWith('{')) return 'json'
  const body = t.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, '').trimStart()
  if (/^(%%.*\r?\n\s*)*(flowchart|graph)\b/i.test(body)) return 'mermaid'
  if (body !== t || /```\s*mermaid/i.test(t) || /^#{1,6}\s/m.test(t)) return 'markdown'
  if (/[,;\t|]/.test(t.split(/\r?\n/)[0] ?? '')) return 'csv'
  return null
}

/** Reads text in any supported format into a process. Throws an Error with a readable message. */
export function importText(text: string, opts: { name?: string; format?: ImportFormat } = {}): ImportResult & { format: ImportFormat } {
  const file = opts.name ?? ''
  const base = file.replace(/^.*\//, '').replace(/\.(raci\.json|json|md|markdown|mmd|mermaid|csv|tsv|txt)$/i, '')
  const title = base ? base.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : undefined
  const format = opts.format ?? detectFormat(file, text)
  if (!format) throw new Error('Could not tell what kind of file this is. Choose the format yourself.')
  const result =
    format === 'json' ? { file: parseProcess(text), warnings: [] as string[] }
    : format === 'markdown' ? fromMarkdown(text, title)
    : format === 'mermaid' ? fromMermaid(text, title)
    : fromRaciCsv(text, title)
  return { ...result, format }
}

/** Updates an open process from a pasted or imported RACI table. */
export function mergeCsv(file: ProcessFile, text: string): ImportResult & { updated: number } {
  const t = readTable(parseCsv(text))
  if (!t.rows.length) throw new Error('No rows found. The first row should hold column headings.')
  const merged = mergeTable(file, t)
  return { ...merged, file: checkProcess(merged.file) }
}
