// GitHub Pages serves HTML with a ten-minute HTTP cache. Check the origin on
// every app navigation and reserve the installed snapshot for outages.
const PREFIX = 'any-mixing-shell-'
const VERSION = PREFIX + 'eb0666d6aa521691bcf6'
const build = VERSION.slice(PREFIX.length)
const root = new URL(self.registration.scope).pathname
const index = root + 'index.html'
const entries = new Set([root, index, root + 'start.html', root + 'mix.html'])
const files = new Set(["/assets/index-BpbNq1vb.css","/assets/index-Bx_nxNwd.js","/bpm-worker.js","/icon.svg","/index.html","/stretch-worklet.js"].map(path => root + path.slice(1)))
const snapshotURL = path => path.startsWith(root + 'assets/') ? path : path + '?v=' + build

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION)
    // addAll is atomic. Never switch to a partially downloaded release.
    await cache.addAll([...files].map(path => new Request(snapshotURL(path), {
      cache: 'no-store', credentials: 'omit'
    })))
    const page = await cache.match(snapshotURL(index))
    if (!(await page.text()).includes('data-version="' + build + '"')) {
      throw Error('Inconsistent Pages deployment')
    }
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // Change the controller without navigating or interrupting a playing deck.
    await self.clients.claim()
    for (const key of await caches.keys()) {
      if (key.startsWith(PREFIX) && key !== VERSION) await caches.delete(key)
    }
  })())
})

async function openMixer() {
  let response
  try {
    response = await fetch(index + '?open=' + Date.now(), {
      cache: 'no-store', credentials: 'omit', redirect: 'error'
    })
    if (response.ok && response.headers.get('Content-Type')?.includes('text/html')) return response
  } catch { /* Offline. The last fully installed build is still usable. */ }
  const cache = await caches.open(VERSION)
  return await cache.match(snapshotURL(index)) || response || Response.error()
}

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (request.mode === 'navigate' && entries.has(url.pathname)) {
    event.respondWith(openMixer())
    return
  }
  if (!files.has(url.pathname) || url.pathname === index) return
  // A new document can start before its service worker finishes installing.
  // Never give it the previous release's BPM worker or audio worklet.
  const requested = url.searchParams.get('v')
  if (requested && requested !== build) return
  event.respondWith((async () => {
    const cache = await caches.open(VERSION)
    return await cache.match(snapshotURL(url.pathname)) || fetch(request)
  })())
})
