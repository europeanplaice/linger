import { checkAuthRateLimit, sessionStorageId } from '../../_shared/authStore'
import {
  clearDeviceUnlockCookie,
  clearLegacyDeviceUnlockCookie,
  isDeviceUnlockDuration,
  makeDeviceUnlockCookie,
  parseDeviceUnlockCookie,
  validDeviceUnlockId,
} from '../../_shared/deviceUnlock'
import {
  type Env,
  getSession,
  isLocalDevOrigin,
  jsonResponse,
  parseSessionId,
  validateMutationOrigin,
} from '../../_shared/session'
import { encodeVaultBytes } from '../../_shared/vaultCrypto'
import { readBoundedJson } from '../../_shared/requestBody'

const DAY_SECONDS = 24 * 60 * 60
const DAY_MS = DAY_SECONDS * 1000
const DEVICE_UNLOCK_HEADER = 'X-Linger-Device-Unlock'
const ACTIVE_PASSKEY_SESSION = `revoked = 0 AND expires_at > ? AND EXISTS (
  SELECT 1 FROM passkey_credentials c WHERE c.credential_id = auth_sessions.credential_id AND c.user_id = auth_sessions.user_id
)`

function grantDigest(id: string, secret: string): Promise<string> {
  return sessionStorageId(`device-unlock/v2/${id}/${secret}`)
}

function isSecureCookie(env: Env): boolean {
  return !env.SESSION_DOMAIN.startsWith('http://')
}

function isAllowedFetchSite(request: Request, env: Env): boolean {
  const fetchSite = request.headers.get('Sec-Fetch-Site')
  // Match session.ts validateSameOrigin: allow absent Sec-Fetch-Site for legacy
  // clients while still requiring X-Linger-Device-Unlock === cookie.id.
  if (!fetchSite) return true
  let isLocalDev = false
  try {
    isLocalDev = isLocalDevOrigin(new URL(env.SESSION_DOMAIN).origin)
  } catch { /* Treat unparseable domain as non-local. */ }
  const allowed = isLocalDev ? ['same-origin', 'same-site'] : ['same-origin']
  return allowed.includes(fetchSite)
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!isAllowedFetchSite(request, env)) {
    return jsonResponse({ error: 'Forbidden' }, 403)
  }
  const rate = await checkAuthRateLimit(request, env, 'device-unlock', 30, 5 * 60_000)
  if (!rate.allowed) {
    return jsonResponse({ error: 'Too many requests' }, 429, { 'Retry-After': String(rate.retryAfter) })
  }

  const unauthorized = () => jsonResponse({ error: 'Unauthorized' }, 401)
  const sessionId = parseSessionId(request)
  const cookie = parseDeviceUnlockCookie(request)
  if (!sessionId || !cookie || cookie.id !== request.headers.get(DEVICE_UNLOCK_HEADER)) return unauthorized()

  try {
    if (!env.AUTH_DB) return jsonResponse({ error: 'Temporarily unavailable' }, 503)
    const now = Date.now()
    const grant = await env.AUTH_DB.prepare(`SELECT user_id, device_unlock_expires_at FROM auth_sessions
      WHERE id = ? AND device_unlock_id = ? AND device_unlock_digest = ?
      AND device_unlock_expires_at > ? AND ${ACTIVE_PASSKEY_SESSION}`)
      .bind(await sessionStorageId(sessionId), cookie.id, await grantDigest(cookie.id, cookie.secret), now, now)
      .first<{ user_id: string; device_unlock_expires_at: number }>()
    if (!grant) return unauthorized()
    return jsonResponse({
      id: cookie.id,
      userId: grant.user_id,
      expiresAt: grant.device_unlock_expires_at,
      secret: cookie.secret,
    }, 200)
  } catch {
    return jsonResponse({ error: 'Temporarily unavailable' }, 503)
  }
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const originError = validateMutationOrigin(request, env)
  if (originError) return originError
  const rate = await checkAuthRateLimit(request, env, 'device-unlock', 30, 5 * 60_000)
  if (!rate.allowed) {
    return jsonResponse({ error: 'Too many requests' }, 429, { 'Retry-After': String(rate.retryAfter) })
  }

  const sessionId = parseSessionId(request)
  const headerUserId = request.headers.get('X-Linger-Vault-User')
  const key = request.headers.get('X-Linger-Vault-Key') ?? undefined

  const parsed = await readBoundedJson(request, 4 * 1024)
  if (!parsed.ok) {
    return jsonResponse(
      { error: parsed.reason === 'too_large' ? 'Request too large' : 'Invalid unlock request' },
      parsed.reason === 'too_large' ? 413 : 400,
    )
  }
  const body = (parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value) ? parsed.value : null) as { days?: unknown; id?: unknown } | null
  if (!isDeviceUnlockDuration(body?.days) || !validDeviceUnlockId(body.id)) return jsonResponse({ error: 'Invalid unlock request' }, 400)
  if (!sessionId || !headerUserId) return jsonResponse({ error: 'Unauthorized' }, 401)
  if (!env.AUTH_DB) return jsonResponse({ error: 'Temporarily unavailable' }, 503)

  const { days, id } = body
  try {
    const session = await getSession(sessionId, env, key)
    if (session?.user_id !== headerUserId) return jsonResponse({ error: 'Unauthorized' }, 401)
    const now = Date.now()
    const secret = encodeVaultBytes(crypto.getRandomValues(new Uint8Array(32)))
    const grant = await env.AUTH_DB.prepare(`UPDATE auth_sessions
      SET device_unlock_id = ?, device_unlock_digest = ?, device_unlock_expires_at = MIN(?, expires_at),
        device_unlock_confirmed_days = NULL, device_unlock_confirmed_until = NULL
      WHERE id = ? AND user_id = ? AND device_unlock_confirmed_days = ? AND device_unlock_confirmed_until > ?
        AND ${ACTIVE_PASSKEY_SESSION}
      RETURNING device_unlock_expires_at`)
      .bind(id, await grantDigest(id, secret), now + days * DAY_MS,
        await sessionStorageId(sessionId), headerUserId, days, now, now)
      .first<{ device_unlock_expires_at: number }>()
    if (!grant) return jsonResponse({ error: 'Fresh passkey verification required' }, 401)
    const expiresAt = grant.device_unlock_expires_at
    const maxAge = Math.ceil((expiresAt - now) / 1000)
    return jsonResponse({ id, userId: headerUserId, expiresAt, secret }, 200,
      { 'Set-Cookie': makeDeviceUnlockCookie(id, secret, maxAge, isSecureCookie(env)) })
  } catch {
    return jsonResponse({ error: 'Temporarily unavailable' }, 503)
  }
}

export const onRequestDelete: PagesFunction<Env> = async ({ request, env }) => {
  const originError = validateMutationOrigin(request, env)
  if (originError) return originError
  const rate = await checkAuthRateLimit(request, env, 'device-unlock-revoke', 60, 5 * 60_000)
  if (!rate.allowed) {
    return jsonResponse({ error: 'Too many requests' }, 429, { 'Retry-After': String(rate.retryAfter) })
  }

  const sessionId = parseSessionId(request)
  const id = request.headers.get(DEVICE_UNLOCK_HEADER)
  if (!validDeviceUnlockId(id)) return jsonResponse({ error: 'Invalid unlock request' }, 400)
  const cookie = parseDeviceUnlockCookie(request)
  const hasMatchingCookie = cookie?.id === id
  if (sessionId || hasMatchingCookie) {
    try {
      if (!env.AUTH_DB) return jsonResponse({ error: 'Temporarily unavailable' }, 503)
      await env.AUTH_DB.prepare(`UPDATE auth_sessions
        SET device_unlock_id = NULL, device_unlock_digest = NULL, device_unlock_expires_at = NULL
        WHERE device_unlock_id = ? AND (id = ? OR device_unlock_digest = ?)`)
        .bind(id, sessionId ? await sessionStorageId(sessionId) : null,
          hasMatchingCookie ? await grantDigest(id, cookie.secret) : null).run()
    } catch {
      return jsonResponse({ error: 'Temporarily unavailable' }, 503)
    }
  }
  if (hasMatchingCookie) {
    const secure = isSecureCookie(env)
    const headers = new Headers({
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    headers.append('Set-Cookie', clearDeviceUnlockCookie(secure))
    if (secure) headers.append('Set-Cookie', clearLegacyDeviceUnlockCookie(true))
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers })
  }
  return jsonResponse({ ok: true })
}
