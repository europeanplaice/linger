import type { Env } from '../_shared/session'
import { jsonResponse } from '../_shared/session'
import { applyRiscEvent } from '../_shared/authStore'

const GOOGLE_ISSUER = 'https://accounts.google.com'
const GOOGLE_RISC_JWKS_URL = 'https://accounts.google.com/o/oauth2/risc/jwks'
const MAX_SET_BODY_BYTES = 64 * 1024
const JWKS_FETCH_TIMEOUT_MS = 10_000

const HANDLED_EVENT_TYPES = new Set<string>([
  'https://schemas.openid.net/secevent/risc/event-type/sessions-revoked',
  'https://schemas.openid.net/secevent/oauth/event-type/tokens-revoked',  // oauth namespace, not risc
  'https://schemas.openid.net/secevent/risc/event-type/account-disabled',
  'https://schemas.openid.net/secevent/risc/event-type/account-credential-change-required',
])

const MAX_SET_AGE_SEC = 3600

interface JwtHeader {
  alg: string
  kid?: string
  typ?: string
}

interface SetEventPayload {
  subject?: {
    subject_type?: string
    iss?: string
    sub?: string
    email?: string
  }
  hint_identifier?: string
}

interface SetClaims {
  iss: string
  aud: string | string[]
  iat: number
  exp?: number
  jti: string
  events: Record<string, SetEventPayload>
}

interface JwkKey {
  kty: string
  kid: string
  n: string
  e: string
}

function base64UrlToUint8Array(input: string): Uint8Array<ArrayBuffer> {
  const pad = input.length % 4 === 0 ? '' : '='.repeat(4 - (input.length % 4))
  const base64 = (input + pad).replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function base64UrlDecodeToString(input: string): string {
  return new TextDecoder().decode(base64UrlToUint8Array(input))
}

const JWKS_CACHE_TTL_SEC = 3600
const JWKS_FORCE_REFRESH_COOLDOWN_MS = 60_000
const JWKS_MAX_FORCE_REFRESHES_PER_WINDOW = 4
const JWKS_COOLDOWN_KEY = 'https://jwks-cooldown.internal/google-risc'
const JWKS_MISSING_KID_PREFIX = 'https://jwks-missing-kid.internal/google-risc/'

async function kidCacheKey(kid: string): Promise<Request> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(kid))
  const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
  return new Request(`${JWKS_MISSING_KID_PREFIX}${hex}`)
}

async function isKidNegativelyCached(cache: Cache, kid: string): Promise<boolean> {
  try {
    return Boolean(await cache.match(await kidCacheKey(kid)))
  } catch {
    return false
  }
}

async function markKidMissing(cache: Cache, kid: string): Promise<void> {
  try {
    await cache.put(
      await kidCacheKey(kid),
      new Response('1', { headers: { 'Cache-Control': `public, max-age=${JWKS_FORCE_REFRESH_COOLDOWN_MS / 1000}` } }),
    )
  } catch { /* Ignore negative cache write failure. */ }
}

async function shouldAllowForceRefresh(cache: Cache): Promise<boolean> {
  const now = Date.now()
  let count = 0
  let windowStart = now
  try {
    const cached = await cache.match(new Request(JWKS_COOLDOWN_KEY))
    if (cached) {
      const data = await cached.json() as { forceRefreshedAt?: unknown; count?: unknown } | null
      if (typeof data?.forceRefreshedAt === 'number' && now - data.forceRefreshedAt < JWKS_FORCE_REFRESH_COOLDOWN_MS) {
        windowStart = data.forceRefreshedAt
        count = typeof data.count === 'number' && Number.isFinite(data.count) && data.count > 0 ? data.count : 1
        if (count >= JWKS_MAX_FORCE_REFRESHES_PER_WINDOW) {
          return false
        }
      }
    }
  } catch { /* Proceed if cooldown cache read fails. */ }
  try {
    await cache.put(
      new Request(JWKS_COOLDOWN_KEY),
      new Response(JSON.stringify({ forceRefreshedAt: windowStart, count: count + 1 }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
      }),
    )
  } catch { /* Ignore cooldown cache write failure. */ }
  return true
}

class RiscTransientError extends Error {}

async function fetchJwks(forceRefresh = false, missingKid?: string): Promise<JwkKey[]> {
  const cacheKey = new Request(GOOGLE_RISC_JWKS_URL)
  const cache = await caches.open('risc-jwks')

  if (!forceRefresh) {
    const cached = await cache.match(cacheKey)
    if (cached) {
      const json = await cached.json().catch(() => null) as { keys?: unknown } | null
      if (Array.isArray(json?.keys)) return json.keys as JwkKey[]
    }
  } else {
    if (missingKid && await isKidNegativelyCached(cache, missingKid)) {
      return []
    }
    if (!await shouldAllowForceRefresh(cache)) {
      throw new RiscTransientError('JWKS force refresh cooldown active')
    }
  }

  let resp: Response
  try {
    resp = await fetch(GOOGLE_RISC_JWKS_URL, {
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    })
  } catch {
    throw new RiscTransientError('JWKS fetch unavailable')
  }
  if (!resp.ok) {
    if (resp.status === 429 || resp.status >= 500) {
      throw new RiscTransientError(`JWKS fetch failed: ${resp.status}`)
    }
    throw new Error(`JWKS fetch failed: ${resp.status}`)
  }
  let json: { keys?: unknown }
  try {
    json = await resp.json() as { keys?: unknown }
  } catch {
    throw new RiscTransientError('JWKS response invalid')
  }
  if (!Array.isArray(json?.keys)) throw new RiscTransientError('JWKS response invalid')
  const keys = json.keys as JwkKey[]

  try {
    await cache.put(cacheKey, new Response(JSON.stringify({ keys }), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=${JWKS_CACHE_TTL_SEC}`,
      },
    }))
  } catch { /* Ignore JWKS cache write failure. */ }

  if (forceRefresh && missingKid && !keys.some(k => k.kid === missingKid)) {
    await markKidMissing(cache, missingKid)
  }

  return keys
}

async function verifyJwt(token: string, clientId: string): Promise<SetClaims> {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('Malformed JWT')
  const [headerB64, payloadB64, signatureB64] = parts

  let header: JwtHeader
  let claims: SetClaims
  try {
    header = JSON.parse(base64UrlDecodeToString(headerB64)) as JwtHeader
    claims = JSON.parse(base64UrlDecodeToString(payloadB64)) as SetClaims
  } catch {
    throw new Error('Invalid JWT encoding')
  }

  if (header.typ?.toLowerCase() !== 'secevent+jwt') throw new Error('Invalid typ')
  if (header.alg !== 'RS256') throw new Error('Unsupported alg')
  if (!header.kid) throw new Error('Missing kid')

  let keys = await fetchJwks()
  let jwk = keys.find(k => k.kid === header.kid)
  if (!jwk) {
    // kid not in cache — Google may have rotated keys, force refresh once
    // (protected by per-kid negative cache and bounded refresh budget)
    try {
      keys = await fetchJwks(true, header.kid)
      jwk = keys.find(k => k.kid === header.kid)
    } catch (error) {
      if (error instanceof RiscTransientError) throw error
      jwk = undefined
    }
  }
  if (!jwk) throw new Error('No matching JWK for kid')

  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  )

  const valid = await crypto.subtle.verify(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    base64UrlToUint8Array(signatureB64),
    new TextEncoder().encode(`${headerB64}.${payloadB64}`),
  )
  if (!valid) throw new Error('Signature verification failed')

  if (claims.iss !== GOOGLE_ISSUER) throw new Error('Invalid iss')

  const audValid = Array.isArray(claims.aud)
    ? claims.aud.includes(clientId)
    : claims.aud === clientId
  if (!audValid) throw new Error('Invalid aud')

  const nowSec = Math.floor(Date.now() / 1000)

  if (typeof claims.iat !== 'number') throw new Error('Missing iat')
  if (claims.iat > nowSec + 60) throw new Error('iat is in the future')
  if (nowSec - claims.iat > MAX_SET_AGE_SEC) throw new Error('SET is too old')

  if (typeof claims.exp === 'number' && claims.exp <= nowSec) {
    throw new Error('Token expired')
  }

  if (typeof claims.jti !== 'string' || !claims.jti.trim() || claims.jti.length > 512) {
    throw new Error('Missing jti')
  }

  if (!claims.events || typeof claims.events !== 'object') throw new Error('Missing events')

  return claims
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get('Content-Length') ?? 0)
  if (Number.isFinite(declared) && declared > maxBytes) return null
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes).trim()
}

function extractEmail(payload: SetEventPayload): string | null {
  const raw = payload?.subject?.email || payload?.hint_identifier
  return typeof raw === 'string' ? raw.trim().toLowerCase() : null
}

function extractSub(payload: SetEventPayload): string | null {
  const sub = payload?.subject?.sub
  return typeof sub === 'string' ? sub.trim() || null : null
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env } = context
  const body = await readBoundedText(request, MAX_SET_BODY_BYTES)
  if (body === null) return jsonResponse({ error: 'Request too large' }, 413)
  if (!body) return jsonResponse({ error: 'Empty request body' }, 400)

  const retry = () => jsonResponse({ error: 'Session revocation temporarily unavailable' }, 503, { 'Retry-After': '1' })
  let claims: SetClaims
  try {
    claims = await verifyJwt(body, env.GOOGLE_CLIENT_ID)
  } catch (error) {
    if (error instanceof RiscTransientError) {
      console.error('RISC JWKS temporarily unavailable')
      return retry()
    }
    console.error('RISC SET verification failed')
    return jsonResponse({ error: 'invalid SET' }, 400)
  }
  const subjects: string[] = []
  let handled = 0
  for (const [eventType, payload] of Object.entries(claims.events)) {
    if (!HANDLED_EVENT_TYPES.has(eventType)) continue
    handled++
    const sub = extractSub(payload)
    if (sub) subjects.push(sub)
    else if (extractEmail(payload)) {
      console.error('RISC: subject identifier required for session revocation')
      return retry()
    }
  }

  if (!subjects.length) return jsonResponse({ ok: true, handled, revoked: 0 }, 202)
  try {
    const expiresAt = (claims.iat + MAX_SET_AGE_SEC + 60) * 1000
    const waitUntil = typeof context.waitUntil === 'function' ? (p: Promise<unknown>) => context.waitUntil(p) : undefined
    if (!await applyRiscEvent(claims.jti, expiresAt, subjects, env, waitUntil)) {
      return jsonResponse({ ok: true, handled: 0, revoked: 0, duplicate: true }, 202)
    }
    return jsonResponse({ ok: true, handled, revoked: subjects.length }, 202)
  } catch {
    console.error('RISC: failed to revoke sessions')
    return retry()
  }
}
