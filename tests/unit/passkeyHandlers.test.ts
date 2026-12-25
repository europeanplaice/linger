import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPasskeyTestEnv as createBasePasskeyTestEnv } from '../helpers/passkeyAuth'
import { deferred } from '../helpers/deferred'

const webauthn = vi.hoisted(() => ({
  generateAuthenticationOptions: vi.fn(),
  generateRegistrationOptions: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
  verifyRegistrationResponse: vi.fn(),
}))

vi.mock('@simplewebauthn/server', () => webauthn)

import { addOptions, addVerify, deleteCredential, listCredentials, loginOptions, loginVerify, migrateVaultKeyDomain, registrationOptions, registrationVerify, renameCredential, revokeOtherSessions } from '../../functions/_shared/passkeys'
import { createPasskeySession, sessionStorageId } from '../../functions/_shared/authStore'
import { openVaultValue, sealVaultValue } from '../../functions/_shared/vaultCrypto'
import { onRequestPost as enableDeviceUnlock } from '../../functions/auth/passkey/device-unlock'
import { onRequestGet as passkeySessionGet } from '../../functions/auth/passkey/session'

const origin = 'https://example.com'
async function createPasskeyTestEnv(...args: Parameters<typeof createBasePasskeyTestEnv>) {
  const result = await createBasePasskeyTestEnv(...args)
  result.env.TURNSTILE_SECRET = 'test-secret'
  return result
}
const challenge = 'test-challenge-value'
const credentialId = 'credential-id-for-test'
const wrappedMasterKey = btoa(String.fromCharCode(...new Uint8Array(60)))
const prfSalt = btoa(String.fromCharCode(...new Uint8Array(32)))
const registrationResponse = {
  id: credentialId,
  rawId: credentialId,
  type: 'public-key',
  response: { attestationObject: 'attestation', clientDataJSON: 'client-data', transports: ['internal'] },
  clientExtensionResults: { prf: { enabled: true } },
}
const assertionResponse = {
  id: credentialId,
  rawId: credentialId,
  type: 'public-key',
  response: { authenticatorData: 'auth-data', clientDataJSON: 'client-data', signature: 'signature' },
  clientExtensionResults: { prf: { enabled: true } },
}

function base64url(value: string): string {
  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function request(path: string, body?: unknown, headers: HeadersInit = {}): Request {
  return new Request(`${origin}${path}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: (path.endsWith('/options') && path.includes('/register/')) || path.endsWith('/login/verify')
      ? JSON.stringify({ ...(body as object ?? {}), 'cf-turnstile-response': path.includes('/register/') ? 'register:example.com' : 'login:example.com' })
      : body === undefined ? undefined : JSON.stringify(body),
  })
}

function challengeCookie(response: Response): string {
  const cookie = response.headers.get('set-cookie') ?? ''
  return cookie.split(';', 1)[0]
}

async function grant(db: Awaited<ReturnType<typeof createPasskeyTestEnv>>['db'], sessionId: string, action: 'add' | 'delete') {
  db.prepare('INSERT OR REPLACE INTO passkey_management_grants (session_id, action, expires_at) VALUES (?, ?, ?)')
    .run(await sessionStorageId(sessionId), action, Date.now() + 60_000)
}

function seedCredential(db: Awaited<ReturnType<typeof createPasskeyTestEnv>>['db'], userId: string, counter = 1, id = credentialId) {
  db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at)
    VALUES (?, ?, ?, ?, '[]', ?, ?, ?)`)
    .run(id, userId, new Uint8Array([1, 2, 3]), counter, prfSalt, wrappedMasterKey, Date.now())
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('passkey handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const [action, hostname] = (init.body as URLSearchParams).get('response')!.split(':')
      return Response.json({ success: true, action, hostname })
    }))
    webauthn.generateRegistrationOptions.mockResolvedValue({ challenge, rp: { id: 'example.com' } })
    webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge, allowCredentials: [] })
    webauthn.verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: { credential: { id: credentialId, publicKey: new Uint8Array([1, 2, 3]), counter: 0 } },
    })
    webauthn.verifyAuthenticationResponse.mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 2 } })
  })

  it('requires a valid Turnstile result before completing login or starting registration', async () => {
    const { env, db } = await createPasskeyTestEnv()
    const bare = (token?: string) => new Request(`${origin}/auth/passkey/login/verify`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ response: assertionResponse, 'cf-turnstile-response': token }),
    })
    expect((await loginVerify(bare(), env)).status).toBe(403)
    const fetchMock = vi.mocked(fetch)
    for (const result of [
      { success: false, action: 'login', hostname: 'example.com' },
      { success: true, action: 'register', hostname: 'example.com' },
      { success: true, action: 'login', hostname: 'attacker.example' },
    ]) {
      fetchMock.mockResolvedValueOnce(Response.json(result))
      expect((await loginVerify(bare('login:example.com'), env)).status).toBe(403)
    }
    fetchMock.mockRejectedValueOnce(new Error('network failure'))
    expect((await registrationOptions(request('/auth/passkey/register/options'), env)).status).toBe(403)
    expect(db.prepare('SELECT COUNT(*) AS count FROM passkey_challenges').get()).toEqual({ count: 0 })
    db.close()
  })

  it('binds Siteverify to the configured frame hostname without changing the passkey origin', async () => {
    const { env, db } = await createPasskeyTestEnv()
    env.VITE_TURNSTILE_FRAME_ORIGIN = 'https://verify.example.com'
    expect((await registrationOptions(request('/auth/passkey/register/options'), env)).status).toBe(403)
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ success: true, action: 'register', hostname: 'verify.example.com' }))
    expect((await registrationOptions(request('/auth/passkey/register/options'), env)).status).toBe(200)
    db.close()
  })

  it('accepts the staging hostname only for the staging deployment', async () => {
    const staging = 'https://staging.linger.europeanplaice.com'
    const { env, db } = await createPasskeyTestEnv({}, { domain: staging })
    const stagingRequest = () => new Request(`${staging}/auth/passkey/register/options`, {
      method: 'POST', headers: { Origin: staging, 'Content-Type': 'application/json' },
      body: JSON.stringify({ 'cf-turnstile-response': 'register:staging.linger.europeanplaice.com' }),
    })
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ success: true, action: 'register', hostname: 'linger.europeanplaice.com' }))
    expect((await registrationOptions(stagingRequest(), env)).status).toBe(403)
    expect((await registrationOptions(stagingRequest(), env)).status).toBe(200)
    db.close()
  })

  it('stores credential names encrypted and binds each name to its credential', async () => {
    const { env, db, headers, userId, key } = await createPasskeyTestEnv()
    seedCredential(db, userId)
    seedCredential(db, userId, 1, 'backup')
    const response = await renameCredential(request('/auth/passkey/credentials/rename', { credentialId, name: '  Personal backup  ' }, headers), env)
    expect(response.status).toBe(200)
    const stored = db.prepare('SELECT name_envelope FROM passkey_credentials WHERE credential_id = ?').get(credentialId) as { name_envelope: string }
    expect(stored.name_envelope).toMatch(/^v1\./)
    expect(stored.name_envelope).not.toContain('Personal backup')
    expect(stored.name_envelope).not.toContain(key)
    // Copying ciphertext to another credential cannot move its label.
    db.prepare('UPDATE passkey_credentials SET name_envelope = ? WHERE credential_id = ?').run(stored.name_envelope, 'backup')
    const list = await (await listCredentials(request('/auth/passkey/credentials/list', {}, headers), env)).json() as { credentials: Array<{ credentialId: string; name?: string }> }
    expect(list.credentials.find(c => c.credentialId === credentialId)?.name).toBe('Personal backup')
    expect(list.credentials.find(c => c.credentialId === 'backup')?.name).toBeUndefined()
    db.close()
  })

  it('rejects unauthorized, cross-origin and invalid credential renames', async () => {
    const { env, db, headers, userId } = await createPasskeyTestEnv()
    seedCredential(db, userId)
    const body = { credentialId, name: 'Backup' }
    expect((await renameCredential(request('/auth/passkey/credentials/rename', body), env)).status).toBe(401)
    expect((await renameCredential(request('/auth/passkey/credentials/rename', body, { ...headers, Origin: 'https://attacker.example' }), env)).status).toBe(403)
    expect((await renameCredential(request('/auth/passkey/credentials/rename', body, { ...headers, 'X-Linger-Vault-Key': 'wrong-key' }), env)).status).toBe(401)
    expect((await renameCredential(request('/auth/passkey/credentials/rename', body, { ...headers, 'X-Linger-Vault-User': 'other' }), env)).status).toBe(401)
    for (const name of ['', ' ', 'x'.repeat(81), 'bad\nname']) expect((await renameCredential(request('/auth/passkey/credentials/rename', { credentialId, name }, headers), env)).status).toBe(400)
    const otherUser = crypto.randomUUID()
    db.prepare('INSERT INTO passkey_users (id, created_at) VALUES (?, ?)').run(otherUser, Date.now())
    seedCredential(db, otherUser, 1, 'other-credential')
    expect((await renameCredential(request('/auth/passkey/credentials/rename', { credentialId: 'other-credential', name: 'Forged' }, headers), env)).status).toBe(409)
    expect(db.prepare('SELECT name_envelope FROM passkey_credentials WHERE credential_id = ?').get('other-credential')).toMatchObject({ name_envelope: null })
    db.close()
  })

  it('rechecks session revocation atomically before committing a credential name', async () => {
    const { env, db, headers, userId } = await createPasskeyTestEnv()
    seedCredential(db, userId)
    const prepare = env.AUTH_DB!.prepare.bind(env.AUTH_DB)
    const spy = vi.spyOn(env.AUTH_DB!, 'prepare').mockImplementation(sql => {
      if (sql.startsWith('UPDATE passkey_credentials SET name_envelope')) db.prepare('UPDATE auth_sessions SET revoked = 1').run()
      return prepare(sql)
    })
    try {
      expect((await renameCredential(request('/auth/passkey/credentials/rename', { credentialId, name: 'Too late' }, headers), env)).status).toBe(409)
      expect(db.prepare('SELECT name_envelope FROM passkey_credentials WHERE credential_id = ?').get(credentialId)).toMatchObject({ name_envelope: null })
    } finally { spy.mockRestore(); db.close() }
  })

  it('rejects a cross-origin options request before writing a challenge', async () => {
    const { env, db } = await createPasskeyTestEnv()
    const response = await registrationOptions(request('/auth/passkey/register/options', {}, { Origin: 'https://attacker.example' }), env)
    expect(response.status).toBe(403)
    expect(db.prepare('SELECT COUNT(*) AS count FROM passkey_challenges').get()).toEqual({ count: 0 })
    db.close()
  })

  it('accepts the explicit localhost Vite proxy origin during development', async () => {
    const { env, db } = await createPasskeyTestEnv({}, { domain: 'http://localhost:8788' })
    const proxiedRequest = new Request('http://localhost:8788/auth/passkey/register/options', {
      method: 'POST',
      headers: { Origin: 'http://localhost:5173', 'Sec-Fetch-Site': 'same-site' },
      body: JSON.stringify({ 'cf-turnstile-response': 'register:localhost' }),
    })
    expect((await registrationOptions(proxiedRequest, env)).status).toBe(200)
    db.close()
  })

  it('uses a distinct nonpersonal credential label for each vault', async () => {
    const { env, db } = await createPasskeyTestEnv()
    const response = await registrationOptions(request('/auth/passkey/register/options', {}), env)
    const { userId } = await response.json() as { userId: string }
    const registrationArgs = webauthn.generateRegistrationOptions.mock.calls[0][0]
    const prefix = userId.slice(0, 8)
    expect(registrationArgs.userName).toBe(`Linger-${prefix}`)
    expect(registrationArgs.userDisplayName).toBe(`Linger (${prefix})`)
    expect(registrationArgs.userName).not.toMatch(/@|google/i)
    db.close()
  })

  it('verifies WebAuthn against the browser origin behind the Pages proxy', async () => {
    const { env, db } = await createPasskeyTestEnv({}, { domain: 'http://localhost:8788' })
    const proxyRequest = (path: string, body?: unknown, headers: HeadersInit = {}) => new Request(`http://localhost:8788${path}`, {
      method: 'POST',
      headers: { Origin: 'http://localhost:5173', 'Sec-Fetch-Site': 'same-site', 'Content-Type': 'application/json', ...headers },
      body: path.endsWith('/register/options') ? JSON.stringify({ 'cf-turnstile-response': 'register:localhost' }) : body === undefined ? undefined : JSON.stringify(body),
    })
    const optionsResponse = await registrationOptions(proxyRequest('/auth/passkey/register/options', {}), env)
    const options = await optionsResponse.json() as { userId: string; prfSalt: string }
    const key = btoa(String.fromCharCode(...new Uint8Array(32))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const response = await registrationVerify(proxyRequest('/auth/passkey/register/verify', {
      response: registrationResponse,
      assertion: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(options.userId) } },
      wrappedMasterKey, prfSalt: options.prfSalt,
    }, {
      Cookie: challengeCookie(optionsResponse),
      'X-Linger-Vault-Key': key, 'X-Linger-Vault-User': options.userId,
    }), env)
    expect(response.status).toBe(200)
    expect(webauthn.verifyRegistrationResponse).toHaveBeenCalledWith(expect.objectContaining({ expectedOrigin: 'http://localhost:5173', expectedRPID: 'localhost' }))
    expect(webauthn.verifyAuthenticationResponse).toHaveBeenCalledWith(expect.objectContaining({ expectedOrigin: 'http://localhost:5173', expectedRPID: 'localhost' }))
    db.close()
  })

  it('binds registration to the browser challenge cookie and consumes it once', async () => {
    const { env, db } = await createPasskeyTestEnv()
    const options = await registrationOptions(request('/auth/passkey/register/options', {}), env)
    const data = await options.json() as { userId: string; prfSalt: string }
    const key = btoa(String.fromCharCode(...new Uint8Array(32))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const body = {
      response: { ...registrationResponse, clientExtensionResults: { prf: { enabled: true } } },
      assertion: {
        ...assertionResponse,
        response: { ...assertionResponse.response, userHandle: null },
        clientExtensionResults: { prf: { enabled: true, results: { first: 'PRF_OUTPUT_MUST_NOT_PERSIST' } } },
      },
      wrappedMasterKey, prfSalt: data.prfSalt,
    }
    const headers = { 'X-Linger-Vault-Key': key, 'X-Linger-Vault-User': data.userId }
    const missingCookie = await registrationVerify(request('/auth/passkey/register/verify', body, headers), env)
    expect(missingCookie.status).toBe(400)
    expect(db.prepare('SELECT COUNT(*) AS count FROM passkey_users WHERE id = ?').get(data.userId)).toEqual({ count: 0 })

    const cookie = challengeCookie(options)
    const verified = await registrationVerify(request('/auth/passkey/register/verify', body, { ...headers, Cookie: cookie }), env)
    expect(verified.status, await verified.clone().text()).toBe(200)
    expect(webauthn.verifyRegistrationResponse).toHaveBeenCalledWith(expect.objectContaining({
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: 'example.com',
      requireUserVerification: true,
    }))
    const stored = db.prepare('SELECT credential_id, prf_salt, wrapped_master_key FROM passkey_credentials WHERE credential_id = ?').get(credentialId)
    expect(stored).toMatchObject({ credential_id: credentialId, prf_salt: data.prfSalt, wrapped_master_key: wrappedMasterKey })
    expect(JSON.stringify(stored)).not.toContain('PRF_OUTPUT_MUST_NOT_PERSIST')

    const replay = await registrationVerify(request('/auth/passkey/register/verify', body, { ...headers, Cookie: cookie }), env)
    expect(replay.status).toBe(400)
    expect(db.prepare('SELECT COUNT(*) AS count FROM passkey_credentials WHERE credential_id = ?').get(credentialId)).toEqual({ count: 1 })
    db.close()
  })

  it('uses discoverable authentication with required verification and creates only a user-bound session', async () => {
    const { env, db, userId } = await createPasskeyTestEnv()
    const now = Date.now()
    db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at)
      VALUES (?, ?, ?, 1, '[]', ?, ?, ?)`)
      .run(credentialId, userId, new Uint8Array([1, 2, 3]), prfSalt, wrappedMasterKey, now)

    const optionsResponse = await loginOptions(request('/auth/passkey/login/options', {}), env)
    expect(optionsResponse.status).toBe(200)
    expect(webauthn.generateAuthenticationOptions).toHaveBeenCalledWith(expect.objectContaining({
      rpID: 'example.com', userVerification: 'required', allowCredentials: [],
    }))
    const verified = await loginVerify(request('/auth/passkey/login/verify', {
      response: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
      rememberDays: 7,
    }, { Cookie: challengeCookie(optionsResponse) }), env)
    expect(verified.status).toBe(200)
    expect(await verified.json()).toMatchObject({ userId, credentialId, wrapper: { wrappedMasterKey, prfSalt } })
    expect(webauthn.verifyAuthenticationResponse).toHaveBeenCalledWith(expect.objectContaining({
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: 'example.com',
      requireUserVerification: true,
    }))
    expect(verified.headers.get('set-cookie')).toContain('linger_session=')
    expect(db.prepare('SELECT device_unlock_confirmed_days FROM auth_sessions WHERE credential_id = ?').get(credentialId))
      .toEqual({ device_unlock_confirmed_days: 7 })
    db.close()
  })

  it('confirms an unlock duration only with a credential for the active session and consumes that confirmation on save', async () => {
    const { env, db, headers, userId, sessionId } = await createPasskeyTestEnv()
    try {
      seedCredential(db, userId)
      db.prepare('UPDATE auth_sessions SET credential_id = ? WHERE id = ?').run(credentialId, await sessionStorageId(sessionId))
      const otherSession = 'other-session'
      await createPasskeySession(otherSession, userId, env, credentialId)
      const options = () => loginOptions(request('/auth/passkey/login/options', { deviceUnlockDays: 1 }, headers), env)
      const verify = (cookie: string, activeCookie = headers.Cookie) => loginVerify(request('/auth/passkey/login/verify', {
        deviceUnlock: true,
        response: { ...assertionResponse, clientExtensionResults: {} },
      }, { ...headers, Cookie: `${activeCookie}; ${cookie}` }), env)
      const issue = (days: number) => enableDeviceUnlock({
        env, request: request('/auth/passkey/device-unlock', { days, id: crypto.randomUUID() }, headers),
      } as never)

      expect((await issue(1)).status).toBe(401)
      const mismatched = await options()
      expect(mismatched.status).toBe(200)
      expect(webauthn.generateAuthenticationOptions).toHaveBeenLastCalledWith(expect.objectContaining({
        userVerification: 'required', allowCredentials: [{ id: credentialId }],
      }))
      expect((await verify(challengeCookie(mismatched), `linger_session=${otherSession}`)).status).toBe(401)
      expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled()

      const current = await options()
      const verified = await verify(challengeCookie(current))
      expect(verified.status).toBe(200)
      expect(verified.headers.get('set-cookie')).not.toContain('linger_session=')
      expect((await verify(challengeCookie(current))).status).toBe(400)
      expect((await issue(7)).status).toBe(401)
      expect((await issue(1)).status).toBe(200)
      expect((await issue(1)).status).toBe(401)
    } finally { db.close() }
  })

  it.each([2, 1, 0])('rejects a non-advancing signature counter of %i without issuing a session', async nextCounter => {
    const { env, db, userId } = await createPasskeyTestEnv()
    try {
      seedCredential(db, userId, 2)
      const sessionsBefore = db.prepare('SELECT * FROM auth_sessions').all()
      const options = await loginOptions(request('/auth/passkey/login/options'), env)
      webauthn.verifyAuthenticationResponse.mockResolvedValueOnce({ verified: true, authenticationInfo: { newCounter: nextCounter } })
      const result = await loginVerify(request('/auth/passkey/login/verify', {
        response: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
      }, { Cookie: challengeCookie(options) }), env)
      expect(result.status).toBe(401)
      expect(result.headers.get('set-cookie')).not.toContain('linger_session=')
      expect(db.prepare('SELECT counter FROM passkey_credentials WHERE credential_id = ?').get(credentialId)).toEqual({ counter: 2 })
      expect(db.prepare('SELECT * FROM auth_sessions').all()).toEqual(sessionsBefore)
    } finally { db.close() }
  })

  it('allows repeated logins with an authenticator that always reports a zero counter', async () => {
    const { env, db, userId } = await createPasskeyTestEnv()
    try {
      seedCredential(db, userId, 0)
      webauthn.verifyAuthenticationResponse.mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 0 } })
      for (let attempt = 0; attempt < 2; attempt++) {
        const options = await loginOptions(request('/auth/passkey/login/options'), env)
        const result = await loginVerify(request('/auth/passkey/login/verify', {
          response: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
        }, { Cookie: challengeCookie(options) }), env)
        expect(result.status).toBe(200)
        expect(result.headers.get('set-cookie')).toContain('linger_session=')
      }
      expect(db.prepare('SELECT counter FROM passkey_credentials WHERE credential_id = ?').get(credentialId)).toEqual({ counter: 0 })
      expect(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 3 })
    } finally { db.close() }
  })

  it('issues only one session when simultaneous assertions race to update the same counter', async () => {
    const { env, db, userId } = await createPasskeyTestEnv()
    const entered = deferred<void>()
    const release = deferred<void>()
    try {
      seedCredential(db, userId)
      const firstOptions = await loginOptions(request('/auth/passkey/login/options'), env)
      const secondOptions = await loginOptions(request('/auth/passkey/login/options'), env)
      webauthn.verifyAuthenticationResponse.mockImplementationOnce(async () => {
        entered.resolve()
        await release.promise
        return { verified: true, authenticationInfo: { newCounter: 2 } }
      })
      const body = { response: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } } }
      const first = loginVerify(request('/auth/passkey/login/verify', body, { Cookie: challengeCookie(firstOptions) }), env)
      await entered.promise
      const winner = await loginVerify(request('/auth/passkey/login/verify', body, { Cookie: challengeCookie(secondOptions) }), env)
      release.resolve()
      const loser = await first
      expect(winner.status).toBe(200)
      expect(winner.headers.get('set-cookie')).toContain('linger_session=')
      expect(loser.status).toBe(401)
      expect(loser.headers.get('set-cookie')).not.toContain('linger_session=')
      expect(db.prepare('SELECT counter FROM passkey_credentials WHERE credential_id = ?').get(credentialId)).toEqual({ counter: 2 })
      expect(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 2 })
    } finally { release.resolve(); db.close() }
  })

  it('rejects a login challenge exactly at its expiry without checking WebAuthn or issuing a session', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-10T00:00:00Z'))
    const { env, db, userId } = await createPasskeyTestEnv()
    try {
      seedCredential(db, userId)
      const options = await loginOptions(request('/auth/passkey/login/options'), env)
      const expiresAt = db.prepare('SELECT expires_at FROM passkey_challenges').get() as { expires_at: number }
      vi.setSystemTime(expiresAt.expires_at)
      const result = await loginVerify(request('/auth/passkey/login/verify', {
        response: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
      }, { Cookie: challengeCookie(options) }), env)
      expect(result.status).toBe(400)
      expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled()
      expect(result.headers.get('set-cookie')).toContain('Max-Age=0')
      expect(result.headers.get('set-cookie')).not.toContain('linger_session=')
      expect(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 1 })
    } finally { db.close() }
  })

  it('does not accept a registration challenge for login or consume it for the wrong purpose', async () => {
    const { env, db, userId } = await createPasskeyTestEnv()
    try {
      seedCredential(db, userId)
      const options = await registrationOptions(request('/auth/passkey/register/options'), env)
      const challengeBefore = db.prepare('SELECT * FROM passkey_challenges').all()
      const result = await loginVerify(request('/auth/passkey/login/verify', {
        response: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
      }, { Cookie: challengeCookie(options) }), env)
      expect(result.status).toBe(400)
      expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled()
      expect(db.prepare('SELECT * FROM passkey_challenges').all()).toEqual(challengeBefore)
      expect(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 1 })
    } finally { db.close() }
  })

  it.each(['add', 'delete'] as const)('rejects a %s management grant exactly at its expiry', async action => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-10T00:00:00Z'))
    const { env, db, headers, userId, sessionId } = await createPasskeyTestEnv()
    try {
      seedCredential(db, userId)
      seedCredential(db, userId, 1, 'other-credential')
      const credentialsBefore = db.prepare('SELECT * FROM passkey_credentials').all()
      await grant(db, sessionId, action)
      vi.setSystemTime(Date.now() + 60_000)
      const result = action === 'add'
        ? await addOptions(request('/auth/passkey/add/options', {}, headers), env)
        : await deleteCredential(request('/auth/passkey/credentials/delete', { credentialId: 'other-credential' }, headers), env)
      expect(result.status).toBe(401)
      expect(webauthn.generateRegistrationOptions).not.toHaveBeenCalled()
      expect(db.prepare('SELECT COUNT(*) AS n FROM passkey_challenges').get()).toEqual({ n: 0 })
      expect(db.prepare('SELECT * FROM passkey_credentials').all()).toEqual(credentialsBefore)
    } finally { db.close() }
  })

  it.each(['add', 'delete'] as const)('does not allow a %s grant to authorize the other management action', async action => {
    const { env, db, headers, userId, sessionId } = await createPasskeyTestEnv()
    try {
      seedCredential(db, userId)
      seedCredential(db, userId, 1, 'other-credential')
      const credentialsBefore = db.prepare('SELECT * FROM passkey_credentials').all()
      await grant(db, sessionId, action)
      const result = action === 'add'
        ? await deleteCredential(request('/auth/passkey/credentials/delete', { credentialId: 'other-credential' }, headers), env)
        : await addOptions(request('/auth/passkey/add/options', {}, headers), env)
      expect(result.status).toBe(401)
      expect(db.prepare('SELECT * FROM passkey_credentials').all()).toEqual(credentialsBefore)
      expect(db.prepare('SELECT COUNT(*) AS n FROM passkey_challenges').get()).toEqual({ n: 0 })
      expect(db.prepare('SELECT action FROM passkey_management_grants WHERE session_id = ?').get(await sessionStorageId(sessionId))).toEqual({ action })
    } finally { db.close() }
  })

  it('requires a fresh, single-use assertion for credential management', async () => {
    const { env, db, headers, userId } = await createPasskeyTestEnv()
    db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at)
      VALUES (?, ?, ?, 1, '[]', ?, ?, ?)`).run(credentialId, userId, new Uint8Array([1]), prfSalt, wrappedMasterKey, Date.now())
    expect((await addOptions(request('/auth/passkey/add/options', {}, headers), env)).status).toBe(401)
    const options = await loginOptions(request('/auth/passkey/login/options', {}), env)
    const proof = await loginVerify(request('/auth/passkey/login/verify', {
      response: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
      managementAction: 'add',
    }, { ...headers, Cookie: `${headers.Cookie}; ${challengeCookie(options)}` }), env)
    expect(proof.status).toBe(200)
    expect(proof.headers.get('set-cookie')).not.toContain('linger_session=')
    expect((await addOptions(request('/auth/passkey/add/options', {}, headers), env)).status).toBe(200)
    expect((await addOptions(request('/auth/passkey/add/options', {}, headers), env)).status).toBe(401)
    db.close()
  })

  it('requires the decrypted existing profile before adding another passkey', async () => {
    const { env, db, headers, key, userId, sessionId } = await createPasskeyTestEnv({ google_sub: 'google-identity' })
    const invalid = await addOptions(request('/auth/passkey/add/options', {}, {
      Cookie: headers.Cookie, 'X-Linger-Vault-Key': key, 'X-Linger-Vault-User': 'another-user',
    }), env)
    expect(invalid.status).toBe(401)

    await grant(db, sessionId, 'add')
    const options = await addOptions(request('/auth/passkey/add/options', {}, {
      Cookie: headers.Cookie, 'X-Linger-Vault-Key': key, 'X-Linger-Vault-User': userId,
    }), env)
    expect(options.status).toBe(200)
    const data = await options.json() as { prfSalt: string }
    const result = await addVerify(request('/auth/passkey/add/verify', {
      response: registrationResponse,
      assertion: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
      wrappedMasterKey, prfSalt: data.prfSalt,
    }, { Cookie: `${headers.Cookie}; ${challengeCookie(options)}`, 'X-Linger-Vault-Key': key, 'X-Linger-Vault-User': userId }), env)
    expect(result.status).toBe(200)
    expect(db.prepare('SELECT user_id FROM passkey_credentials WHERE credential_id = ?').get(credentialId)).toEqual({ user_id: userId })
    db.close()
  })

  it('allows an omitted userHandle for the known credential used to add a passkey', async () => {
    const { env, db, headers, userId, sessionId } = await createPasskeyTestEnv()
    await grant(db, sessionId, 'add')
    const options = await addOptions(request('/auth/passkey/add/options', {}, headers), env)
    const data = await options.json() as { prfSalt: string }
    const result = await addVerify(request('/auth/passkey/add/verify', {
      response: registrationResponse,
      assertion: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: null } },
      wrappedMasterKey, prfSalt: data.prfSalt,
    }, { ...headers, Cookie: `${headers.Cookie}; ${challengeCookie(options)}` }), env)
    expect(result.status).toBe(200)
    expect(db.prepare('SELECT user_id FROM passkey_credentials WHERE credential_id = ?').get(credentialId)).toEqual({ user_id: userId })
    db.close()
  })

  it('rejects a present mismatched userHandle when adding a passkey', async () => {
    const { env, db, headers, sessionId } = await createPasskeyTestEnv()
    await grant(db, sessionId, 'add')
    const options = await addOptions(request('/auth/passkey/add/options', {}, headers), env)
    const data = await options.json() as { prfSalt: string }
    const result = await addVerify(request('/auth/passkey/add/verify', {
      response: registrationResponse,
      assertion: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url('wrong-user') } },
      wrappedMasterKey, prfSalt: data.prfSalt,
    }, { ...headers, Cookie: `${headers.Cookie}; ${challengeCookie(options)}` }), env)
    expect(result.status).toBe(400)
    expect(db.prepare('SELECT COUNT(*) AS count FROM passkey_credentials').get()).toEqual({ count: 0 })
    db.close()
  })

  it('does not add a credential if its session is revoked during WebAuthn verification', async () => {
    const { env, db, headers, userId, sessionId } = await createPasskeyTestEnv()
    await grant(db, sessionId, 'add')
    const options = await addOptions(request('/auth/passkey/add/options', {}, headers), env)
    const data = await options.json() as { prfSalt: string }
    webauthn.verifyAuthenticationResponse.mockImplementationOnce(async () => {
      db.prepare('UPDATE auth_sessions SET user_id = NULL, revoked = 1 WHERE id = ?').run(await sessionStorageId(sessionId))
      return { verified: true, authenticationInfo: { newCounter: 2 } }
    })
    const result = await addVerify(request('/auth/passkey/add/verify', {
      response: registrationResponse,
      assertion: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
      wrappedMasterKey, prfSalt: data.prfSalt,
    }, { ...headers, Cookie: `${headers.Cookie}; ${challengeCookie(options)}` }), env)
    expect(result.status).toBe(400)
    expect(db.prepare('SELECT COUNT(*) AS count FROM passkey_credentials').get()).toEqual({ count: 0 })
    db.close()
  })

  it('rejects an add-passkey challenge issued to a different session for the same user', async () => {
    const { env, db, headers, userId, sessionId } = await createPasskeyTestEnv()
    try {
      await grant(db, sessionId, 'add')
      const options = await addOptions(request('/auth/passkey/add/options', {}, headers), env)
      const data = await options.json() as { prfSalt: string }
      const otherSessionId = 'other-session-same-user'
      await createPasskeySession(otherSessionId, userId, env)
      const otherHeaders = {
        ...headers,
        Cookie: `linger_session=${otherSessionId}; ${challengeCookie(options)}`,
      }
      const result = await addVerify(request('/auth/passkey/add/verify', {
        response: registrationResponse,
        assertion: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
        wrappedMasterKey, prfSalt: data.prfSalt,
      }, otherHeaders), env)
      expect(result.status).toBe(400)
      expect(db.prepare('SELECT COUNT(*) AS count FROM passkey_credentials').get()).toEqual({ count: 0 })
    } finally {
      db.close()
    }
  })

  it('lists credentials and deletes another credential while protecting current and final credentials', async () => {
    const { env, db, headers, userId, sessionId, key } = await createPasskeyTestEnv()
    const otherCredentialId = 'other-credential-id'
    const now = Date.now()
    db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at)
      VALUES (?, ?, ?, 1, '[]', ?, ?, ?)`).run(credentialId, userId, new Uint8Array([1]), prfSalt, wrappedMasterKey, now)
    db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at)
      VALUES (?, ?, ?, 1, '[]', ?, ?, ?)`).run(otherCredentialId, userId, new Uint8Array([2]), prfSalt, wrappedMasterKey, now + 1)
    db.prepare('UPDATE auth_sessions SET credential_id = ? WHERE id = ?').run(credentialId, await sessionStorageId(sessionId))

    const listed = await listCredentials(request('/auth/passkey/credentials/list', {}, headers), env)
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual({
      credentials: [{ credentialId, createdAt: now }, { credentialId: otherCredentialId, createdAt: now + 1 }],
      currentCredentialId: credentialId,
    })
    const currentDelete = await deleteCredential(request('/auth/passkey/credentials/delete', { credentialId }, headers), env)
    expect(currentDelete.status).toBe(409)
    await grant(db, sessionId, 'delete')
    const lastDelete = await deleteCredential(request('/auth/passkey/credentials/delete', { credentialId: otherCredentialId }, headers), env)
    expect(lastDelete.status).toBe(200)
    expect(await lastDelete.json()).toEqual({ ok: true })
    expect(db.prepare('SELECT user_id, credential_id, revoked FROM auth_sessions WHERE id = ?').get(await sessionStorageId(sessionId)))
      .toEqual({ user_id: userId, credential_id: credentialId, revoked: 0 })
    expect(db.prepare('SELECT credential_id FROM passkey_credentials WHERE user_id = ?').all(userId)).toEqual([{ credential_id: credentialId }])

    const unboundSessionId = 'second-session'
    await createPasskeySession(unboundSessionId, userId, env)
    await grant(db, unboundSessionId, 'delete')
    const lastCredentialDelete = await deleteCredential(request('/auth/passkey/credentials/delete', { credentialId }, {
      ...headers, Cookie: `linger_session=${unboundSessionId}`,
    }), env)
    expect(lastCredentialDelete.status).toBe(409)
    expect(key).toBeTruthy()
    db.close()
  })

  it('notifies DIARY_WRITER to revoke WebSockets for sessions bound to a deleted credential', async () => {
    const { env, db, headers, userId, sessionId } = await createPasskeyTestEnv()
    const otherCredentialId = 'other-cred-ws'
    const now = Date.now()
    db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at)
      VALUES (?, ?, ?, 1, '[]', ?, ?, ?)`).run(credentialId, userId, new Uint8Array([1]), prfSalt, wrappedMasterKey, now)
    db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at)
      VALUES (?, ?, ?, 1, '[]', ?, ?, ?)`).run(otherCredentialId, userId, new Uint8Array([2]), prfSalt, wrappedMasterKey, now + 1)
    db.prepare('UPDATE auth_sessions SET credential_id = ? WHERE id = ?').run(credentialId, await sessionStorageId(sessionId))
    await createPasskeySession('other-cred-session', userId, env, otherCredentialId)
    await grant(db, sessionId, 'delete')

    const revokeSocketSession = vi.fn().mockResolvedValue(undefined)
    const notifySyncEvent = vi.fn().mockResolvedValue(undefined)
    const getByName = vi.fn().mockReturnValue({ revokeSocketSession, notifySyncEvent })
    const res = await deleteCredential(
      request('/auth/passkey/credentials/delete', { credentialId: otherCredentialId }, headers),
      { ...env, DIARY_WRITER: { getByName } as never },
    )
    expect(res.status).toBe(200)
    expect(getByName).toHaveBeenCalledWith(userId)
    expect(revokeSocketSession).toHaveBeenCalledWith(await sessionStorageId('other-cred-session'))
    expect(notifySyncEvent).toHaveBeenCalledWith(
      { type: 'PASSKEYS_UPDATED', action: 'deleted' },
      await sessionStorageId(sessionId),
    )
    db.close()
  })

  it('requires same origin, matching unlocked user, and a vault key for credential management', async () => {
    const { env, db, headers, userId } = await createPasskeyTestEnv()
    const addCredential = () => db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at)
      VALUES (?, ?, ?, 1, '[]', ?, ?, ?)`).run('listed-credential', userId, new Uint8Array([1]), prfSalt, wrappedMasterKey, Date.now())
    addCredential()
    expect((await listCredentials(request('/auth/passkey/credentials/list', {}, { ...headers, Origin: 'https://attacker.example' }), env)).status).toBe(403)
    expect((await listCredentials(request('/auth/passkey/credentials/list', {}, { ...headers, 'X-Linger-Vault-User': 'other-user' }), env)).status).toBe(401)
    expect((await listCredentials(request('/auth/passkey/credentials/list', {}, { Cookie: headers.Cookie, 'X-Linger-Vault-User': userId }), env)).status).toBe(401)
    db.close()
  })

  it('requires discoverable login userHandle to match and rejects deleted credential sessions', async () => {
    const { env, db, userId, key } = await createPasskeyTestEnv()
    db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at)
      VALUES (?, ?, ?, 1, '[]', ?, ?, ?)`).run(credentialId, userId, new Uint8Array([1]), prfSalt, wrappedMasterKey, Date.now())
    const options = await loginOptions(request('/auth/passkey/login/options', {}), env)
    const mismatch = await loginVerify(request('/auth/passkey/login/verify', {
      response: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url('wrong-user') } },
    }, { Cookie: challengeCookie(options) }), env)
    expect(mismatch.status).toBe(401)

    const options2 = await loginOptions(request('/auth/passkey/login/options', {}), env)
    const valid = await loginVerify(request('/auth/passkey/login/verify', {
      response: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
    }, { Cookie: challengeCookie(options2) }), env)
    expect(valid.status).toBe(200)
    const sessionCookie = valid.headers.get('set-cookie')?.match(/linger_session=([^;]+)/)?.[1]
    expect(sessionCookie).toBeTruthy()
    db.prepare('DELETE FROM passkey_credentials WHERE credential_id = ?').run(credentialId)
    const { readD1Session } = await import('../../functions/_shared/authStore')
    expect(await readD1Session(decodeURIComponent(sessionCookie!), { ...env, AUTH_DB: env.AUTH_DB! }, key)).toBeNull()
    db.close()
  })

  it('rate-limits unauthenticated login/options requests per hashed IP while exempting authenticated sessions', async () => {
    const { env, db, headers } = await createPasskeyTestEnv()
    try {
      const ip = '198.51.100.77'
      for (let i = 0; i < 20; i++) {
        const res = await loginOptions(request('/auth/passkey/login/options', undefined, { 'CF-Connecting-IP': ip }), env)
        expect(res.status).toBe(200)
      }
      const blocked = await loginOptions(request('/auth/passkey/login/options', undefined, { 'CF-Connecting-IP': ip }), env)
      expect(blocked.status).toBe(429)
      expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1)
      expect(db.prepare('SELECT COUNT(*) AS count FROM passkey_challenges').get()).toEqual({ count: 20 })
      expect(JSON.stringify(db.prepare('SELECT * FROM auth_rate_limits').all())).not.toContain(ip)

      // Authenticated management-verification login/options bypasses the unauthenticated IP cap.
      const authenticated = await loginOptions(request('/auth/passkey/login/options', undefined, { ...headers, 'CF-Connecting-IP': ip }), env)
      expect(authenticated.status).toBe(200)
    } finally {
      db.close()
    }
  })

  it('requires a fresh revoke_sessions passkey grant and revokes all other sessions for the user and notifies DIARY_WRITER', async () => {
    const { env, db, headers, userId, sessionId } = await createPasskeyTestEnv()
    try {
      await createPasskeySession('other-session-1', userId, env)
      await createPasskeySession('other-session-2', userId, env)
      const revokeSocketSessions = vi.fn().mockResolvedValue(undefined)
      const getByName = vi.fn().mockReturnValue({ revokeSocketSessions })

      const denied = await revokeOtherSessions(
        request('/auth/passkey/sessions/revoke-others', {}, headers),
        { ...env, DIARY_WRITER: { getByName } as never },
      )
      expect(denied.status).toBe(401)

      db.prepare('INSERT INTO passkey_management_grants (session_id, action, expires_at) VALUES (?, ?, ?)')
        .run(await sessionStorageId(sessionId), 'revoke_sessions', Date.now() + 60_000)

      const res = await revokeOtherSessions(
        request('/auth/passkey/sessions/revoke-others', {}, headers),
        { ...env, DIARY_WRITER: { getByName } as never },
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, revoked: 2 })
      expect(getByName).toHaveBeenCalledWith(userId)
      expect(revokeSocketSessions).toHaveBeenCalledWith(expect.arrayContaining([
        await sessionStorageId('other-session-1'),
        await sessionStorageId('other-session-2'),
      ]))
      expect(revokeSocketSessions.mock.calls[0][0]).toHaveLength(2)

      const active = db.prepare('SELECT id FROM auth_sessions WHERE user_id = ? AND revoked = 0').all(userId) as Array<{ id: string }>
      expect(active).toEqual([{ id: await sessionStorageId(sessionId) }])
    } finally {
      db.close()
    }
  })

  it('rejects unauthenticated loginVerify managementAction and deviceUnlock without consuming the challenge', async () => {
    const { env, db, userId } = await createPasskeyTestEnv()
    try {
      seedCredential(db, userId)
      const options = await loginOptions(request('/auth/passkey/login/options', {}), env)
      const cookie = challengeCookie(options)
      const before = db.prepare('SELECT COUNT(*) AS n FROM passkey_challenges').get() as { n: number }
      expect(before.n).toBe(1)

      const unauthManagement = await loginVerify(request('/auth/passkey/login/verify', {
        managementAction: 'add',
        response: { ...assertionResponse, response: { ...assertionResponse.response, userHandle: base64url(userId) } },
      }, { Cookie: cookie }), env)
      expect(unauthManagement.status).toBe(401)
      expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled()
      expect(db.prepare('SELECT COUNT(*) AS n FROM passkey_challenges').get()).toEqual({ n: 1 })

      const unauthDeviceUnlock = await loginVerify(request('/auth/passkey/login/verify', {
        deviceUnlock: true,
        response: { ...assertionResponse, clientExtensionResults: {} },
      }, { Cookie: cookie }), env)
      expect(unauthDeviceUnlock.status).toBe(401)
      expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled()
      expect(db.prepare('SELECT COUNT(*) AS n FROM passkey_challenges').get()).toEqual({ n: 1 })
    } finally {
      db.close()
    }
  })

  it('migrates legacy key_domain_version=1 accounts to domain-separated server keys', async () => {
    const { env, db, headers, userId, key: legacyKey } = await createPasskeyTestEnv()
    const serverKeyBytes = crypto.getRandomValues(new Uint8Array(32))
    const serverKey = btoa(String.fromCharCode(...serverKeyBytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const resetVaultMetadata = vi.fn().mockResolvedValue(undefined)
    env.DIARY_WRITER = { getByName: () => ({ resetVaultMetadata }) } as unknown as typeof env.DIARY_WRITER

    try {
      db.prepare('UPDATE passkey_users SET key_domain_version = 1 WHERE id = ?').run(userId)
      const refreshEnvelope = await sealVaultValue(legacyKey, userId, 'google-refresh-token', { token: 'legacy-refresh' })
      db.prepare('INSERT INTO google_refresh_vault (user_id, envelope, updated_at) VALUES (?, ?, ?)').run(userId, refreshEnvelope, Date.now())
      const nameEnvelope = await sealVaultValue(legacyKey, userId, `passkey-name:${credentialId}`, { name: 'My Laptop' })
      db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, name_envelope, created_at)
        VALUES (?, ?, ?, 1, '[]', ?, ?, ?, ?)`).run(credentialId, userId, new Uint8Array([1]), prfSalt, wrappedMasterKey, nameEnvelope, Date.now())

      const serverHeaders = { ...headers, 'X-Linger-Vault-Key': serverKey }
      const preCheck = await passkeySessionGet({ request: new Request(`${origin}/auth/passkey/session`, { headers: serverHeaders }), env } as unknown as Parameters<typeof passkeySessionGet>[0])
      expect(preCheck.status).toBe(409)
      expect(await preCheck.json()).toMatchObject({ code: 'vault_key_migration_required' })

      const wrongLegacyBytes = crypto.getRandomValues(new Uint8Array(32))
      const wrongLegacyKey = btoa(String.fromCharCode(...wrongLegacyBytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      const wrongLegacy = await migrateVaultKeyDomain(request('/auth/passkey/migrate-vault-key', { legacyVaultKey: wrongLegacyKey }, serverHeaders), env)
      expect(wrongLegacy.status).toBe(401)

      const migrated = await migrateVaultKeyDomain(request('/auth/passkey/migrate-vault-key', { legacyVaultKey: legacyKey }, serverHeaders), env)
      expect(migrated.status).toBe(200)
      expect(await migrated.json()).toEqual({ ok: true, migrated: true })
      expect(resetVaultMetadata).toHaveBeenCalledWith(userId)

      const userRow = db.prepare('SELECT key_domain_version, account_envelope FROM passkey_users WHERE id = ?').get(userId) as { key_domain_version: number; account_envelope: string }
      expect(userRow.key_domain_version).toBe(2)
      await expect(openVaultValue(serverKey, userId, 'account-metadata', userRow.account_envelope)).resolves.toBeDefined()

      const refreshRow = db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId) as { envelope: string }
      await expect(openVaultValue(serverKey, userId, 'google-refresh-token', refreshRow.envelope)).resolves.toEqual({ token: 'legacy-refresh' })

      const credRow = db.prepare('SELECT name_envelope FROM passkey_credentials WHERE credential_id = ?').get(credentialId) as { name_envelope: string }
      await expect(openVaultValue(serverKey, userId, `passkey-name:${credentialId}`, credRow.name_envelope)).resolves.toEqual({ name: 'My Laptop' })

      const postCheck = await passkeySessionGet({ request: new Request(`${origin}/auth/passkey/session`, { headers: serverHeaders }), env } as unknown as Parameters<typeof passkeySessionGet>[0])
      expect(postCheck.status).toBe(200)

      const idempotent = await migrateVaultKeyDomain(request('/auth/passkey/migrate-vault-key', { legacyVaultKey: legacyKey }, serverHeaders), env)
      expect(idempotent.status).toBe(200)
      expect(await idempotent.json()).toEqual({ ok: true, migrated: false })
    } finally {
      db.close()
    }
  })

  it('does not let damaged refresh or name envelopes block vault migration', async () => {
    const { env, db, headers, userId, key: legacyKey } = await createPasskeyTestEnv()
    const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const serverKey = randomKey()
    const otherKey = randomKey()

    try {
      db.prepare('UPDATE passkey_users SET key_domain_version = 1 WHERE id = ?').run(userId)
      const badRefresh = await sealVaultValue(otherKey, userId, 'google-refresh-token', { token: 'unreadable' })
      db.prepare('INSERT INTO google_refresh_vault (user_id, envelope, updated_at) VALUES (?, ?, ?)').run(userId, badRefresh, Date.now())
      const badName = await sealVaultValue(otherKey, userId, `passkey-name:${credentialId}`, { name: 'unreadable' })
      db.prepare(`INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, name_envelope, created_at)
        VALUES (?, ?, ?, 1, '[]', ?, ?, ?, ?)`).run(credentialId, userId, new Uint8Array([1]), prfSalt, wrappedMasterKey, badName, Date.now())

      const serverHeaders = { ...headers, 'X-Linger-Vault-Key': serverKey }
      const migrated = await migrateVaultKeyDomain(request('/auth/passkey/migrate-vault-key', { legacyVaultKey: legacyKey }, serverHeaders), env)
      expect(migrated.status).toBe(200)
      expect(await migrated.json()).toEqual({ ok: true, migrated: true })

      const userRow = db.prepare('SELECT key_domain_version, account_envelope FROM passkey_users WHERE id = ?').get(userId) as { key_domain_version: number; account_envelope: string }
      expect(userRow.key_domain_version).toBe(2)
      await expect(openVaultValue(serverKey, userId, 'account-metadata', userRow.account_envelope)).resolves.toBeDefined()
      // The unreadable refresh token is dropped for re-consent and the
      // unreadable label cleared, instead of bricking every later login.
      expect(db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId)).toBeUndefined()
      expect(db.prepare('SELECT name_envelope FROM passkey_credentials WHERE credential_id = ?').get(credentialId)).toEqual({ name_envelope: null })
    } finally {
      db.close()
    }
  })

  it('does not overwrite a refresh token rotated while migration is in flight', async () => {
    const { env, db, headers, userId, key: legacyKey } = await createPasskeyTestEnv()
    const serverKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

    try {
      db.prepare('UPDATE passkey_users SET key_domain_version = 1 WHERE id = ?').run(userId)
      const originalEnvelope = await sealVaultValue(legacyKey, userId, 'google-refresh-token', { token: 'original' })
      db.prepare('INSERT INTO google_refresh_vault (user_id, envelope, updated_at) VALUES (?, ?, ?)').run(userId, originalEnvelope, Date.now())
      const rotatedEnvelope = await sealVaultValue(legacyKey, userId, 'google-refresh-token', { token: 'rotated' })

      // Simulate /auth/refresh rotating the token after migration has read
      // the row but before its batch commits: the reseal must not overwrite
      // the newer envelope with the stale one.
      const originalPrepare = env.AUTH_DB!.prepare.bind(env.AUTH_DB)
      let rotated = false
      env.AUTH_DB = {
        ...env.AUTH_DB,
        prepare(sql: string) {
          const statement = originalPrepare(sql)
          if (!rotated && sql.includes('SELECT envelope FROM google_refresh_vault')) {
            const mutable = statement as unknown as { first: (...args: unknown[]) => Promise<unknown> }
            const readRow = mutable.first.bind(mutable)
            mutable.first = async (...args: unknown[]) => {
              const row = await readRow(...args)
              rotated = true
              db.prepare('UPDATE google_refresh_vault SET envelope = ? WHERE user_id = ?').run(rotatedEnvelope, userId)
              return row
            }
          }
          return statement
        },
      } as typeof env.AUTH_DB

      const serverHeaders = { ...headers, 'X-Linger-Vault-Key': serverKey }
      const migrated = await migrateVaultKeyDomain(request('/auth/passkey/migrate-vault-key', { legacyVaultKey: legacyKey }, serverHeaders), env)
      expect(rotated).toBe(true)
      expect(migrated.status).toBe(200)
      expect(await migrated.json()).toEqual({ ok: true, migrated: true })

      const refreshRow = db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId) as { envelope: string }
      expect(refreshRow.envelope).toBe(rotatedEnvelope)
      await expect(openVaultValue(legacyKey, userId, 'google-refresh-token', refreshRow.envelope)).resolves.toEqual({ token: 'rotated' })
    } finally {
      db.close()
    }
  })

  it('does not partially update google_refresh_vault when passkey_users revision changes before batch commit', async () => {
    const { env, db, headers, userId, key: legacyKey } = await createPasskeyTestEnv()
    const serverKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

    try {
      db.prepare('UPDATE passkey_users SET key_domain_version = 1 WHERE id = ?').run(userId)
      const originalEnvelope = await sealVaultValue(legacyKey, userId, 'google-refresh-token', { token: 'original' })
      db.prepare('INSERT INTO google_refresh_vault (user_id, envelope, updated_at) VALUES (?, ?, ?)').run(userId, originalEnvelope, Date.now())

      const originalPrepare = env.AUTH_DB!.prepare.bind(env.AUTH_DB)
      let bumped = false
      env.AUTH_DB = {
        ...env.AUTH_DB,
        prepare(sql: string) {
          const statement = originalPrepare(sql)
          if (!bumped && sql.includes('SELECT envelope FROM google_refresh_vault')) {
            const mutable = statement as unknown as { first: (...args: unknown[]) => Promise<unknown> }
            const readRow = mutable.first.bind(mutable)
            mutable.first = async (...args: unknown[]) => {
              const row = await readRow(...args)
              bumped = true
              db.prepare('UPDATE passkey_users SET revision = revision + 1 WHERE id = ?').run(userId)
              return row
            }
          }
          return statement
        },
      } as typeof env.AUTH_DB

      const serverHeaders = { ...headers, 'X-Linger-Vault-Key': serverKey }
      const migrated = await migrateVaultKeyDomain(request('/auth/passkey/migrate-vault-key', { legacyVaultKey: legacyKey }, serverHeaders), env)
      expect(bumped).toBe(true)
      expect(migrated.status).toBe(409)

      const refreshRow = db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId) as { envelope: string }
      expect(refreshRow.envelope).toBe(originalEnvelope)
      const userRow = db.prepare('SELECT key_domain_version FROM passkey_users WHERE id = ?').get(userId) as { key_domain_version: number }
      expect(userRow.key_domain_version).toBe(1)
    } finally {
      db.close()
    }
  })

  it('does not commit vault key migration if the session is revoked before batch commit', async () => {
    const { env, db, headers, userId, sessionId, key: legacyKey } = await createPasskeyTestEnv()
    const serverKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

    try {
      db.prepare('UPDATE passkey_users SET key_domain_version = 1 WHERE id = ?').run(userId)
      const originalEnvelope = await sealVaultValue(legacyKey, userId, 'google-refresh-token', { token: 'original' })
      db.prepare('INSERT INTO google_refresh_vault (user_id, envelope, updated_at) VALUES (?, ?, ?)').run(userId, originalEnvelope, Date.now())

      const originalPrepare = env.AUTH_DB!.prepare.bind(env.AUTH_DB)
      const storageId = await sessionStorageId(sessionId)
      let revoked = false
      env.AUTH_DB = {
        ...env.AUTH_DB,
        prepare(sql: string) {
          const statement = originalPrepare(sql)
          if (!revoked && sql.includes('SELECT envelope FROM google_refresh_vault')) {
            const mutable = statement as unknown as { first: (...args: unknown[]) => Promise<unknown> }
            const readRow = mutable.first.bind(mutable)
            mutable.first = async (...args: unknown[]) => {
              const row = await readRow(...args)
              revoked = true
              db.prepare('UPDATE auth_sessions SET revoked = 1, user_id = NULL WHERE id = ?').run(storageId)
              return row
            }
          }
          return statement
        },
      } as typeof env.AUTH_DB

      const serverHeaders = { ...headers, 'X-Linger-Vault-Key': serverKey }
      const migrated = await migrateVaultKeyDomain(request('/auth/passkey/migrate-vault-key', { legacyVaultKey: legacyKey }, serverHeaders), env)
      expect(revoked).toBe(true)
      expect(migrated.status).toBe(401)

      const refreshRow = db.prepare('SELECT envelope FROM google_refresh_vault WHERE user_id = ?').get(userId) as { envelope: string }
      expect(refreshRow.envelope).toBe(originalEnvelope)
      const userRow = db.prepare('SELECT key_domain_version FROM passkey_users WHERE id = ?').get(userId) as { key_domain_version: number }
      expect(userRow.key_domain_version).toBe(1)
    } finally {
      db.close()
    }
  })

  it('repairs a v2 row still sealed with the legacy key via migration', async () => {
    const { env, db, headers, userId, key: legacyKey } = await createPasskeyTestEnv()
    const serverKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

    try {
      // Simulate a pre-upgrade client whose registration was recorded as
      // v2 even though its profile was sealed with the raw master key.
      db.prepare('UPDATE passkey_users SET key_domain_version = 2 WHERE id = ?').run(userId)
      const serverHeaders = { ...headers, 'X-Linger-Vault-Key': serverKey }

      const mismatch = await passkeySessionGet({ request: new Request(`${origin}/auth/passkey/session`, { headers: serverHeaders }), env } as unknown as Parameters<typeof passkeySessionGet>[0])
      expect(mismatch.status).toBe(401)
      expect(await mismatch.json()).toMatchObject({ code: 'vault_key_mismatch' })

      const migrated = await migrateVaultKeyDomain(request('/auth/passkey/migrate-vault-key', { legacyVaultKey: legacyKey }, serverHeaders), env)
      expect(migrated.status).toBe(200)
      expect(await migrated.json()).toEqual({ ok: true, migrated: true })

      const userRow = db.prepare('SELECT key_domain_version, account_envelope FROM passkey_users WHERE id = ?').get(userId) as { key_domain_version: number; account_envelope: string }
      expect(userRow.key_domain_version).toBe(2)
      await expect(openVaultValue(serverKey, userId, 'account-metadata', userRow.account_envelope)).resolves.toBeDefined()

      const postCheck = await passkeySessionGet({ request: new Request(`${origin}/auth/passkey/session`, { headers: serverHeaders }), env } as unknown as Parameters<typeof passkeySessionGet>[0])
      expect(postCheck.status).toBe(200)
    } finally {
      db.close()
    }
  })

  it('stores and returns client-encrypted v1 passkey labels without decrypting them', async () => {
    const { env, db, headers, userId } = await createPasskeyTestEnv()
    seedCredential(db, userId)
    const clientEnvelope = 'v1.AQIDBAUGBwgJCgsM.AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRob'
    try {
      const bothRejected = await renameCredential(request('/auth/passkey/credentials/rename', { credentialId, name: 'Plain', nameEnvelope: clientEnvelope }, headers), env)
      expect(bothRejected.status).toBe(400)

      const invalidRejected = await renameCredential(request('/auth/passkey/credentials/rename', { credentialId, nameEnvelope: 'v1.bad' }, headers), env)
      expect(invalidRejected.status).toBe(400)

      const renamed = await renameCredential(request('/auth/passkey/credentials/rename', { credentialId, nameEnvelope: clientEnvelope }, headers), env)
      expect(renamed.status).toBe(200)

      const listed = await listCredentials(request('/auth/passkey/credentials/list', {}, headers), env)
      expect(listed.status).toBe(200)
      const listJson = await listed.json() as { credentials: Array<{ credentialId: string; name?: string; nameEnvelope?: string }> }
      expect(listJson.credentials.find(c => c.credentialId === credentialId)).toMatchObject({
        credentialId,
        nameEnvelope: clientEnvelope,
      })
      expect(listJson.credentials.find(c => c.credentialId === credentialId)?.name).toBeUndefined()
    } finally {
      db.close()
    }
  })
})
