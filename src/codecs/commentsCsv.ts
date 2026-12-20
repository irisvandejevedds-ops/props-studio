// Every comment as a row, so review feedback can be imported into monday, Excel or any tracker.
import { allComments } from '../comments'
import type { ProcessFile } from '../types'
import { csvText, type ExportResult } from './csv'

export function toCommentsCsv(files: ProcessFile[], opts: { delimiter?: string; resolved?: boolean } = {}): ExportResult {
  const head = ['Name', 'Process', 'On', 'About', 'Author', 'Date', 'Status', 'Comment']
  const rows: string[][] = []
  for (const f of files) {
    for (const { target, label, comment } of allComments(f)) {
      if (comment.resolved && opts.resolved === false) continue
      const on = target.kind === 'process' ? 'Whole process' : target.kind === 'step' ? `Step: ${label}` : `Link: ${label}`
      const about = comment.about === 'raci' ? 'RACI' : comment.about === 'record' ? 'Record' : ''
      const first = comment.text.replace(/\s+/g, ' ').trim()
      rows.push([first.length > 70 ? `${first.slice(0, 67)}...` : first, f.name ?? f.id, on, about, comment.author, comment.at.slice(0, 10), comment.resolved ? 'Resolved' : 'Open', comment.text])
    }
  }
  const warnings = rows.length ? ['Comment text is in the last column. In monday, map Name to the item name and the rest to text or status columns.'] : ['There are no comments to export.']
  return { text: csvText([head, ...rows], opts.delimiter ?? ','), warnings }
}
