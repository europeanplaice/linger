import { afterEach, describe, expect, it, vi } from 'vitest'
import { onRequestPost } from '../../functions/auth/refresh'
import { openVaultValue, sealVaultValue } from '../../functions/_shared/vaultCrypto'
import { createPasskeyTestEnv } from '../helpers/passkeyAuth'
import { deferred } from '../helpers/deferred'
import { applyRiscEvent, sessionStorageId } from '../../functions/_shared/authStore'
import { makePendingRefreshCookie, sealPendingRefreshToken } from '../../functions/_shared/session'

const mocks = vi.hoisted(() => ({ id: vi.fn(), access: vi.fn() }))
vi.mock('../../functions/_shared/google', () => ({ verifyGoogleIdToken: mocks.id, verifyGoogleAccessToken: mocks.access }))

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('encrypted Google refresh credential', () => {
  it('encrypts a rotated refresh token and uses it for the next refresh', async () => {
    const { env, db, headers, key, userId } = await createPasskeyTestEnv({ google_sub: 'google-user' })
    try {
      const envelope = await sealVaultValue(key, userId, 'google-refresh-token', { token: 'original-refresh' })
      db.prepare('INSERT INTO google_refresh_vault (user_id, envelope, updated_at) VALUES (?, ?, ?)').run(userId, envelope, Date.now())
      mocks.id.mockResolvedValue({ sub: 'google-user' })
      mocks.access.mockResolvedValue(3600)
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ access_token: 'access', id_token: 'id', expires_in: 3600, refresh_token: 'rotated-refresh' }))
        .mockResolvedValueOnce(Response.json({ access_token: 'access-next', id_token: 'id-next', expires_in: 3600 }))
      vi.stubGlobal('fetch', fetchMock)
      const invoke = () => onRequestPost({ env, request: new Request('https://example.com/auth/refresh', {
        method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body: '{}',
      }) } as never)
      expect((await invoke()).status).toBe(200)
      const stored = db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId) as { envelope: string }
      expect(stored.envelope).not.toBe(envelope)
      expect(stored.envelope).not.toContain('rotated-refresh')
      expect(await openVaultValue(key, userId, 'google-refresh-token', stored.envelope)).toEqual({ token: 'rotated-refresh' })
      expect((await invoke()).status).toBe(200)
      expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('refresh_token')).toBe('original-refresh')
      expect(new URLSearchParams(fetchMock.mock.calls[1][1].body).get('refresh_token')).toBe('rotated-refresh')
      expect(db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId)).toEqual(stored)
    } finally { db.close() }
  })

  it('rejects oversized JSON bodies with 413', async () => {
    const { env, db, headers } = await createPasskeyTestEnv({ google_sub: 'google-user' })
    try {
      const response = await onRequestPost({
        env,
        request: new Request('https://example.com/auth/refresh', {
          method: 'POST',
          headers: { ...headers, Origin: 'https://example.com' },
          body: JSON.stringify({ refreshToken: 'x'.repeat(17_000) }),
        }),
      } as never)
      expect(response.status).toBe(413)
    } finally { db.close() }
  })

  it('returns 409 instead of overwriting a newer credential when an older refresh finishes last', async () => {
    const { env, db, headers, key, userId } = await createPasskeyTestEnv({ google_sub: 'google-user' })
    const entered = deferred<void>()
    const release = deferred<Response>()
    try {
      const envelope = await sealVaultValue(key, userId, 'google-refresh-token', { token: 'original-refresh' })
      db.prepare('INSERT INTO google_refresh_vault (user_id, envelope, updated_at) VALUES (?, ?, ?)').run(userId, envelope, Date.now())
      mocks.id.mockResolvedValue({ sub: 'google-user' })
      mocks.access.mockResolvedValue(3600)
      const fetchMock = vi.fn()
        .mockImplementationOnce(() => { entered.resolve(); return release.promise })
        .mockResolvedValueOnce(Response.json({ access_token: 'new-access', id_token: 'new-id', expires_in: 3600, refresh_token: 'newer-refresh' }))
      vi.stubGlobal('fetch', fetchMock)
      const invoke = () => onRequestPost({ env, request: new Request('https://example.com/auth/refresh', {
        method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body: '{}',
      }) } as never)
      const older = invoke()
      await entered.promise
      const newer = await invoke()
      expect(newer.status).toBe(200)
      const stored = db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId) as { envelope: string }
      release.resolve(Response.json({ access_token: 'old-access', id_token: 'old-id', expires_in: 3600, refresh_token: 'older-refresh' }))
      const stale = await older
      expect(stale.status).toBe(409)
      expect(await stale.json()).toEqual({ error: 'Session or credential changed; retry' })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      for (const [, init] of fetchMock.mock.calls) {
        expect(new URLSearchParams(init.body).get('refresh_token')).toBe('original-refresh')
      }
      expect(db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId)).toEqual(stored)
      expect(await openVaultValue(key, userId, 'google-refresh-token', stored.envelope)).toEqual({ token: 'newer-refresh' })
    } finally { release.resolve(new Response('{}', { status: 503 })); db.close() }
  })

  it('stores only encrypted credentials from HttpOnly cookie, then restores them after passkey unlock', async () => {
    const { env, db, headers, key, userId } = await createPasskeyTestEnv({ google_sub: 'google-user' })
    mocks.id.mockResolvedValue({ sub: 'google-user' })
    mocks.access.mockResolvedValue(3600)
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({ access_token: 'access', id_token: 'id', expires_in: 3600 }))))
    const sealed = await sealPendingRefreshToken('secret-refresh', 'google-user', env, userId)
    const cookieHeader = `${headers.Cookie}; ${makePendingRefreshCookie(sealed).split(';')[0]}`
    const first = await onRequestPost({ env, request: new Request('https://example.com/auth/refresh', {
      method: 'POST', headers: { ...headers, Cookie: cookieHeader, Origin: 'https://example.com', 'Content-Type': 'application/json' }, body: '{}',
    }) } as never)
    expect(first.status).toBe(200)
    expect(first.headers.get('Set-Cookie')).toContain('__Secure-linger_oauth_refresh=;')
    const row = db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId) as { envelope: string }
    expect(row.envelope).not.toContain('secret-refresh')
    expect(await openVaultValue(key, userId, 'google-refresh-token', row.envelope)).toEqual({ token: 'secret-refresh' })
    const restored = await onRequestPost({ env, request: new Request('https://example.com/auth/refresh', {
      method: 'POST', headers: { ...headers, Origin: 'https://example.com', 'Content-Type': 'application/json' }, body: '{}',
    }) } as never)
    expect(restored.status).toBe(200)
    expect(await restored.json()).toMatchObject({ accessToken: 'access', idToken: 'id' })
    db.close()
  })

  it('rejects raw refreshToken in JSON body, v1 user-unbound cookies, and mismatched or expired pending cookies when vault is empty', async () => {
    const { env, db, headers, userId } = await createPasskeyTestEnv({ google_sub: 'google-user' })
    const rawBodyReq = new Request('https://example.com/auth/refresh', {
      method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body: JSON.stringify({ refreshToken: 'secret' }),
    })
    expect((await onRequestPost({ env, request: rawBodyReq } as never)).status).toBe(400)

    const legacyV1 = await sealPendingRefreshToken('secret', 'google-user', env)
    const legacyV1Req = new Request('https://example.com/auth/refresh', {
      method: 'POST',
      headers: { ...headers, Cookie: `${headers.Cookie}; ${makePendingRefreshCookie(legacyV1).split(';')[0]}`, Origin: 'https://example.com' },
      body: '{}',
    })
    const legacyV1Res = await onRequestPost({ env, request: legacyV1Req } as never)
    expect(legacyV1Res.status).toBe(401)
    expect(legacyV1Res.headers.get('Set-Cookie')).toContain('__Secure-linger_oauth_refresh=;')

    const sealedForOther = await sealPendingRefreshToken('secret', 'other-user', env, userId)
    const mismatchReq = new Request('https://example.com/auth/refresh', {
      method: 'POST',
      headers: { ...headers, Cookie: `${headers.Cookie}; ${makePendingRefreshCookie(sealedForOther).split(';')[0]}`, Origin: 'https://example.com' },
      body: '{}',
    })
    const mismatchRes = await onRequestPost({ env, request: mismatchReq } as never)
    expect(mismatchRes.status).toBe(401)
    expect(mismatchRes.headers.get('Set-Cookie')).toContain('__Secure-linger_oauth_refresh=;')
    expect(db.prepare('SELECT COUNT(*) AS n FROM google_refresh_vault').get()).toEqual({ n: 0 })

    vi.useFakeTimers()
    try {
      vi.setSystemTime(Date.now())
      const sealedExpiring = await sealPendingRefreshToken('secret', 'google-user', env, userId)
      vi.setSystemTime(Date.now() + 301_000)
      const expiredReq = new Request('https://example.com/auth/refresh', {
        method: 'POST',
        headers: { ...headers, Cookie: `${headers.Cookie}; ${makePendingRefreshCookie(sealedExpiring).split(';')[0]}`, Origin: 'https://example.com' },
        body: '{}',
      })
      const expiredRes = await onRequestPost({ env, request: expiredReq } as never)
      expect(expiredRes.status).toBe(401)
      expect(expiredRes.headers.get('Set-Cookie')).toContain('__Secure-linger_oauth_refresh=;')
    } finally {
      vi.useRealTimers()
      db.close()
    }
  })

  it('ignores non-__Secure- pending cookies on HTTPS and clears mismatched cookies when refreshing from the vault', async () => {
    const { env, db, headers, key, userId } = await createPasskeyTestEnv({ google_sub: 'google-user' })
    try {
      const envelope = await sealVaultValue(key, userId, 'google-refresh-token', { token: 'vault-refresh' })
      db.prepare('INSERT INTO google_refresh_vault (user_id, envelope, updated_at) VALUES (?, ?, ?)').run(userId, envelope, Date.now())
      mocks.id.mockResolvedValue({ sub: 'google-user' })
      mocks.access.mockResolvedValue(3600)
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ access_token: 'access', id_token: 'id', expires_in: 3600 }))
        .mockResolvedValueOnce(Response.json({ access_token: 'access', id_token: 'id', expires_in: 3600 }))
      vi.stubGlobal('fetch', fetchMock)

      const sealedForSelf = await sealPendingRefreshToken('tossed-refresh', 'google-user', env, userId)
      const nonSecureRes = await onRequestPost({
        env,
        request: new Request('https://example.com/auth/refresh', {
          method: 'POST',
          headers: { ...headers, Cookie: `${headers.Cookie}; linger_oauth_refresh=${encodeURIComponent(sealedForSelf)}`, Origin: 'https://example.com' },
          body: '{}',
        }),
      } as never)
      expect(nonSecureRes.status).toBe(200)
      expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('refresh_token')).toBe('vault-refresh')

      const sealedForOther = await sealPendingRefreshToken('other-refresh', 'other-user', env, userId)
      const mismatchWithVaultRes = await onRequestPost({
        env,
        request: new Request('https://example.com/auth/refresh', {
          method: 'POST',
          headers: { ...headers, Cookie: `${headers.Cookie}; ${makePendingRefreshCookie(sealedForOther).split(';')[0]}`, Origin: 'https://example.com' },
          body: '{}',
        }),
      } as never)
      expect(mismatchWithVaultRes.status).toBe(200)
      expect(mismatchWithVaultRes.headers.get('Set-Cookie')).toContain('__Secure-linger_oauth_refresh=;')
      expect(new URLSearchParams(fetchMock.mock.calls[1][1].body).get('refresh_token')).toBe('vault-refresh')
    } finally { db.close() }
  })

  it('clears saved credentials when a Google security event revokes sessions', async () => {
    const { env, db, userId } = await createPasskeyTestEnv({ google_sub: 'google-user' }, { riscPepper: 'test-risc-pepper-value-at-least-32-chars' })
    db.prepare('INSERT INTO google_refresh_vault (user_id, envelope, updated_at) VALUES (?, ?, ?)').run(userId, 'v1.ciphertext', Date.now())
    await applyRiscEvent('event-a', Date.now() + 1000, ['google-user'], env)
    expect(db.prepare('SELECT COUNT(*) AS n FROM google_refresh_vault').get()).toEqual({ n: 0 })
    db.close()
  })

  it('requires Google reconnection when the refresh token is rejected', async () => {
    const { env, db, headers, userId, key } = await createPasskeyTestEnv({ google_sub: 'google-user' })
    const envelope = await sealVaultValue(key, userId, 'google-refresh-token', { token: 'revoked' })
    db.prepare('INSERT INTO google_refresh_vault (user_id, envelope, updated_at) VALUES (?, ?, ?)').run(userId, envelope, Date.now())
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 400 })))
    const request = new Request('https://example.com/auth/refresh', { method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body: '{}' })
    expect((await onRequestPost({ env, request } as never)).status).toBe(401)
    expect(db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId)).toEqual({ envelope })
    db.close()
  })

  it('rejects refresh attempts without the unlocked account key', async () => {
    const { env, db, headers } = await createPasskeyTestEnv({ google_sub: 'google-user' })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const request = new Request('https://example.com/auth/refresh', {
      method: 'POST', headers: { ...headers, Origin: 'https://example.com', 'X-Linger-Vault-Key': 'A'.repeat(43) }, body: '{}',
    })
    expect((await onRequestPost({ env, request } as never)).status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
    db.close()
  })

  it('does not save credentials when the session is revoked during Google refresh', async () => {
    const { env, db, headers, sessionId } = await createPasskeyTestEnv({ google_sub: 'google-user' })
    mocks.id.mockResolvedValue({ sub: 'google-user' })
    mocks.access.mockResolvedValue(3600)
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => {
      db.prepare('UPDATE auth_sessions SET revoked = 1 WHERE id = ?').run(await sessionStorageId(sessionId))
      return new Response(JSON.stringify({ access_token: 'access', id_token: 'id', expires_in: 3600 }))
    }))
    const sealed = await sealPendingRefreshToken('secret', 'google-user', env)
    const request = new Request('https://example.com/auth/refresh', {
      method: 'POST',
      headers: { ...headers, Cookie: `${headers.Cookie}; ${makePendingRefreshCookie(sealed).split(';')[0]}`, Origin: 'https://example.com' },
      body: '{}',
    })
    expect((await onRequestPost({ env, request } as never)).status).toBe(401)
    expect(db.prepare('SELECT COUNT(*) AS n FROM google_refresh_vault').get()).toEqual({ n: 0 })
    db.close()
  })
})
