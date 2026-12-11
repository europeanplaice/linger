import type { Env, Data } from '../_shared/session'
import {
  parseSessionId,
  getSession,
  saveSession,
  makeSessionCookie,
  clearSessionCookie,
  clearLegacySessionCookie,
  isSessionRevoked,
  SessionRevokedError,
  SESSION_TTL,
  jsonResponse,
  validateMutationOrigin,
  validateRequestAccount,
} from '../_shared/session'
import { GoogleAccessTokenValidationError, GoogleIdTokenValidationError, verifyGoogleAccessToken, verifyGoogleIdToken } from '../_shared/google'

const RENEW_INTERVAL = 60 * 60 * 24 * 1000

function requiresGoogleToken(pathname: string): boolean {
  return pathname === '/api/drive/upload' || pathname.startsWith('/api/s3/')
}

function bearerToken(request: Request): string | null {
  const value = request.headers.get('Authorization') ?? ''
  const match = /^Bearer\s+([^\s]+)$/i.exec(value)
  return match?.[1] ?? null
}

export const onRequest: PagesFunction<Env, string, Data> = async (context) => {
  const originError = validateMutationOrigin(context.request, context.env)
  if (originError) return originError

  const sessionId = parseSessionId(context.request)
  const vaultUser = context.request.headers.get('X-Linger-Vault-User')
  const revokedHeaders = { 'Cache-Control': 'no-store', 'X-Linger-Session-Revoked': '1' }
  if (!sessionId) return jsonResponse({ error: 'Unauthorized' }, 401, vaultUser ? revokedHeaders : undefined)
  const session = await getSession(sessionId, context.env, context.request.headers.get('X-Linger-Vault-Key') ?? undefined)
  if (!session && context.env.AUTH_DB && await isSessionRevoked(sessionId, context.env)) {
    return jsonResponse({ error: 'Session revoked' }, 401, revokedHeaders)
  }
  if (!session || !session.google_sub) return jsonResponse({ error: 'Vault unlock required' }, 401)
  if (session.user_id !== vaultUser) return jsonResponse({ error: 'Account changed' }, 401, { 'X-Linger-Account-Changed': '1' })
  const accountError = validateRequestAccount(context.request, session)
  if (accountError) return accountError

  const pathname = new URL(context.request.url, 'https://localhost').pathname
  let accessToken = ''
  let idToken: string | undefined

  if (requiresGoogleToken(pathname)) {
    const token = bearerToken(context.request)
    if (!token) return jsonResponse({ error: 'Google authorization required' }, 401)
    accessToken = token
    idToken = context.request.headers.get('X-Linger-Google-ID-Token') ?? undefined

    const [accessResult, idResult] = await Promise.all([
      verifyGoogleAccessToken(accessToken, context.env.GOOGLE_CLIENT_ID, session.google_sub)
        .then(expiresIn => ({ ok: true as const, expiresIn }))
        .catch(error => ({ ok: false as const, error })),
      idToken
        ? verifyGoogleIdToken(idToken, context.env.GOOGLE_CLIENT_ID)
            .then(claims => ({ ok: true as const, claims }))
            .catch(error => ({ ok: false as const, error }))
        : Promise.resolve(null),
    ])

    if (!accessResult.ok) {
      const { error } = accessResult
      if (error instanceof GoogleAccessTokenValidationError && error.transient) {
        return jsonResponse({ error: 'Google authorization temporarily unavailable' }, 503, { 'Retry-After': '1' })
      }
      if (error instanceof GoogleAccessTokenValidationError) return jsonResponse({ error: 'Google authorization expired or invalid' }, 401)
      return jsonResponse({ error: 'Google authorization temporarily unavailable' }, 503, { 'Retry-After': '1' })
    }
    const expiresIn = accessResult.expiresIn

    if (idToken && idResult) {
      if (!idResult.ok) {
        const { error } = idResult
        if (error instanceof GoogleIdTokenValidationError && error.transient) {
          return jsonResponse({ error: 'Google identity validation temporarily unavailable' }, 503, { 'Retry-After': '1' })
        }
        return jsonResponse({ error: 'Google identity token expired or invalid' }, 401)
      }
      if (idResult.claims.sub !== session.google_sub) return jsonResponse({ error: 'Google account changed' }, 401)
      session.id_token = idToken
      session.id_token_verified = true
    }

    // Credentials live only on this request's context object. saveSession below
    // projects to a strict metadata allowlist before writing D1 or KV.
    session.access_token = accessToken
    session.expires_at = Date.now() + expiresIn * 1000
  }

  context.data.sessionId = sessionId
  context.data.accessToken = accessToken
  context.data.idToken = idToken
  context.data.session = session

  const response = await context.next()
  const secure = !context.env.SESSION_DOMAIN.startsWith('http://')
  const revokedResponse = () => {
    const res = jsonResponse({ error: 'Session revoked' }, 401, {
      ...revokedHeaders,
      'Set-Cookie': clearSessionCookie(secure),
    })
    if (secure) res.headers.append('Set-Cookie', clearLegacySessionCookie(true))
    return res
  }
  if (await isSessionRevoked(sessionId, context.env)) return revokedResponse()

  if (!session.renewed_at || Date.now() - session.renewed_at > RENEW_INTERVAL) {
    try {
      session.renewed_at = Date.now()
      await saveSession(sessionId, session, context.env)
    } catch (error) {
      if (error instanceof SessionRevokedError) return revokedResponse()
      throw error
    }
  }

  const headers = new Headers(response.headers)
  // API responses may contain diary text or account data, even when a handler
  // forgets to set caching headers (for example a 304 or 204 response).
  headers.set('Cache-Control', 'no-store')
  headers.append('Set-Cookie', makeSessionCookie(sessionId, SESSION_TTL, secure))
  if (context.env.CF_PAGES_COMMIT_SHA) headers.set('X-Deploy-Version', context.env.CF_PAGES_COMMIT_SHA)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}
