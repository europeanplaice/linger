import { describe, expect, it, vi } from 'vitest'
import { onRequestDelete, onRequestGet, onRequestPost } from '../../functions/auth/passkey/device-unlock'
import { onRequestPost as onLogout } from '../../functions/auth/logout'
import * as authStore from '../../functions/_shared/authStore'
import { sessionStorageId } from '../../functions/_shared/authStore'
import { DEVICE_UNLOCK_COOKIE, DEVICE_UNLOCK_PATH } from '../../functions/_shared/deviceUnlock'
import { createPasskeyTestEnv } from '../helpers/passkeyAuth'

const DAY_MS = 86_400_000
const CREDENTIAL_ID = 'device-passkey'
const HEADER = 'X-Linger-Device-Unlock'

async function fixture(domain = 'https://example.com') {
  const { env, db, headers, key, sessionId, userId } = await createPasskeyTestEnv({}, { domain })
  const storageId = await sessionStorageId(sessionId)
  db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, prf_salt, wrapped_master_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(CREDENTIAL_ID, userId, new Uint8Array([1]), 'salt', 'wrapped', Date.now())
  db.prepare('UPDATE auth_sessions SET credential_id = ? WHERE id = ?').run(CREDENTIAL_ID, storageId)
  const confirm = (days: 1 | 7, until = Date.now() + 60_000) => db.prepare(`UPDATE auth_sessions
    SET device_unlock_confirmed_days = ?, device_unlock_confirmed_until = ? WHERE id = ?`).run(days, until, storageId)
  const issue = (days: unknown, id = crypto.randomUUID(), requestHeaders: HeadersInit = headers) => onRequestPost({
    env,
    request: new Request(domain + DEVICE_UNLOCK_PATH, {
      method: 'POST', headers: { ...requestHeaders, Origin: domain, 'Content-Type': 'application/json' },
      body: JSON.stringify({ days, id }),
    }),
  } as never)
  const restore = (id: string, cookie: string, session = headers.Cookie, fetchSite = 'same-origin', testEnv = env) => onRequestGet({
    env: testEnv,
    request: new Request(domain + DEVICE_UNLOCK_PATH, {
      headers: { Cookie: `${session}; ${cookie}`, [HEADER]: id, 'Sec-Fetch-Site': fetchSite },
    }),
  } as never)
  const revoke = (id: string, cookie: string) => onRequestDelete({
    env,
    request: new Request(domain + DEVICE_UNLOCK_PATH, {
      method: 'DELETE', headers: { Origin: domain, Cookie: `${headers.Cookie}; ${cookie}`, [HEADER]: id },
    }),
  } as never)
  return { env, db, headers, key, storageId, userId, confirm, issue, restore, revoke }
}

interface Grant { id: string; userId: string; expiresAt: number; secret: string }

function grantCookie(response: Response) {
  return response.headers.get('Set-Cookie')!.split(';', 1)[0]
}

describe('device unlock handler', () => {
  it('issues only once for the duration confirmed by a recent passkey and stores only a digest of the secret', async () => {
    const { db, headers, key, userId, confirm, issue } = await fixture()
    try {
      for (const days of [0, 3, 30, '7']) expect((await issue(days)).status).toBe(400)
      expect((await issue(1)).status).toBe(401)
      confirm(1, Date.now() - 1)
      expect((await issue(1)).status).toBe(401)
      confirm(7)
      expect((await issue(1)).status).toBe(401)
      expect((await issue(7, crypto.randomUUID(), { Cookie: headers.Cookie, 'X-Linger-Vault-User': userId })).status).toBe(401)

      const issued = await Promise.all([issue(7), issue(7)])
      expect(issued.map(response => response.status).sort()).toEqual([200, 401])
      const success = issued.find(response => response.ok)!
      expect(success.headers.get('Set-Cookie')).toContain(`__Secure-${DEVICE_UNLOCK_COOKIE}=`)
      expect(success.headers.get('Set-Cookie')).toContain('HttpOnly; Secure; SameSite=Strict')
      expect(success.headers.get('Set-Cookie')).toContain(`Path=${DEVICE_UNLOCK_PATH}; Max-Age=604800`)
      expect(success.headers.get('Cache-Control')).toBe('no-store')
      const grant = await success.json() as Grant
      expect(grant.userId).toBe(userId)
      expect(grant.secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(grant.expiresAt).toBeGreaterThan(Date.now() + 6 * DAY_MS)
      const row = db.prepare('SELECT * FROM auth_sessions').get()
      expect(row).toMatchObject({ device_unlock_id: grant.id, device_unlock_expires_at: grant.expiresAt })
      expect(JSON.stringify(row)).not.toContain(grant.secret)
      expect(JSON.stringify(row)).not.toContain(key)
    } finally { db.close() }
  })

  it('binds restoration to the issued session, server deadline, and registered credential', async () => {
    const { db, userId, storageId, confirm, issue, restore, env } = await fixture()
    try {
      confirm(1)
      const issued = await issue(1)
      expect(issued.status).toBe(200)
      expect(issued.headers.get('Set-Cookie')).toContain('Max-Age=86400')
      const grant = await issued.json() as Grant
      const cookie = grantCookie(issued)
      const restored = await restore(grant.id, cookie)
      expect(restored.status).toBe(200)
      expect(restored.headers.get('Cache-Control')).toBe('no-store')
      expect(await restored.json()).toEqual(grant)

      expect((await restore(grant.id, cookie, undefined, 'cross-site')).status).toBe(403)
      expect((await restore(grant.id, `${DEVICE_UNLOCK_COOKIE}=v2.${grant.id}.${'A'.repeat(43)}`)).status).toBe(401)
      expect((await restore(grant.id, `${DEVICE_UNLOCK_COOKIE}=v1.${userId}.${grant.expiresAt}.${grant.secret}`)).status).toBe(401)
      db.prepare('INSERT INTO auth_sessions (id, user_id, credential_id, expires_at) VALUES (?, ?, ?, ?)')
        .run(await sessionStorageId('different-session'), userId, CREDENTIAL_ID, Date.now() + DAY_MS)
      expect((await restore(grant.id, cookie, 'linger_session=different-session')).status).toBe(401)

      const unavailable = await restore(grant.id, cookie, undefined, undefined, {
        ...env, AUTH_DB: { prepare() { throw new Error('D1 unavailable') } } as never,
      })
      expect(unavailable.status).toBe(503)
      expect(unavailable.headers.get('Set-Cookie')).toBeNull()

      db.prepare('UPDATE auth_sessions SET device_unlock_expires_at = ? WHERE id = ?').run(Date.now() - 1, storageId)
      expect((await restore(grant.id, cookie)).status).toBe(401)
      db.prepare('UPDATE auth_sessions SET device_unlock_expires_at = ?, revoked = 1 WHERE id = ?').run(grant.expiresAt, storageId)
      expect((await restore(grant.id, cookie)).status).toBe(401)
      db.prepare('UPDATE auth_sessions SET revoked = 0 WHERE id = ?').run(storageId)
      db.prepare('DELETE FROM passkey_credentials WHERE credential_id = ?').run(CREDENTIAL_ID)
      expect((await restore(grant.id, cookie)).status).toBe(401)
    } finally { db.close() }
  })

  it('caps a new grant at the session deadline', async () => {
    const { db, storageId, confirm, issue } = await fixture()
    try {
      const sessionExpiry = Date.now() + 3_600_000
      db.prepare('UPDATE auth_sessions SET expires_at = ? WHERE id = ?').run(sessionExpiry, storageId)
      confirm(7)
      const response = await issue(7)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ expiresAt: sessionExpiry })
    } finally { db.close() }
  })

  it('revokes only the selected grant and clears its cookie, including on localhost', async () => {
    const domain = 'http://localhost:8788'
    const { env, db, headers, confirm, issue, revoke, restore } = await fixture(domain)
    try {
      confirm(1)
      const first = await issue(1)
      const { id: firstId } = await first.json() as Grant
      confirm(7)
      const second = await issue(7)
      const { id: secondId } = await second.json() as Grant
      const currentCookie = grantCookie(second)
      expect((await revoke(firstId, currentCookie)).headers.get('Set-Cookie')).toBeNull()
      expect((await restore(secondId, currentCookie)).status).toBe(200)

      const deleted = await revoke(secondId, currentCookie)
      expect(deleted.status).toBe(200)
      expect(deleted.headers.get('Set-Cookie')).toContain('Max-Age=0')
      expect(deleted.headers.get('Set-Cookie')).not.toContain('Secure')
      expect((await restore(secondId, currentCookie)).status).toBe(401)
      expect((await revoke(secondId, currentCookie)).status).toBe(200)

      const logout = await onLogout({
        env,
        request: new Request(domain + '/auth/logout', { method: 'POST', headers: { ...headers, Origin: domain } }),
      } as never)
      expect(logout.headers.getSetCookie()).toEqual(expect.arrayContaining([
        expect.stringContaining('linger_session='),
        expect.stringContaining(`${DEVICE_UNLOCK_COOKIE}=; HttpOnly`),
      ]))
    } finally { db.close() }
  })

  it('rejects oversized JSON bodies with 413', async () => {
    const { env, db, headers } = await fixture()
    try {
      const response = await onRequestPost({
        env,
        request: new Request('https://example.com' + DEVICE_UNLOCK_PATH, {
          method: 'POST',
          headers: { ...headers, Origin: 'https://example.com', 'Content-Type': 'application/json' },
          body: JSON.stringify({ days: 7, id: crypto.randomUUID(), pad: 'x'.repeat(5000) }),
        }),
      } as never)
      expect(response.status).toBe(413)
    } finally { db.close() }
  })

  it('isolates DELETE rate limiting from GET/POST so revoking device unlock is not blocked by read saturation', async () => {
    const { env, db, confirm, issue, restore, revoke } = await fixture()
    try {
      confirm(1)
      const issued = await issue(1)
      const grant = await issued.json() as Grant
      const cookie = grantCookie(issued)
      const spy = vi.spyOn(authStore, 'checkAuthRateLimit')
        .mockImplementation(async (_req, _env, action) => (
          action === 'device-unlock' ? { allowed: false, retryAfter: 60 } : { allowed: true }
        ))
      try {
        expect((await restore(grant.id, cookie)).status).toBe(429)
        const deleted = await revoke(grant.id, cookie)
        expect(deleted.status).toBe(200)
        expect(spy).toHaveBeenLastCalledWith(expect.any(Request), env, 'device-unlock-revoke', 60, 300_000)
      } finally {
        spy.mockRestore()
      }
    } finally { db.close() }
  })

  it('rejects spoofed localhost prefixes on same-site and requires X-Linger-Device-Unlock when Sec-Fetch-Site is absent', async () => {
    const spoofed = await fixture('http://127.0.0.1.attacker.example')
    try {
      spoofed.confirm(1)
      const issued = await spoofed.issue(1)
      const grant = await issued.json() as Grant
      const cookie = grantCookie(issued)
      expect((await spoofed.restore(grant.id, cookie, undefined, 'same-site')).status).toBe(403)
      expect((await onRequestGet({
        env: spoofed.env,
        request: new Request('http://127.0.0.1.attacker.example' + DEVICE_UNLOCK_PATH, {
          headers: { Cookie: `${spoofed.headers.Cookie}; ${cookie}` },
        }),
      } as never)).status).toBe(401)
      expect((await onRequestGet({
        env: spoofed.env,
        request: new Request('http://127.0.0.1.attacker.example' + DEVICE_UNLOCK_PATH, {
          headers: { Cookie: `${spoofed.headers.Cookie}; ${cookie}`, [HEADER]: grant.id },
        }),
      } as never)).status).toBe(200)
    } finally { spoofed.db.close() }
  })
})
