const SERVICE_WORKER_VERSION = '__HAFA_CODE_SW_VERSION__'
const CACHE_PREFIX = 'hafa-code-shell'
const CACHE_NAME = `${CACHE_PREFIX}-${SERVICE_WORKER_VERSION}`
const APP_SHELL = __HAFA_CODE_APP_SHELL__
// Each is saved on its own: a missing picture must not stop an install or an update.
const PICTURES = __HAFA_CODE_OFFLINE_PICTURES__

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => Promise.all([
      cache.addAll(APP_SHELL),
      Promise.allSettled(PICTURES.map((picture) => cache.add(picture))),
    ]))
  )
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys
        .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
        .map((key) => caches.delete(key))
    ))
  )
  self.clients.claim()
})

function shouldHandleRequest(request, url) {
  if (request.method !== 'GET') return false
  if (url.origin !== self.location.origin) return false
  if (url.pathname.startsWith('/api/')) return false
  if (url.pathname.startsWith('/@')) return false
  if (url.pathname.startsWith('/src/')) return false
  if (url.pathname.startsWith('/node_modules/')) return false
  // The page checks and saves the 18 MB Java compiler itself (src/workers/javaCompiler.ts). A copy
  // here could be a damaged one, and a request for a new one would never reach the server.
  if (url.pathname.endsWith('.jar')) return false
  // The privacy and license pages are not the workspace, which every other page load is saved as.
  if (url.pathname.startsWith('/licenses/') || url.pathname.startsWith('/privacy')) return false
  // The Rust Lab is a separate cross-origin-isolated page with its own toolchain cache.
  if (url.pathname.startsWith('/labs/')) return false
  if (url.pathname.startsWith('/assets/rust-toolchain/')) return false
  return true
}

async function cacheResponse(key, response) {
  if (!response.ok) return

  const copy = response.clone()
  const cache = await caches.open(CACHE_NAME)
  await cache.put(key, copy)
}

self.addEventListener('fetch', (event) => {
  const { request } = event

  const url = new URL(request.url)
  if (!shouldHandleRequest(request, url)) return

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(async (response) => {
          await cacheResponse('/', response)
          return response
        })
        .catch(() => caches.match('/'))
    )
    return
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached

      return fetch(request).then((response) => {
        event.waitUntil(cacheResponse(request, response))
        return response
      })
    })
  )
})
