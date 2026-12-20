// Runs a TypeScript script from this repo under node, bundling it with esbuild first so it can use src/ as it is.
//   node scripts/run.mjs scripts/ms-import.ts <args...>
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const [entry, ...args] = process.argv.slice(2)
if (!entry) throw new Error('usage: node scripts/run.mjs <script.ts> [args...]')
const outDir = fileURLToPath(new URL('../.script-build/', import.meta.url))
mkdirSync(outDir, { recursive: true })
const outfile = `${outDir}${basename(entry).replace(/\.ts$/, '')}.mjs`
await build({ entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'warning', loader: { '.json': 'json' } })
const run = spawnSync(process.execPath, [outfile, ...args], { stdio: 'inherit' })
process.exit(run.status ?? 1)
