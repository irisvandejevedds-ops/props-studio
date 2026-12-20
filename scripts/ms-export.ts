// Writes a folder of Props Studio process files back out as the Microsoft files they came from.
//
//   node scripts/run.mjs scripts/ms-export.ts <process folder> <output folder> [<original folder>]
//
// The import keeps the original files in <process folder>/originals.zip. This copies every one of them, then writes only
// what has been edited since into the copies, so anything this app does not understand stays as it was. With nothing
// edited, the output is the originals byte for byte. export-report.md (in the process folder) lists what was written
// and compares every file with the original folder (the zip's contents unless another is named).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { unzipSync } from 'fflate'
import type { DocBlock } from '../src/codecs/docx'
import { toRaciWorkbook, toRegisterWorkbook } from '../src/codecs/msExport'
import { ORIGINALS } from '../src/codecs/msImport'
import { patchDocx, patchVsdx, patchXlsx, type Patched } from '../src/codecs/msPatch'
import { toVsdxSet } from '../src/codecs/vsdx'
import { parseProcess } from '../src/model'
import type { ProcessFile } from '../src/types'

const [procDir, outDir, origArg] = process.argv.slice(2)
if (!procDir || !outDir) throw new Error('usage: node scripts/run.mjs scripts/ms-export.ts <process folder> <output folder> [<original folder>]')
const archive = join(procDir, ORIGINALS)
if (!existsSync(archive)) throw new Error(`No ${ORIGINALS} in ${procDir}. Import the source folder again.`)
if ([procDir, origArg ?? procDir].some((d) => resolve(d) === resolve(outDir))) throw new Error('The output folder must be its own folder.')

const bytes = (p: string) => new Uint8Array(readFileSync(p))
const sha = (d: Uint8Array) => createHash('sha256').update(d).digest('hex')
const put = (path: string, data: Uint8Array | string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}
const walk = (dir: string, base = dir): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name), base) : [relative(base, join(dir, e.name)).replace(/\\/g, '/')])).sort() : []

/** The process files of a folder, in page order. */
function onlyStamped(was: Uint8Array, now: Uint8Array): boolean {
  let a, b
  try {
    a = unzipSync(was)
    b = unzipSync(now)
  } catch {
    return false // not an Office file, so any difference is a real one
  }
  const own = (p: string) => !/^(customXml\/|docProps\/custom\.xml$|\[Content_Types\]\.xml$|_rels\/\.rels$)/.test(p)
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(own).every((p) => !!a[p] && !!b[p] && Buffer.from(a[p]!).equals(b[p]!))
}

function load(dir: string) {
  const all = readdirSync(dir).filter((n) => /^\d\d-.*\.raci\.json$/.test(n)).sort()
  const read = (n: string) => parseProcess(readFileSync(join(dir, n), 'utf8'))
  const overviewName = all.find((f) => f.startsWith('00-'))
  if (!overviewName) throw new Error(`No 00- overview file in ${dir}.`)
  const recordsName = all.find((f) => f.startsWith('04-'))
  return { overview: read(overviewName), parts: all.filter((f) => /^0[1-3]-/.test(f)).map(read), records: recordsName ? read(recordsName) : undefined }
}

/** The Areas of Improvement document as the overview's comments now have it. */
function blocksOf(overview: ProcessFile): DocBlock[] | undefined {
  const aoi = overview.metadata?.areasOfImprovement as { blocks?: DocBlock[] } | undefined
  if (!aoi?.blocks) return undefined
  const comments = new Map((overview.comments ?? []).map((c) => [c.id, c]))
  const out = aoi.blocks.flatMap((b, i): DocBlock[] => {
    if (b.kind !== 'p' || !b.text.trim()) return [b]
    const c = comments.get(`aoi-${i + 1}`)
    return c ? [c.text === b.text.trim() ? b : { ...b, text: c.text }] : []
  })
  for (const c of overview.comments ?? []) if (c.author === 'Areas of Improvement' && !/^aoi-\d+$/.test(c.id)) out.push({ kind: 'p', text: c.text })
  return out
}

// ---- what the originals would give if nothing had been edited ----

const tmp = mkdtempSync(join(tmpdir(), 'ms-export-'))
const originals = join(tmp, 'originals')
for (const [path, data] of Object.entries(unzipSync(bytes(archive)))) {
  const to = resolve(originals, path)
  if (!to.startsWith(resolve(originals))) throw new Error(`${ORIGINALS} holds a path outside itself: ${path}`)
  put(to, data)
}
let before: ReturnType<typeof load>
try {
  execFileSync(process.execPath, ['scripts/run.mjs', 'scripts/ms-import.ts', originals, join(tmp, 'as-imported')], { stdio: ['ignore', 'ignore', 'inherit'] })
  before = load(join(tmp, 'as-imported'))
} finally {
  // the folder is our own, made just above
  process.on('exit', () => rmSync(tmp, { recursive: true, force: true }))
}
const after = load(procDir)

// ---- the originals, with the edits written in ----

const out = new Map<string, Uint8Array>(walk(originals).map((f) => [f, bytes(join(originals, f))]))
const changes: string[] = []
const warnings: string[] = []
const patch = (file: string | undefined, what: string, run: (original: Uint8Array) => Patched) => {
  const original = file === undefined ? undefined : out.get(file)
  if (file === undefined || !original) return void warnings.push(`There is no original ${what} to write into.`)
  const res = run(original)
  out.set(file, res.bytes)
  changes.push(...res.changes.map((c) => `${file}: ${c}`))
  warnings.push(...res.warnings)
}

const src = (after.overview.metadata?.source ?? {}) as { workbook?: string; drawing?: string }
const pages = (s: typeof after) => [s.overview, ...s.parts]
patch(src.drawing && `Process Map Review_00/${src.drawing}`, 'drawing', (o) => patchVsdx(o, pages(before), pages(after), toVsdxSet(pages(after)).bytes))

if (src.workbook) {
  const now = toRaciWorkbook(after.overview, after.parts)
  warnings.push(...now.warnings)
  patch(`RACI Review_00/${src.workbook}`, 'RACI workbook', (o) => patchXlsx(o, toRaciWorkbook(before.overview, before.parts).bytes, now.bytes))
}

if (after.records && before.records) {
  const register = (before.records.metadata?.register as { workbook?: string } | undefined)?.workbook
  if (register) patch(register, 'records register', (o) => patchXlsx(o, toRegisterWorkbook(before.records!).bytes, toRegisterWorkbook(after.records!).bytes))
  // documents kept as records: the copy under records/ is the current one, unless all that changed in it is what
  // OneDrive and SharePoint stamp into Office files by themselves (library metadata)
  for (const n of after.records.nodes) {
    const source = (n.metadata as { source?: string } | undefined)?.source
    const kept = n.attachments?.[0]?.url
    if (!source || !kept || !existsSync(join(procDir, kept))) continue
    const current = bytes(join(procDir, kept))
    const was = out.get(source)
    if (!was || sha(was) !== sha(current)) changes.push(`${source}: replaced with the copy under records/`)
    if (was && onlyStamped(was, current)) {
      changes.pop()
      continue
    }
    out.set(source, current)
  }
}

const aoi = (before.overview.metadata?.areasOfImprovement as { source?: string } | undefined)?.source
if (aoi) patch(aoi, 'Areas of Improvement document', (o) => patchDocx(o, blocksOf(before.overview) ?? [], blocksOf(after.overview) ?? []))

for (const [file, data] of out) put(join(outDir, file), data)

// ---- report and diff ----

const lines = ['# Export report', '', `Written ${out.size} files to \`${outDir}\`.`, '']
const say = (s = '') => lines.push(s)
say(`## Edits written (${changes.length})`)
say()
if (!changes.length) say('None: every file is a copy of its original.')
for (const c of changes) say(`- ${c}`)
if (warnings.length) {
  say()
  say('## Could not be written back')
  say()
  for (const w of warnings) say(`- ${w}`)
}

const ref = origArg ?? originals
const theirs = walk(ref)
const ours = walk(outDir)
const same = theirs.filter((f) => ours.includes(f) && sha(bytes(join(ref, f))) === sha(bytes(join(outDir, f))))
say()
say(`## Diff against \`${ref.split(/[\\/]/).pop()}\``)
say()
say(`**${same.length} of ${theirs.length} files are identical byte for byte (SHA-256).**`)
for (const f of theirs.filter((x) => !same.includes(x))) {
  if (!ours.includes(f)) {
    say(`- missing: ${f}`)
    continue
  }
  let detail = ''
  if (/\.(xlsx|docx|vsdx)$/i.test(f)) {
    const a = unzipSync(bytes(join(ref, f)))
    const b = unzipSync(bytes(join(outDir, f)))
    const differ = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((p) => !a[p] || !b[p] || sha(a[p]!) !== sha(b[p]!))
    detail = `: ${differ.length} of ${Object.keys(a).length} parts differ (${differ.join(', ') || 'only the packaging'})`
  }
  say(`- differs: ${f}${detail}`)
}
for (const f of ours.filter((x) => !theirs.includes(x))) say(`- only in the output: ${f}`)
put(join(procDir, 'export-report.md'), `${lines.join('\n')}\n`)
console.log(lines.join('\n'))
