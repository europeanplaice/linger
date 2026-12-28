import type { Env, Data } from '../../../_shared/session'
import { jsonResponse } from '../../../_shared/session'
import { isHolidayCountryCode } from '../../../../src/utils/holidays'

// Proxy + cache for public holidays. The browser calls this authenticated
// endpoint; the third-party API (Nager.Date) is only ever reached server-side.
// Results are immutable per (country, year), so we cache them in Cloudflare's
// Cache API (caches.default) for a long time and serve cache hits without
// touching the upstream or consuming KV quota.

const MIN_YEAR = 1975
const CACHE_TTL = 60 * 60 * 24 * 90 // 90 days
const UPSTREAM_FETCH_TIMEOUT_MS = 10_000

interface NagerHoliday {
  date: string
  localName: string
  name: string
  global: boolean
}

interface HolidayInfo {
  localName: string
  name: string
}

async function fetchWithRetry(url: string): Promise<Response> {
  const delays = [250, 500, 1000]
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS),
    })
    if (res.ok || res.status === 404) return res
    if ((res.status === 429 || res.status >= 500) && attempt < delays.length) {
      let delay = delays[attempt]
      const ra = res.headers.get('Retry-After')
      if (ra) { const s = parseFloat(ra); if (!isNaN(s)) delay = s * 1000 }
      await new Promise(r => setTimeout(r, delay * (1 + 0.2 * (Math.random() * 2 - 1))))
      continue
    }
    return res
  }
}

export const onRequestGet: PagesFunction<Env, string, Data> = async (context) => {
  const { session } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)

  // Validate inputs before touching the upstream (prevents proxy abuse / SSRF).
  const country = String(context.params.country ?? '').toUpperCase()
  const yearStr = String(context.params.year ?? '')
  const year = Number(yearStr)
  const maxYear = new Date().getFullYear() + 5

  if (!isHolidayCountryCode(country)) {
    return jsonResponse({ error: 'Unsupported country' }, 400)
  }
  if (!/^\d{4}$/.test(yearStr) || year < MIN_YEAR || year > maxYear) {
    return jsonResponse({ error: 'Invalid year' }, 400)
  }

  const cache = typeof caches !== 'undefined' && 'default' in caches
    ? (caches as unknown as { default: Cache }).default
    : null
  const cacheKey = new Request(`https://holidays-cache.internal/${country}/${year}`, { method: 'GET' })
  if (cache) {
    try {
      const cached = await cache.match(cacheKey)
      if (cached) return jsonResponse({ holidays: await cached.json() as Record<string, HolidayInfo> })
    } catch {
      console.error('holidays.ts: cache read failed')
    }
  }

  const holidays: Record<string, HolidayInfo> = {}
  try {
    const res = await fetchWithRetry(`https://date.nager.at/api/v3/PublicHolidays/${year}/${country}`)
    // 404 = country/year not covered; treat as "no holidays" and cache it.
    if (res.status !== 404) {
      // Not 502 — Cloudflare's edge silently replaces 502/503/504 with its own
      // branded error page, discarding this JSON body entirely.
      if (!res.ok) return jsonResponse({ error: 'Upstream error' }, 500)
      const data = await res.json() as NagerHoliday[]
      for (const h of data) {
        // Skip regional-only holidays so the calendar shows nationwide days only.
        if (h.global === false) continue
        if (!/^\d{4}-\d{2}-\d{2}$/.test(h.date)) continue
        holidays[h.date] = { localName: h.localName, name: h.name }
      }
    }
  } catch {
    console.error('holidays.ts: upstream fetch failed')
    return jsonResponse({ error: 'Upstream error' }, 500)
  }

  if (cache) {
    try {
      await cache.put(cacheKey, new Response(JSON.stringify(holidays), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${CACHE_TTL}, immutable`,
        },
      }))
    } catch {
      console.error('holidays.ts: cache write failed')
    }
  }

  return jsonResponse({ holidays })
}
