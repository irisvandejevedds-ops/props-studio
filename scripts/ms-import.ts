// Brings a folder of Microsoft files into Props Studio process files (see src/codecs/msImport.ts).
//
//   node scripts/run.mjs scripts/ms-import.ts <source folder> <output folder>
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { importMs, type MsSource } from '../src/codecs/msImport'

const [srcDir, outDir] = process.argv.slice(2)
if (!srcDir || !outDir) throw new Error('usage: node scripts/run.mjs scripts/ms-import.ts <source folder> <output folder>')

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
const source = new Map<string, MsSource>(walk(srcDir).map((p) => [relative(srcDir, p).replace(/\\/g, '/'), { bytes: new Uint8Array(readFileSync(p)), modified: statSync(p).mtimeMs }]))
const { files, report } = await importMs(source, basename(srcDir))
for (const [path, data] of files) {
  const to = join(outDir, path)
  mkdirSync(dirname(to), { recursive: true })
  writeFileSync(to, data)
}
console.log(report)
console.log(`\nwritten to ${relative(process.cwd(), outDir) || outDir}`)
