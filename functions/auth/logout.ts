import { clearDeviceUnlockCookie, clearLegacyDeviceUnlockCookie } from '../_shared/deviceUnlock'
import type { Env } from '../_shared/session'
import { getPasskeySessionUserId, sessionStorageId } from '../_shared/authStore'
import { parseSessionId, getSession, validateRequestAccount, invalidateSession, clearSessionCookie, clearLegacySessionCookie, clearPendingRefreshCookie, validateMutationOrigin, jsonResponse } from '../_shared/session'

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env } = context
  const originError = validateMutationOrigin(request, env)
  if (originError) return originError

  const sessionId = parseSessionId(request)
  if (sessionId) {
    const userId = await getPasskeySessionUserId(sessionId, env)
    // A stale tab must not revoke a different passkey account's cookie.
    if (!userId) return jsonResponse({ ok: true })
    if (userId !== request.headers.get('X-Linger-Vault-User')) return jsonResponse({ error: 'Account changed' }, 401)
    const session = await getSession(sessionId, env, request.headers.get('X-Linger-Vault-Key') ?? undefined)
    if (session?.google_sub && request.headers.has('X-Linger-Account')) {
      const accountError = validateRequestAccount(request, session)
      if (accountError) return accountError
    }
    await invalidateSession(sessionId, undefined, env)
    if (env.DIARY_WRITER) {
      const sessionHandle = await sessionStorageId(sessionId)
      const notify = env.DIARY_WRITER.getByName(userId)
        .revokeSocketSession(sessionHandle)
        .catch(() => { console.warn('Diary socket logout notification failed') })
      if (typeof context.waitUntil === 'function') context.waitUntil(notify)
      else await notify
    }
  }
  const secure = !env.SESSION_DOMAIN.startsWith('http://')
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  headers.append('Set-Cookie', clearSessionCookie(secure))
  headers.append('Set-Cookie', clearDeviceUnlockCookie(secure))
  headers.append('Set-Cookie', clearPendingRefreshCookie(secure))
  if (secure) {
    headers.append('Set-Cookie', clearLegacySessionCookie(true))
    headers.append('Set-Cookie', clearLegacyDeviceUnlockCookie(true))
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers })
}
