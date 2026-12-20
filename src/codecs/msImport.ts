import { withRefs } from '../refs'
// Brings a folder of Microsoft files into Props Studio process files. It touches no disk, so the app and
// scripts/ms-import.ts both use it.
//
// The source folder holds (names as in "product_onboarding_process_ms_copy"):
//   Process Map Review_00/*.vsdx     the process drawings, one per version, dated in the name
//   RACI Review_00/*.xlsx            the RACI workbooks, one per version, dated in the name
//   *Record Management*.xlsx         the register of documents and who may read or edit them
//   *Areas of Improvement*.docx      pain points, brought in as comments on the overview process
//   Templates/, Process Map_Signed Revision/   documents kept as records, copied unchanged
//
// The newest drawing and workbook become the live process files. Older versions become files under history/<date>/.
// Everything is described in import-report.md.
import { zipSync } from 'fflate'
import { checkProcess, parseProcess, serialize, slug, tidy, uniqueId } from '../model'
import type { Comment, ProcessFile, Role, Step } from '../types'
import { validate } from '../validate'
import { readDocx } from './docx'
import { buildMsProcesses, buildRaciOnly, type MsSet } from './msProcess'
import { parseRaciSheet, type RaciSheet } from './raciSheet'
import { gridOf, readXlsx, refOf } from './xlsx'

const dateOf = (name: string) => {
  const m = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(name)
  return m ? `${m[3]}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}` : undefined
}

// the names the live files take, by the drawing's page number
const NAMES: Record<string, { id: string; name: string }> = {
  '00': { id: 'product-operating-overview', name: 'Product Operating overview process' },
  '01': { id: 'product-onboarding', name: 'Product Onboarding process' },
  '02': { id: 'product-packaging', name: 'Product Packaging process' },
  '03': { id: 'aftersales-onboarding', name: 'Aftersales Onboarding process' },
}

export const ORIGINALS = 'originals.zip'
export interface MsSource { bytes: Uint8Array; modified: number }
export interface MsImported { files: Map<string, string | Uint8Array>; report: string }

/** A folder of Visio and Excel files this can bring in (paths relative to it, using "/"). */
export const isMsDrawingPath = (p: string) => /^Process Map Review_00\/[^/~]+\.vsdx$/i.test(p)

const sha = async (data: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource))].map((b) => b.toString(16).padStart(2, '0')).join('')

/** Brings the source folder in as process files. Returns every file to write; nothing is written here. */
export async function importMs(source: Map<string, MsSource>, sourceName: string, progress: (done: number, what: string) => Promise<void> | void = () => undefined): Promise<MsImported> {
const src = new Map([...source].filter(([p]) => !/(^|\/)(~\$|\.|desktop\.ini$)|\.raci\.json$/i.test(p)).sort(([a], [b]) => (a < b ? -1 : 1)))
const out = new Map<string, string | Uint8Array>()
const bytes = (p: string) => src.get(p)!.bytes
const inDir = (dir: string) => [...src.keys()].filter((p) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes('/')).map((p) => p.slice(dir.length + 1))
const atRoot = () => [...src.keys()].filter((p) => !p.includes('/'))
const report: string[] = []
const say = (line = '') => report.push(line)

// ---- find the sources ----

const drawingsDir = 'Process Map Review_00'
const raciDir = 'RACI Review_00'
const ls = (dir: string, ext: string) => inDir(dir).filter((n) => n.toLowerCase().endsWith(ext))
const drawings = ls(drawingsDir, '.vsdx').map((name) => ({ name, date: dateOf(name)! })).sort((a, b) => a.date.localeCompare(b.date))
const workbooks = ls(raciDir, '.xlsx').map((name) => ({ name, date: dateOf(name)! })).sort((a, b) => a.date.localeCompare(b.date))
if (!drawings.length) throw new Error(`No .vsdx drawings in ${drawingsDir}`)
const latestDrawing = drawings[drawings.length - 1]!
const latestWorkbook = workbooks[workbooks.length - 1]
say(`# Import report`)
say()
say(`Source: \`${sourceName}\`. Live version: drawing ${latestDrawing.name}${latestWorkbook ? `, workbook ${latestWorkbook.name}` : ''}.`)
say()

const sheetOf = (name: string): RaciSheet => parseRaciSheet(readXlsx(bytes(`${raciDir}/${name}`))[0]!)

/** Final ids, names and file names; the overview's links are pointed at the new ids. */
function finish(set: MsSet, source: Record<string, unknown>): { file: ProcessFile; fileName: string }[] {
  const codeOf = (f: ProcessFile) => /^(\d+)/.exec(String((f.metadata?.source as { drawingPage?: string } | undefined)?.drawingPage ?? ''))?.[1]
  const idFor = (f: ProcessFile, i: number) => {
    const code = codeOf(f)
    const fixed = code ? NAMES[code] : undefined
    return fixed ?? { id: f.id, name: f.name ?? f.id, ...(code ? {} : { code: String(i) }) }
  }
  const renamed = new Map<string, string>()
  const taken: string[] = []
  const out = set.files.map((f, i) => {
    const code = codeOf(f) ?? String(i).padStart(2, '0')
    const fixed = idFor(f, i)
    // two pages can carry the same number in an old drawing: the second keeps its own page name
    const clash = taken.includes(fixed.id)
    const page = String((f.metadata?.source as { drawingPage?: string } | undefined)?.drawingPage ?? '')
    const fin = clash ? { id: uniqueId(taken, slug(page.replace(/^\d+\s*/, '') || f.id, 'process')), name: page.replace(/^\d+\s*/, '').trim() || f.name } : fixed
    taken.push(fin.id)
    renamed.set(f.id, fin.id)
    return { file: { ...f, id: fin.id, name: fin.name, metadata: { ...(f.metadata ?? {}), source: { ...((f.metadata?.source as object) ?? {}), ...source } } } as ProcessFile, fileName: `${code}-${fin.id}.raci.json` }
  })
  for (const { file } of out) for (const n of file.nodes) if (n.subprocess && renamed.has(n.subprocess.process)) n.subprocess = { ...n.subprocess, process: renamed.get(n.subprocess.process)! }
  return out
}

function describe(out: { file: ProcessFile; fileName: string }[]) {
  for (const { file, fileName } of out) {
    const issues = validate(file)
    const types: Record<string, number> = {}
    for (const n of file.nodes) types[n.type] = (types[n.type] ?? 0) + 1
    say(`- \`${fileName}\`: ${file.nodes.length} steps (${Object.entries(types).map(([t, n]) => `${n} ${t}`).join(', ')}), ${file.edges.length} links, ${file.roles.length} roles, ${file.lanes?.length ?? 0} lanes, ${file.nodes.filter((n) => n.raci).length} with RACI. Problems panel: ${issues.length}.`)
  }
}

function save(dir: string, set: { file: ProcessFile; fileName: string }[]) {
  for (const { file, fileName } of set) out.set(dir + fileName, serialize(checkProcess(JSON.parse(serialize(file)))))
}

// ---- the live process files ----
await progress(0, 'Reading the latest drawing and workbook')
const liveSet = buildMsProcesses(bytes(`${drawingsDir}/${latestDrawing.name}`), latestWorkbook ? sheetOf(latestWorkbook.name) : undefined)
const live = finish(liveSet, { drawing: latestDrawing.name, ...(latestWorkbook ? { workbook: latestWorkbook.name } : {}), date: latestDrawing.date })
say(`## Live process files`)
say()
describe(live)
say()
if (liveSet.report.length) {
  say(`What did not line up between the drawing and the workbook:`)
  say()
  for (const r of liveSet.report) say(`- ${r}`)
  say()
}

// ---- the records register, templates and signed files ----

const people: Role[] = []
const roleFor = (name: string) => {
  const have = people.find((r) => r.name.toLowerCase() === name.toLowerCase())
  if (have) return have.id
  const id = uniqueId(people.map((r) => r.id), slug(name, 'role'))
  people.push({ id, name })
  return id
}
const names = (cell: string | undefined) => (cell ?? '').split(/\s*[,;]\s*/).map((s) => s.trim()).filter(Boolean).map(roleFor)

const records: Step[] = []

const registerName = atRoot().find((n) => /record management.*\.xlsx$/i.test(n))
let registerMeta: Record<string, unknown> | undefined
if (registerName) {
  const sheet = readXlsx(bytes(registerName))[0]!
  const grid = gridOf(sheet)
  registerMeta = { workbook: registerName, sheetName: sheet.name, header: grid[0] }
  const head = grid[0]!.map((h) => h.toLowerCase())
  const col = (re: RegExp) => head.findIndex((h) => re.test(h))
  const [cTitle, cResp, cLoc, cEdit, cRead] = [col(/title/), col(/responsible/), col(/location|platform/), col(/editor/), col(/read/)]
  grid.slice(1).forEach((row, i) => {
    const title = (row[cTitle] ?? '').trim()
    if (!title) return
    const location = (row[cLoc] ?? '').trim()
    const id = uniqueId(records.map((r) => r.id), `rec-${slug(title, 'record').slice(0, 40)}`)
    // who looks after a document is its R, like for any step; who may edit or only read it is its access
    const [R, editors, readers] = [names(row[cResp]), names(row[cEdit]), names(row[cRead])]
    records.push({
      id,
      type: 'document',
      label: title,
      ...(location ? { description: `Kept in: ${location}` } : {}),
      ...(R.length ? { raci: { R } } : {}),
      ...(editors.length || readers.length ? { access: { ...(editors.length ? { editors } : {}), ...(readers.length ? { readers } : {}) } } : {}),
      metadata: { kind: 'record', location, registerRow: i + 2 },
    })
  })
  say(`## Records register`)
  say()
  say(`- \`${registerName}\`: ${records.length} records, with who is responsible and who may edit or read each, now document steps in \`04-records-and-information.raci.json\`.`)
}

// documents that are kept, not converted: copied unchanged into records/, one record each
// (the copies go in short folders under short names, so that their paths stay within Windows' limit)
const kept: { dir: string; to: string; kind: string }[] = [
  { dir: 'Templates', to: 'Templates', kind: 'template' },
  { dir: 'Process Map_Signed Revision', to: 'Signed', kind: 'signed-revision' },
]
const taken = new Set<string>()
const shortName = (folder: string, name: string) => {
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot < 0 ? [name, ''] : [name.slice(0, dot), name.slice(dot)]
  for (let n = 1; ; n++) {
    const path = `records/${folder}/${stem.slice(0, 40).trim()}${n > 1 ? `-${n}` : ''}${ext}`
    if (!taken.has(path.toLowerCase())) return taken.add(path.toLowerCase()), path
  }
}
const copies: string[] = []
for (const k of kept) {
  for (const name of inDir(k.dir)) {
    const path = `${k.dir}/${name}`
    const data = bytes(path)
    const copy = shortName(k.to, name)
    out.set(copy, data)
    const label = name.replace(/\.[^.]+$/, '')
    records.push({
      id: uniqueId(records.map((r) => r.id), `file-${slug(label, 'file').slice(0, 40)}`),
      type: 'document',
      label,
      description: `${k.kind === 'template' ? 'Template' : 'Signed revision'} (${name.slice(name.lastIndexOf('.') + 1).toUpperCase()}), kept as it is.`,
      attachments: [{ id: 'a1', title: name, url: copy }],
      metadata: { kind: k.kind, source: path, sha256: await sha(data), bytes: data.length },
    })
    copies.push(path)
  }
}
if (copies.length) {
  say(`- ${copies.length} documents kept as they are under \`records/\` (copied byte for byte, with a checksum on each record): ${copies.map((c) => `\`${c}\``).join(', ')}.`)
  say()
}
if (records.length) {
  const file = tidy({
    schemaVersion: 1,
    id: 'records-and-information',
    name: 'Records and information management',
    description: 'Every document and record in the Product Operating process: who is responsible, who may edit and read it, and where it is kept. Templates and signed revisions link to their files under records/.',
    roles: people,
    nodes: records,
    edges: [],
    metadata: { source: { workbook: registerName }, register: registerMeta },
  })
  const column: string[] = []
  const depth: number[] = []
  for (const n of file.nodes) {
    const kind = String(n.metadata?.kind ?? '')
    if (!column.includes(kind)) column.push(kind)
    const c = column.indexOf(kind)
    depth[c] = (depth[c] ?? -1) + 1
    n.position = { x: c * 240, y: depth[c]! * 100 }
  }
  file.metadata = { ...(file.metadata ?? {}), refPrefix: '04' }
  out.set('04-records-and-information.raci.json', serialize(checkProcess(JSON.parse(serialize(file)))))
}

// ---- the areas of improvement, as comments on the overview ----

const aoiName = atRoot().find((n) => /areas of improvement.*\.docx$/i.test(n))
if (aoiName) {
  const blocks = readDocx(bytes(aoiName))
  const at = new Date(src.get(aoiName)!.modified).toISOString()
  const comments: Comment[] = []
  blocks.forEach((b, i) => {
    if (b.kind === 'p' && b.text.trim()) comments.push({ id: `aoi-${i + 1}`, author: 'Areas of Improvement', at, text: b.text.trim() })
  })
  const overview = live.find((l) => l.fileName.startsWith('00-'))
  if (overview) {
    overview.file.comments = [...(overview.file.comments ?? []), ...comments]
    overview.file.metadata = { ...(overview.file.metadata ?? {}), areasOfImprovement: { source: aoiName, blocks } }
  }
  say(`## Areas of improvement`)
  say()
  say(`- \`${aoiName}\`: ${comments.length} paragraphs became comments on the overview process. The document's own layout (headings, bullets, order) is kept in the overview's \`metadata.areasOfImprovement\`, so the Word file can be written again.`)
  say()
}
// the workbook's other sheets (the R/A/S/C/I legend) are kept as they are, cell by cell
if (latestWorkbook) {
  const meta = live.find((l) => l.fileName.startsWith('00-'))?.file.metadata?.raciSheet as Record<string, unknown> | undefined
  if (meta) meta.otherSheets = readXlsx(bytes(`${raciDir}/${latestWorkbook.name}`)).slice(1).map((s) => ({ name: s.name, cells: s.cells.map((c) => ({ cell: refOf(c.r, c.c), value: c.v })), ...(s.merges?.length ? { merges: s.merges } : {}) }))
}
save('', live)

// ---- older versions ----

say(`## History`)
say()
const versions = new Map<string, { drawing?: string; workbook?: string }>()
for (const d of drawings.slice(0, -1)) versions.set(d.date, { ...versions.get(d.date), drawing: d.name })
for (const w of workbooks.slice(0, -1)) versions.set(w.date, { ...versions.get(w.date), workbook: w.name })
const manifest: unknown[] = []
const dates = [...versions.keys()].sort()
for (const [at, date] of dates.entries()) {
  await progress(0.15 + (0.75 * at) / dates.length, `Older version ${at + 1} of ${dates.length} (${date})`)
  const v = versions.get(date)!
  const dir = `history/${date}/`
  try {
    const sheet = v.workbook ? sheetOf(v.workbook) : undefined
    const set = v.drawing ? buildMsProcesses(bytes(`${drawingsDir}/${v.drawing}`), sheet) : buildRaciOnly(sheet!)
    const out = finish(set, { ...(v.drawing ? { drawing: v.drawing } : {}), ...(v.workbook ? { workbook: v.workbook } : {}), date })
    save(dir, out)
    const kinds = v.drawing && v.workbook ? 'drawing and workbook' : v.drawing ? 'drawing only' : 'workbook only'
    say(`- **${date}** (${kinds}): ${out.map((o) => `${o.file.nodes.length} steps in ${o.fileName.replace('.raci.json', '')}`).join('; ')}.`)
    manifest.push({ date, ...v, files: out.map((o) => o.fileName), notes: set.report.length })
  } catch (e) {
    say(`- **${date}**: could not be imported (${(e as Error).message}).`)
    manifest.push({ date, ...v, error: (e as Error).message })
  }
}
out.set('history/versions.json', `${JSON.stringify(manifest, null, 2)}\n`)
say()
say(`Older versions are kept as separate process files by the same rules as the live ones; where a drawing and a workbook share a date they are joined, otherwise each stands alone.`)
const text = `${report.join('\n')}\n`
for (const [path, data] of out) if (path.endsWith('.raci.json')) out.set(path, serialize(withRefs(parseProcess(data as string))))
out.set('import-report.md', text)
await progress(0.92, 'Packing the originals')
// Every original is kept untouched: the export writes edits into copies of these, so nothing this app does not
// understand is lost. They go in one zip because their own folders and names can pass Windows' 260-character limit.
out.set(ORIGINALS, zipSync(Object.fromEntries([...src].map(([p, f]) => [p, f.bytes])), { level: 1 }))
return { files: out, report: report.join('\n') }
}
