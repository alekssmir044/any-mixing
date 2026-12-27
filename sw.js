// The build substitutes an immutable, complete list of public files.
const PREFIX = 'any-mixing-shell-'
const VERSION = PREFIX + '6d1c9d79f80ca6b03b71'
const root = new URL(self.registration.scope).pathname
const FILES = new Set(["/assets/download.worker-RcfeuDXC.js","/assets/index-CZ86zYUc.js","/assets/index-DHMif0jP.css","/assets/mp3-BxzrsqzD.wasm","/assets/tab-capture.worker-BXO9aHfi.js","/bpm-worker.js","/icon.svg","/index.html","/licenses/LAME-COPYING.txt","/licenses/swc-helpers.txt","/licenses/wasm-media-encoders.txt","/licenses/zip.js-zip.js.txt","/stretch-worklet.js"].map(path => root + path.slice(1)))

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION)
    await cache.addAll([...FILES].map(path => new Request(path,{cache:'reload',credentials:'omit'})))
  })())
})
// Defer upgrades while an older tab is still using its worker chunks.
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(PREFIX) && key !== VERSION) await caches.delete(key)
    }
    await self.clients.claim()
  })())
})
self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || !url.pathname.startsWith(root)) return
  const key = url.pathname===root || url.pathname===root+'mix.html' ? root+'index.html' : url.pathname
  if (!FILES.has(key)) return
  event.respondWith((async () => {
    const cache = await caches.open(VERSION)
    const result = await cache.match(key)
    if (result) return result
    const response = await fetch(request)
    if (response.ok && response.type === 'basic') await cache.put(key,response.clone())
    return response
  })())
})
