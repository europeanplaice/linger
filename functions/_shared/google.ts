const GOOGLE_ISSUER = 'https://accounts.google.com'
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
const JWKS_CACHE_TTL_SEC = 3600
const JWKS_FORCE_REFRESH_COOLDOWN_MS = 60_000
const JWKS_MAX_FORCE_REFRESHES_PER_WINDOW = 4
const JWKS_COOLDOWN_KEY = 'https://jwks-cooldown.internal/google-id-token'
const JWKS_MISSING_KID_PREFIX = 'https://jwks-missing-kid.internal/google-id-token/'
const GOOGLE_FETCH_TIMEOUT_MS = 10_000
const ACCESS_TOKEN_CACHE_NAME = 'google-access-token-info'
const ACCESS_TOKEN_CACHE_TTL_SEC = 30

interface GoogleJwk {
  kty: string
  kid: string
  n: string
  e: string
}

export interface GoogleIdTokenClaims {
  iss: string
  aud: string | string[]
  azp?: string
  sub: string
  email?: string
  email_verified?: boolean
  nonce?: string
  exp: number
  iat?: number
}

export interface GoogleAccessTokenInfo {
  aud?: string | string[]
  azp?: string
  sub?: string
  exp?: string | number
  issued_to?: string
  audience?: string
  user_id?: string
  scope?: string
  expires_in?: string | number
}

export class GoogleAccessTokenValidationError extends Error {
  constructor(message: string, readonly transient: boolean) { super(message) }
}
export class GoogleIdTokenValidationError extends Error {
  constructor(message: string, readonly transient: boolean) { super(message) }
}

async function accessTokenCacheRequest(token: string, clientId: string, expectedSub: string): Promise<Request> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${clientId}\0${expectedSub}\0${token}`),
  )
  const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
  return new Request(`https://tokeninfo-cache.internal/${hex}`)
}

// Access tokens are opaque. Ask Google's tokeninfo endpoint over POST (never put
// the credential in a URL) and bind it to this OAuth client, user, scope, and expiry.
export async function verifyGoogleAccessToken(token: string, clientId: string, expectedSub: string): Promise<number> {
  let cache: Cache | null = null
  let cacheKey: Request | null = null
  if (typeof caches !== 'undefined') {
    try {
      cache = await caches.open(ACCESS_TOKEN_CACHE_NAME)
      cacheKey = await accessTokenCacheRequest(token, clientId, expectedSub)
      const cached = await cache.match(cacheKey)
      if (cached) {
        const entry = await cached.json() as { validatedAt: number; expiresIn: number }
        const elapsedSec = Math.floor((Date.now() - entry.validatedAt) / 1000)
        const remaining = entry.expiresIn - elapsedSec
        if (remaining > 0) return remaining
      }
    } catch {
      cache = null
      cacheKey = null
    }
  }

  let response: Response
  try {
    response = await fetch('https://oauth2.googleapis.com/tokeninfo', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    throw new GoogleAccessTokenValidationError('Google access token validation unavailable', true)
  }
  if (!response.ok) throw new GoogleAccessTokenValidationError(`Google access token validation failed: ${response.status}`, response.status === 429 || response.status >= 500)
  let info: GoogleAccessTokenInfo
  try { info = await response.json() as GoogleAccessTokenInfo }
  catch { throw new GoogleAccessTokenValidationError('Google access token validation unavailable', true) }
  const scopes = new Set((info.scope ?? '').split(/\s+/).filter(Boolean))
  const audiences = Array.isArray(info.aud) ? info.aud : info.aud ? [info.aud] : []
  const tokenClient = audiences.includes(clientId) || info.azp === clientId || info.issued_to === clientId || info.audience === clientId
  const tokenSub = info.sub ?? info.user_id
  if (!tokenClient || tokenSub !== expectedSub || !scopes.has('https://www.googleapis.com/auth/drive.file')) {
    throw new GoogleAccessTokenValidationError('Google access token client, account, or scope mismatch', false)
  }
  const expiresIn = Number(info.expires_in ?? (info.exp ? Number(info.exp) - Math.floor(Date.now() / 1000) : 0))
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new GoogleAccessTokenValidationError('Google access token expired', false)

  if (cache && cacheKey) {
    const ttl = Math.min(ACCESS_TOKEN_CACHE_TTL_SEC, Math.floor(expiresIn))
    if (ttl >= 1) {
      try {
        await cache.put(cacheKey, new Response(JSON.stringify({ validatedAt: Date.now(), expiresIn }), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
        }))
      } catch { /* A cache write failure must not reject a verified access token. */ }
    }
  }

  return expiresIn
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input + '='.repeat((4 - (input.length % 4)) % 4)
  const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function decodeJson<T>(input: string): T {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(input))) as T
}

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

async function fetchJwks(forceRefresh = false, missingKid?: string): Promise<GoogleJwk[]> {
  try {
    const request = new Request(GOOGLE_JWKS_URL)
    const cache = await caches.open('google-id-token-jwks')
    if (!forceRefresh) {
      const cached = await cache.match(request)
      if (cached) {
        const cachedJson = await cached.json().catch(() => null) as { keys?: unknown } | null
        if (Array.isArray(cachedJson?.keys)) return cachedJson.keys as GoogleJwk[]
      }
    } else {
      if (missingKid && await isKidNegativelyCached(cache, missingKid)) {
        return []
      }
      if (!await shouldAllowForceRefresh(cache)) {
        throw new GoogleIdTokenValidationError('Google JWKS force refresh cooldown active', true)
      }
    }

    const response = await fetch(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS) })
    if (!response.ok) throw new GoogleIdTokenValidationError(`Google JWKS fetch failed: ${response.status}`, response.status === 429 || response.status >= 500)
    const body = await response.json() as { keys?: unknown }
    if (!Array.isArray(body?.keys)) {
      throw new GoogleIdTokenValidationError('Google JWKS response invalid', true)
    }
    const keys = body.keys as GoogleJwk[]
    try {
      await cache.put(request, new Response(JSON.stringify({ keys }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${JWKS_CACHE_TTL_SEC}` },
      }))
    } catch { /* A cache write failure must not reject a verified identity token. */ }
    if (forceRefresh && missingKid && !keys.some(k => k.kid === missingKid)) {
      await markKidMissing(cache, missingKid)
    }
    return keys
  } catch (error) {
    if (error instanceof GoogleIdTokenValidationError) throw error
    throw new GoogleIdTokenValidationError('Google identity validation unavailable', true)
  }
}

export async function verifyGoogleIdToken(token: string, clientId: string, expectedNonce?: string): Promise<GoogleIdTokenClaims> {

  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('Malformed Google ID token')

  const [headerPart, payloadPart, signaturePart] = parts
  let header: { alg?: string; kid?: string; typ?: string }
  let claims: GoogleIdTokenClaims
  try {
    header = decodeJson(headerPart)
    claims = decodeJson(payloadPart)
  } catch {
    throw new Error('Invalid Google ID token encoding')
  }

  if (header.alg !== 'RS256' || !header.kid) throw new Error('Invalid Google ID token header')
  let keys = await fetchJwks()
  let jwk = keys.find(key => key.kid === header.kid)
  if (!jwk) {
    try {
      keys = await fetchJwks(true, header.kid)
      jwk = keys.find(key => key.kid === header.kid)
    } catch (error) {
      if (error instanceof GoogleIdTokenValidationError && error.transient) throw error
      jwk = undefined
    }
  }
  if (!jwk) throw new Error('Google ID token key not found')

  const key = await crypto.subtle.importKey(
    'jwk',
    { ...jwk, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  )
  const valid = await crypto.subtle.verify(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    base64UrlToBytes(signaturePart),
    new TextEncoder().encode(`${headerPart}.${payloadPart}`),
  )
  if (!valid) throw new Error('Google ID token signature invalid')

  const now = Math.floor(Date.now() / 1000)
  const audienceValid = Array.isArray(claims.aud)
    ? claims.aud.includes(clientId) && (claims.aud.length === 1 || claims.azp === clientId)
    : claims.aud === clientId
  if (claims.iss !== GOOGLE_ISSUER || !audienceValid) throw new Error('Google ID token issuer or audience invalid')
  if (!claims.sub || typeof claims.exp !== 'number' || claims.exp <= now) throw new Error('Google ID token expired or missing sub')
  if (claims.iat !== undefined && (typeof claims.iat !== 'number' || claims.iat > now + 60)) throw new Error('Google ID token issued in the future')
  if (expectedNonce !== undefined && claims.nonce !== expectedNonce) throw new Error('Google ID token nonce mismatch')
  if (claims.email && claims.email_verified !== true) throw new Error('Google email is not verified')

  return claims
}
