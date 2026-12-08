import { getPasskeySessionUserId } from '../../_shared/authStore'
import { getSession, parseSessionId, jsonResponse, type Env } from '../../_shared/session'

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const id = parseSessionId(request)
  const userId = request.headers.get('X-Linger-Vault-User')
  const key = request.headers.get('X-Linger-Vault-Key') ?? undefined
  const session = id ? await getSession(id, env, key) : null
  if (userId && session?.user_id === userId) {
    return jsonResponse({ valid: true, googleSub: session.google_sub ?? null }, 200, { 'Cache-Control': 'no-store' })
  }
  if (id && userId && env.AUTH_DB && await getPasskeySessionUserId(id, env) === userId) {
    const userRow = await env.AUTH_DB.prepare('SELECT key_domain_version FROM passkey_users WHERE id = ?')
      .bind(userId).first<{ key_domain_version: number }>()
    if (userRow && userRow.key_domain_version < 2) {
      return jsonResponse({ error: 'Vault key migration required', code: 'vault_key_migration_required' }, 409, { 'Cache-Control': 'no-store' })
    }
    if (userRow) {
      // The session cookie is valid but the supplied key did not open the
      // profile (e.g. a v2 row sealed with the legacy key by a client that
      // predates domain separation). The client can repair via migration.
      return jsonResponse({ error: 'Unauthorized', code: 'vault_key_mismatch' }, 401, { 'Cache-Control': 'no-store' })
    }
  }
  return jsonResponse({ error: 'Unauthorized' }, 401, { 'Cache-Control': 'no-store' })
}
