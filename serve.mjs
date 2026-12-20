// A tiny local web server for the portable folder, so Edge or Chrome can install Props Studio as an app.
// Only listens on this computer (127.0.0.1). Run it with `node serve.mjs [port]` (the port is 8790 unless given) and open
// http://127.0.0.1:8790/props-studio.html. (The Windows launcher that used to start it is not in this repository.)
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), 'portable')
const port = Number(process.argv[2] ?? 8790)
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' }

createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
    if (path === '/') path = '/props-studio.html'
    const file = resolve(join(root, normalize(path)))
    if (!file.startsWith(root)) throw new Error('outside')
    const body = await readFile(file)
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' })
    res.end(body)
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('Not found')
  }
}).listen(port, '127.0.0.1', () => console.log(`Serving Props Studio on http://127.0.0.1:${port}/ - close this window to stop it.`))
