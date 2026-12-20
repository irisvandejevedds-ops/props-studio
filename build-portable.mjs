// One self-contained HTML file: the page, its styles and the app together, so it opens by double-click.
// Run after `npm run build` (or just `npm run build:portable`).
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const html = readFileSync('dist/index.html', 'utf8')
const css = readFileSync('dist/app.css', 'utf8')
const js = readFileSync('dist/app.js', 'utf8')

// Keep the app's own text from ending or confusing the inline <script> and <style>.
const safeJs = js.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '\\x3C!--')
const safeCss = css.replace(/<\/(style)/gi, '<\\/$1')

// Replacement functions, not strings: the bundle contains "$&" and the like.
const out = html
  .replace('<link rel="stylesheet" href="app.css">', () => `<style>\n${safeCss}\n</style>`)
  .replace('<script src="app.js"></script>', () => `<script>\n${safeJs}\n</script>`)
if (!out.includes('<style>') || !out.includes('<script>\n')) throw new Error('src/index.html changed shape: update build-portable.mjs')

mkdirSync('portable', { recursive: true })
writeFileSync('portable/props-studio.html', out)
// The files that let Edge or Chrome install it as an app (only when it is served from http://127.0.0.1 or https).
for (const f of ['manifest.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png']) copyFileSync(`src/pwa/${f}`, `portable/${f}`)
console.log(`portable/props-studio.html  ${Math.round(out.length / 1024)} KB`)
