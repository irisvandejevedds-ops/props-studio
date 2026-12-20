// A standalone web page of the process: the diagram, who does what, and the step details.
// It has no scripts and loads nothing, so it opens anywhere, prints well and can be mailed or kept in a wiki.
import { flowOrder, serialize } from '../model'
import { LETTERS, hasRaci, type Letter, type ProcessFile, type Role, type Step } from '../types'
import type { ExportResult } from './csv'
import { toSvg } from './svg'

export interface ReportOptions {
  /** for each role, the steps it takes part in */
  byRole?: boolean
  /** a table of every step: lane, description, time limit and notes */
  details?: boolean
  /** shown under the title, for example 2026-12-14 */
  date?: string
  /** end with an approval page: one signature line per stakeholder */
  signoff?: boolean
  /** who signs: the accountable roles, or every role that takes part */
  signers?: 'accountable' | 'all'
  /** name the signers yourself; when given, these are the signature lines and `signers` is not used */
  people?: Signer[]
}

export interface Signer { title: string; name: string }

/** A short fingerprint of the process, so a signed copy can be matched to the exact version that was approved. */
export function fingerprint(file: ProcessFile): string {
  const s = serialize(file)
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return ((h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')).toUpperCase()
}

/** The roles that would sign, before anyone edits the list. */
export function signingRoles(file: ProcessFile, who: 'accountable' | 'all'): Signer[] {
  const steps = flowOrder(file).filter(hasRaci)
  return file.roles
    .filter((r) => steps.some((s) => (who === 'all' ? ORDER : (['A'] as Letter[])).some((l) => s.raci?.[l]?.includes(r.id))))
    .map((r) => ({ title: r.name, name: '' }))
}

function signoff(file: ProcessFile, who: 'accountable' | 'all', date?: string, people?: Signer[]): string {
  const department = new Map(file.roles.map((r) => [r.name, r.department]))
  const signers = people ?? signingRoles(file, who)
  const rows = signers.length
    ? signers.map((p) => `<tr><th scope="row">${esc(p.title)}${department.get(p.title) ? `<small>${esc(department.get(p.title))}</small>` : ''}</th><td>${esc(p.name)}</td><td></td><td></td></tr>`).join('\n')
    : '<tr><th scope="row">&nbsp;</th><td></td><td></td><td></td></tr>'
  return `<section class="signoff">
<h2>Approval</h2>
<p>By signing, each stakeholder confirms that they have read <b>${esc(file.name || file.id)}</b> and accept the responsibilities shown for their role.</p>
<p class="meta">Version fingerprint <b>${fingerprint(file)}</b>${date ? ` · prepared ${esc(date)}` : ''}. Any later change to the process changes this fingerprint.</p>
<table class="sign"><thead><tr><th scope="col">Role</th><th scope="col">Name (printed)</th><th scope="col">Signature</th><th scope="col">Date</th></tr></thead><tbody>
${rows}
</tbody></table>
</section>`
}

const NAMES: Record<Letter, string> = { R: 'Responsible', A: 'Accountable', C: 'Consulted', I: 'Informed' }
const ORDER: Letter[] = ['R', 'A', 'C', 'I']

const esc = (s: string | undefined) => (s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
/** text with line breaks kept, for notes and descriptions */
const para = (s: string | undefined) => esc(s).replace(/\r?\n/g, '<br>')
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

const CSS = `
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#17212b;font:15px/1.55 "IBM Plex Sans","Segoe UI",system-ui,Helvetica,Arial,sans-serif}
main{max-width:1120px;margin:0 auto;padding:36px 24px 64px}
h1{font-size:28px;line-height:1.2;margin:0}
h2{font-size:18px;margin:36px 0 12px;padding-top:14px;border-top:1px solid #d6dde3}
h3{font-size:15px;margin:0 0 4px}
h3 small{font-weight:400;color:#576573;margin-left:6px}
.lead{margin:6px 0 0;color:#3b4754;max-width:70ch}
.meta{margin:10px 0 0;color:#576573;font-size:13px}
.scroll{overflow-x:auto;border:1px solid #d6dde3;border-radius:8px}
.map svg{display:block;max-width:100%;height:auto}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{padding:7px 10px;text-align:left;vertical-align:top;border-bottom:1px solid #e3e8ed}
thead th{background:#f1f4f7;font-weight:600;border-bottom:1px solid #d6dde3}
thead th small{display:block;font-weight:400;color:#576573}
tbody tr:last-child th,tbody tr:last-child td{border-bottom:0}
tbody th{font-weight:500}
tbody th small{display:block;font-weight:400;color:#576573}
td.c{text-align:center;white-space:nowrap}
.l{display:inline-block;min-width:1.6em;padding:0 5px;border-radius:5px;font-weight:700;text-align:center}
.l+.l{margin-left:3px}
.l.R{background:#dbe8fb;color:#0b3d91}
.l.A{background:#fdebd0;color:#7a3e00}
.l.C{background:#ece3f7;color:#4b2a85}
.l.I{background:#e8edf1;color:#3b4754}
.legend{margin:10px 0 0;color:#576573;font-size:13px}
.legend .l{margin-right:4px}
.roles{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px}
.roles article{border:1px solid #d6dde3;border-radius:8px;padding:12px 14px}
.roles dl{margin:6px 0 0;display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:14px}
.roles dt{color:#576573}
.roles dd{margin:0}
.none{color:#576573;font-size:14px;margin:6px 0 0}
.empty{color:#576573}
table.sign th,table.sign td{padding:22px 10px 8px}table.sign td{border-bottom:1px solid #17212b;width:22%}table.sign thead th{padding:7px 10px}
.signoff{margin-top:36px}
@media print{
.signoff{break-before:page;break-inside:avoid}
body{font-size:12px}
main{max-width:none;padding:0}
h2{break-after:avoid}
.scroll{overflow:visible}
tr,.roles article{break-inside:avoid}
@page{margin:14mm}
}
`.trim()

function raciTable(file: ProcessFile, steps: Step[], laneName: (s: Step) => string | undefined): string {
  const roles = file.roles
  const head = roles.map((r) => `<th scope="col">${esc(r.name)}${r.department ? `<small>${esc(r.department)}</small>` : ''}</th>`).join('')
  const body = steps
    .map((s) => {
      const lane = laneName(s)
      const cells = roles
        .map((r) => {
          const on = ORDER.filter((l) => s.raci?.[l]?.includes(r.id))
          return `<td class="c">${on.map((l) => `<span class="l ${l}" title="${NAMES[l]}">${l}</span>`).join('')}</td>`
        })
        .join('')
      return `<tr><th scope="row">${esc(s.label || s.id)}${lane ? `<small>${esc(lane)}</small>` : ''}</th>${cells}</tr>`
    })
    .join('\n')
  return `<div class="scroll"><table aria-label="Who is involved in each step"><thead><tr><th scope="col">Step</th>${head}</tr></thead><tbody>\n${body}\n</tbody></table></div>
<p class="legend">${ORDER.map((l) => `<span class="l ${l}">${l}</span> ${NAMES[l]}`).join(' &nbsp; ')}</p>`
}

function byRole(file: ProcessFile, steps: Step[]): string {
  const cards = file.roles.map((r: Role) => {
    const rows = ORDER.map((l) => ({ l, names: steps.filter((s) => s.raci?.[l]?.includes(r.id)).map((s) => s.label || s.id) })).filter((x) => x.names.length)
    const inner = rows.length
      ? `<dl>${rows.map((x) => `<dt>${NAMES[x.l]}</dt><dd>${x.names.map(esc).join(', ')}</dd>`).join('')}</dl>`
      : '<p class="none">Not involved in any step.</p>'
    return `<article><h3>${esc(r.name)}${r.department ? `<small>${esc(r.department)}</small>` : ''}</h3>${inner}</article>`
  })
  return `<div class="roles">\n${cards.join('\n')}\n</div>`
}

function details(file: ProcessFile, laneName: (s: Step) => string | undefined): string {
  const steps = flowOrder(file)
  const lanes = !!file.lanes?.length
  const some = (get: (s: Step) => string | undefined) => steps.some((s) => !!get(s)?.trim())
  const cols: { head: string; cell: (s: Step) => string }[] = [
    { head: 'Step', cell: (s) => `<b>${esc(s.label || s.id)}</b>` },
    { head: 'Kind', cell: (s) => esc(s.type.startsWith('x-') ? s.type.slice(2) : s.type) },
  ]
  if (lanes) cols.push({ head: 'Lane', cell: (s) => esc(laneName(s)) })
  if (some((s) => s.description)) cols.push({ head: 'Description', cell: (s) => para(s.description) })
  if (some((s) => s.sla)) cols.push({ head: 'Time limit', cell: (s) => esc(s.sla) })
  if (some((s) => s.notes)) cols.push({ head: 'Notes', cell: (s) => para(s.notes) })
  const head = cols.map((c) => `<th scope="col">${c.head}</th>`).join('')
  const rows = steps.map((s) => `<tr>${cols.map((c) => `<td>${c.cell(s)}</td>`).join('')}</tr>`).join('\n')
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>\n${rows}\n</tbody></table></div>`
}

export function toReport(file: ProcessFile, opts: ReportOptions = {}): ExportResult {
  const name = file.name || file.id
  const laneName = (s: Step) => file.lanes?.find((l) => l.id === s.lane)?.name
  const steps = flowOrder(file).filter(hasRaci)
  const svg = toSvg(file, { theme: 'light' })
  const wide = svg.width > 1000
  const facts = [count(file.nodes.length, 'step'), count(file.roles.length, 'role'), ...(file.lanes?.length ? [count(file.lanes.length, 'lane')] : [])]
  if (opts.date) facts.push(`exported ${opts.date}`)

  const parts: string[] = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">',
    `<title>${esc(name)}</title>`,
    `<style>\n${CSS}${wide ? '\n@media print{@page{size:landscape}}' : ''}\n</style>`,
    '</head>',
    '<body>',
    '<main>',
    `<h1>${esc(file.title || name)}</h1>`,
  ]
  if (file.description) parts.push(`<p class="lead">${para(file.description)}</p>`)
  parts.push(`<p class="meta">${facts.join(' · ')}</p>`)

  parts.push('<h2>Process map</h2>')
  parts.push(file.nodes.length ? `<div class="scroll map">${svg.text.trim()}</div>` : '<p class="empty">No steps yet.</p>')

  parts.push('<h2>Who does what</h2>')
  parts.push(steps.length && file.roles.length ? raciTable(file, steps, laneName) : '<p class="empty">No roles or assignments yet.</p>')

  if (opts.byRole !== false && file.roles.length && steps.length) {
    parts.push('<h2>By role</h2>')
    parts.push(byRole(file, steps))
  }
  if (opts.details !== false && file.nodes.length) {
    parts.push('<h2>Steps</h2>')
    parts.push(details(file, laneName))
  }
  if (opts.signoff) parts.push(signoff(file, opts.signers ?? 'accountable', opts.date, opts.people))
  parts.push('</main>', '</body>', '</html>', '')
  return { text: parts.join('\n'), warnings: [] }
}
