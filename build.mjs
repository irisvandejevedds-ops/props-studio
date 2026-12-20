import { build } from 'esbuild'
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs'

mkdirSync('dist', { recursive: true })
await build({
  entryPoints: { app: 'src/main.tsx' },
  outdir: 'dist',
  bundle: true,
  minify: true,
  format: 'iife',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
})
copyFileSync('src/index.html', 'dist/index.html')
// The manifest and icons the page links to (the service worker only registers from the portable file).
for (const f of readdirSync('src/pwa')) copyFileSync(`src/pwa/${f}`, `dist/${f}`)
