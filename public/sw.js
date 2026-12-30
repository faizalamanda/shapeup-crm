/* eslint-disable no-restricted-globals */
/**
 * ShapeUp CRM — Local-First App Shell Service Worker (Fase 0)
 *
 * Design guarantees:
 * 1. Zero deployment skew: Network-First for HTML & Next.js RSC with Navigation Preload
 *    so online users always receive fresh Vercel builds & middleware auth checks.
 * 2. Warm connection speed: Cache-First for immutable hashed `/_next/static/*`, icons,
 *    and manifest; Navigation Preload eliminates SW boot latency on warm online visits.
 * 3. Lie-Fi protection: 5s timeout fallback to cached page ONLY when a cached copy exists.
 * 4. Strict security & non-interference: NEVER intercepts or caches /api/*, /auth/*,
 *    /login, /register, /forgot-password, /reset-password, /platform-admin*, non-GET,
 *    Server Actions (Next-Action), cross-origin requests (Supabase), redirects, or non-200.
 * 5. Zero dead-end offline screen: Always falls back to cached page, `/offline`, or
 *    an inline interactive HTML fallback with working buttons.
 */

const CACHE_VERSION = 'v2'
const STATIC_CACHE = `shapeup-static-${CACHE_VERSION}`
const PAGE_CACHE = `shapeup-pages-${CACHE_VERSION}`
const RSC_CACHE = `shapeup-pages-rsc-${CACHE_VERSION}`
const MAX_PAGE_CACHE_ENTRIES = 60
const LIE_FI_TIMEOUT_MS = 5000

const PRECACHE_URLS = [
  '/offline',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
]

const EXCLUDED_PATH_PREFIXES = [
  '/api/',
  '/auth/',
  '/login',
  '/register',
  '/forgot-password',
  '/reset-password',
  '/platform-admin',
  '/billing',
  '/partner',
  '/sw.js',
]

function isExcludedPath(pathname) {
  return EXCLUDED_PATH_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix))
}

function isImmutableStaticAsset(pathname) {
  return (
    pathname.startsWith('/_next/static/') ||
    pathname === '/manifest.json' ||
    pathname === '/favicon.ico' ||
    pathname === '/icon.svg' ||
    pathname === '/icon-192.png' ||
    pathname === '/icon-512.png'
  )
}

function isCacheableResponse(response) {
  return Boolean(
    response &&
    response.ok &&
    response.status === 200 &&
    !response.redirected &&
    response.type === 'basic'
  )
}

function isHtmlResponse(response) {
  if (!isCacheableResponse(response)) return false
  const ct = (response.headers.get('content-type') || '').toLowerCase()
  return ct.includes('text/html')
}

function isRscResponse(response) {
  if (!isCacheableResponse(response)) return false
  const ct = (response.headers.get('content-type') || '').toLowerCase()
  return ct.includes('text/x-component')
}

function normalizePageCacheKey(url) {
  // Strip transient query params for document navigations so /pos?foo and /pos share the shell
  return new Request(`${url.origin}${url.pathname}`, { method: 'GET' })
}

async function trimCache(cacheName) {
  try {
    const cache = await caches.open(cacheName)
    const keys = await cache.keys()
    if (keys.length > MAX_PAGE_CACHE_ENTRIES) {
      const excess = keys.length - MAX_PAGE_CACHE_ENTRIES
      await Promise.all(keys.slice(0, excess).map((k) => cache.delete(k)))
    }
  } catch {
    // Ignore cache trim errors
  }
}

function buildEmergencyOfflineHtml() {
  return new Response(
    `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Mode Offline — ShapeUp CRM</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0F172A; color: #F8FAFC; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; }
    .card { width: 100%; max-width: 420px; background: #1E293B; border: 1px solid #334155; border-radius: 16px; padding: 28px 24px; text-align: center; }
    .badge { display: inline-block; background: #F59E0B; color: #0F172A; font-weight: 800; font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; padding: 4px 10px; border-radius: 999px; margin-bottom: 14px; }
    h1 { margin: 0 0 10px; font-size: 20px; font-weight: 800; }
    p { margin: 0 0 22px; font-size: 14px; line-height: 1.5; color: #CBD5E1; }
    .actions { display: flex; flex-direction: column; gap: 10px; }
    button, a { display: flex; align-items: center; justify-content: center; min-height: 46px; border-radius: 10px; font-size: 14px; font-weight: 700; text-decoration: none; cursor: pointer; border: none; padding: 0 16px; box-sizing: border-box; }
    .primary { background: #2563EB; color: #FFFFFF; }
    .pos { background: #059669; color: #FFFFFF; }
    .secondary { background: #334155; color: #F8FAFC; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">Mode Offline</div>
    <h1>Koneksi Internet Terputus</h1>
    <p>Halaman ini belum tersimpan di cache lokal perangkat. Anda tetap dapat membuka Kasir POS (data lokal) atau mencoba memuat ulang saat sinyal kembali.</p>
    <div class="actions">
      <button class="primary" onclick="window.location.reload()">Coba Muat Ulang</button>
      <a class="pos" href="/pos">Buka Kasir POS (Mode Offline)</a>
      <a class="secondary" href="/onboarding">Ke Halaman Utama</a>
      <button class="secondary" onclick="window.history.back()">Kembali</button>
    </div>
  </div>
</body>
</html>`,
    {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    }
  )
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(STATIC_CACHE)
        await Promise.allSettled(
          PRECACHE_URLS.map(async (url) => {
            try {
              const res = await fetch(url, { cache: 'reload' })
              if (isCacheableResponse(res)) {
                await cache.put(url, res)
              }
            } catch {
              // Ignore precache failures while installing on flaky network
            }
          })
        )
      } finally {
        await self.skipWaiting()
      }
    })()
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Enable Navigation Preload for 0ms SW boot overhead on warm online visits
      if (self.registration.navigationPreload) {
        try {
          await self.registration.navigationPreload.enable()
        } catch {
          // Ignore if unsupported
        }
      }

      // Clean obsolete cache versions
      const activeCaches = new Set([STATIC_CACHE, PAGE_CACHE, RSC_CACHE])
      const keys = await caches.keys()
      await Promise.all(
        keys
          .filter((key) => !activeCaches.has(key))
          .map((key) => caches.delete(key))
      )

      await self.clients.claim()
    })()
  )
})

self.addEventListener('message', (event) => {
  const data = event.data
  if (!data || typeof data !== 'object') return

  if (data.type === 'PREWARM_ROUTES' && Array.isArray(data.routes)) {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(PAGE_CACHE)
        for (const route of data.routes) {
          if (typeof route !== 'string' || !route.startsWith('/') || isExcludedPath(route)) continue
          try {
            const targetUrl = new URL(route, self.location.origin)
            const key = normalizePageCacheKey(targetUrl)
            const existing = await cache.match(key)
            if (existing) continue
            const res = await fetch(targetUrl.toString(), {
              credentials: 'same-origin',
              headers: { Accept: 'text/html' },
            })
            if (isHtmlResponse(res)) {
              await cache.put(key, res.clone())
            }
          } catch {
            // Silent fail on background pre-warm
          }
        }
        await trimCache(PAGE_CACHE)
      })()
    )
  }
})

async function handleStaticAsset(request) {
  const cache = await caches.open(STATIC_CACHE)
  const cached = await cache.match(request)
  if (cached) return cached

  const res = await fetch(request)
  if (isCacheableResponse(res)) {
    cache.put(request, res.clone()).catch(() => {})
  }
  return res
}

async function handleNavigation(event, url) {
  const pageCache = await caches.open(PAGE_CACHE)
  const cacheKey = normalizePageCacheKey(url)
  const cachedPage = await pageCache.match(cacheKey)

  const networkPromise = (async () => {
    let preloadRes
    try {
      preloadRes = await event.preloadResponse
    } catch {
      preloadRes = undefined
    }
    const res = preloadRes || (await fetch(event.request))
    if (isHtmlResponse(res)) {
      pageCache.put(cacheKey, res.clone()).then(() => trimCache(PAGE_CACHE)).catch(() => {})
    }
    return res
  })()

  // If we already have a cached copy, guard against Lie-Fi hangs with a 5s timeout
  if (cachedPage) {
    let timeoutId
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('SW_LIE_FI_TIMEOUT')), LIE_FI_TIMEOUT_MS)
    })

    try {
      const fresh = await Promise.race([networkPromise, timeoutPromise])
      clearTimeout(timeoutId)
      return fresh
    } catch {
      clearTimeout(timeoutId)
      // Keep networkPromise alive via waitUntil to refresh cache if it eventually succeeds
      event.waitUntil(networkPromise.catch(() => {}))
      return cachedPage
    }
  }

  // No cached copy yet: let network complete normally; fall back to /offline if offline
  try {
    return await networkPromise
  } catch {
    const staticCache = await caches.open(STATIC_CACHE)
    const offlinePage = (await staticCache.match('/offline')) || (await pageCache.match('/offline'))
    if (offlinePage) return offlinePage
    return buildEmergencyOfflineHtml()
  }
}

async function handleRscRequest(event) {
  const rscCache = await caches.open(RSC_CACHE)
  const cached = await rscCache.match(event.request)

  const networkPromise = fetch(event.request).then((res) => {
    if (isRscResponse(res)) {
      rscCache.put(event.request, res.clone()).then(() => trimCache(RSC_CACHE)).catch(() => {})
    }
    return res
  })

  if (cached) {
    let timeoutId
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('SW_RSC_TIMEOUT')), LIE_FI_TIMEOUT_MS)
    })
    try {
      const fresh = await Promise.race([networkPromise, timeoutPromise])
      clearTimeout(timeoutId)
      return fresh
    } catch {
      clearTimeout(timeoutId)
      event.waitUntil(networkPromise.catch(() => {}))
      return cached
    }
  }

  return networkPromise
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  if (request.headers.get('next-action')) return

  let url
  try {
    url = new URL(request.url)
  } catch {
    return
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return
  if (url.origin !== self.location.origin) return
  if (isExcludedPath(url.pathname)) return

  if (isImmutableStaticAsset(url.pathname)) {
    event.respondWith(handleStaticAsset(request))
    return
  }

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(event, url))
    return
  }

  const isRsc = request.headers.get('rsc') === '1' || url.searchParams.has('_rsc')
  if (isRsc) {
    event.respondWith(handleRscRequest(event))
  }
})
