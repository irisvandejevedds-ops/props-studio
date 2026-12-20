// Keeps a copy of the app so the installed window opens even when the little local server is not running.
// Each launch shows the saved copy at once and fetches a fresh one for the next launch.
const CACHE = 'props-studio-v1'
const PAGE = 'props-studio.html'
const FILES = [PAGE, 'manifest.webmanifest', 'icon-192.png', 'icon-512.png']

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()))
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)
  if (req.method !== 'GET' || url.origin !== self.location.origin) return
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const key = req.mode === 'navigate' ? PAGE : req
      const saved = await cache.match(key)
      const fresh = fetch(req).then((res) => {
        if (res.ok) cache.put(key, res.clone())
        return res
      })
      if (saved) {
        fresh.catch(() => {})
        return saved
      }
      return fresh
    }),
  )
})
