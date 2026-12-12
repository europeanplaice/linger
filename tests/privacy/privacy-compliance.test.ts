import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { legacyAuthEnabled, sanitizeSession, sessionStorageId } from '../../functions/_shared/authStore'
import { createSession, getSession } from '../../functions/_shared/session'
import { clearOAuthCredentials, getAccessToken, getIdToken, setOAuthCredentials } from '../../src/lib/oauthCredentials'
import { apiFetch, checkEntryMetadata, clearCachedFolderId, deleteEntry, getEntryByDate, saveEntry, searchEntries } from '../../src/api/driveEntries'
import { getRevisionContent, listRevisions } from '../../src/api/driveRevisions'
import { continueS3Backfill, getS3EntryStatus, restoreS3Entry, retryS3EntrySync } from '../../src/api/s3Settings'
import { inspectDiaryFolder } from '../../src/api/diaryFolders'
import { jsonResponse } from '../../functions/_shared/session'
import { describeDriveError, DriveError } from '../../functions/_shared/drive'
import { describeError, S3Error } from '../../functions/_shared/s3'
import { announceAccount, AUTH_EVENT_KEY } from '../../src/lib/accountSession'
import { unlockVaultWithKey, clearVaultKey } from '../../src/lib/passkeyVault'
import { createPasskeyTestEnv } from '../helpers/passkeyAuth'
import { revokeSession, startSignIn } from '../../src/api/auth'
import { openVaultValue, sealVaultValue } from '../../functions/_shared/vaultCrypto'
import { verifyGoogleIdToken } from '../../functions/_shared/google'
import { onRequestPost as issueDeviceUnlock } from '../../functions/auth/passkey/device-unlock'
import { DEVICE_UNLOCK_COOKIE, DEVICE_UNLOCK_PATH } from '../../functions/_shared/deviceUnlock'
import { onRequestPost as onSearchHandler } from '../../functions/api/drive/search'
import { onRequestPost as onEntryHandler } from '../../functions/api/drive/entry'
import { onRequestPost as onRevisionsHandler } from '../../functions/api/drive/revisions'
import { onRequestGet as onGetMilestonesHandler, onRequestPut as onPutMilestonesHandler } from '../../functions/api/drive/milestones'
import { removeDiaryEntry } from '../../functions/_shared/entryMutation'

const accessToken = 'sentinel-google-access-token'
const refreshToken = 'sentinel-google-refresh-token'
const idToken = 'sentinel-google-id-token'
const awsSecret = 'sentinel-aws-secret-key'
const diaryText = 'sentinel-private-diary-text'

describe('diagnostic privacy boundary', () => {
  it('does not persist arbitrary provider errors or error names in status summaries', () => {
    const error = new Error(`${accessToken} ${diaryText}`)
    error.name = `${awsSecret} ${diaryText}`
    expect(describeError(error)).toBe('Error occurred')
    expect(describeError(new S3Error(403, `${idToken} ${diaryText}`))).toBe('Request failed (HTTP 403)')
    const driveSummary = describeDriveError(new DriveError(403, `${accessToken} ${diaryText}`))
    expect(driveSummary).not.toContain(accessToken)
    expect(driveSummary).not.toContain(diaryText)
  })

  it('allows only fixed string literals in backend console calls', () => {
    function files(dir: string): string[] {
      return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name)
        return entry.isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : []
      })
    }
    const violations: string[] = []
    for (const file of [...files('functions'), ...files('workers/s3-workflows/src')]) {
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
      function visit(node: ts.Node): void {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'console' &&
          node.arguments.some(arg => !ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg))) {
          const position = source.getLineAndCharacterOfPosition(node.getStart(source))
          violations.push(`${file}:${position.line + 1}`)
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(violations).toEqual([])
  })
})

describe('OAuth persistence boundary', () => {
  it('projects session values through an explicit metadata allowlist', () => {
    expect(sanitizeSession({
      access_token: accessToken,
      refresh_token: refreshToken,
      id_token: idToken,
      expires_at: Date.now() + 60_000,
      s3_assumed_credentials: { secretAccessKey: awsSecret },
      diary_content: diaryText,
      folder_id: 'folder-123',
      email: 'user@example.com',
      google_sub: 'google-sub-123',
      unrecognized_future_field: { token: 'future-secret' },
    } as never)).toEqual({
      folder_id: 'folder-123',
      google_sub: 'google-sub-123',
    })
  })

  it('refuses KV-only sessions even when callers pass credentials', async () => {
    const stored = new Map<string, string>()
    const env = {
      SESSIONS: {
        put: vi.fn(async (key: string, value: string) => { stored.set(key, value) }),
        get: vi.fn(async (key: string) => stored.get(key) ?? null),
      },
    }

    await expect(createSession('session-1', {
      access_token: accessToken,
      refresh_token: refreshToken,
      id_token: idToken,
      expires_at: Date.now() + 60_000,
      s3_assumed_credentials: { secretAccessKey: awsSecret },
      email: 'user@example.com',
    } as never, env as never)).rejects.toThrow('Passkey storage unavailable')
    expect(env.SESSIONS.put).not.toHaveBeenCalled()

    const serialized = stored.get('session:session-1') ?? ''
    expect(serialized).not.toContain('user@example.com')
    expect(serialized).not.toContain(accessToken)
    expect(serialized).not.toContain(refreshToken)
    expect(serialized).not.toContain(idToken)
    expect(serialized).not.toContain(awsSecret)
  })

  it('encrypts Google identity and Drive metadata without storing user keys or tokens', async () => {
    const { db, key } = await createPasskeyTestEnv({
      google_sub: 'sentinel-google-sub', folder_id: 'sentinel-drive-folder',
      access_token: accessToken, id_token: idToken, email: 'sentinel@example.com',
    })
    try {
      const dump = JSON.stringify({ sessions: db.prepare('SELECT * FROM auth_sessions').all(), users: db.prepare('SELECT * FROM passkey_users').all() })
      for (const value of ['sentinel-google-sub', 'sentinel-drive-folder', 'sentinel@example.com', key, accessToken, idToken]) expect(dump).not.toContain(value)
    } finally { db.close() }
  })

  it('never imports legacy KV sessions after the cutover', async () => {
    const first = vi.fn().mockResolvedValue(null)
    const get = vi.fn().mockResolvedValue(JSON.stringify({ access_token: accessToken }))
    const env = {
      AUTH_KV_FALLBACK_UNTIL: '2099-01-01T00:00:00Z',
      AUTH_DB: { prepare: vi.fn(() => ({ bind: vi.fn(() => ({ first })) })) },
      SESSIONS: { get, list: vi.fn() },
    } as never

    expect(legacyAuthEnabled(env)).toBe(false)
    expect(await getSession('legacy-session', env)).toBeNull()
    expect(get).not.toHaveBeenCalled()
  })

  it('issues split-key device-unlock secrets in an HttpOnly scoped cookie without storing them in D1', async () => {
    const { env, db, headers, key, userId, sessionId } = await createPasskeyTestEnv({ google_sub: 'sentinel-sub' })
    try {
      db.prepare(`INSERT INTO passkey_credentials
        (credential_id, user_id, public_key, prf_salt, wrapped_master_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run('device-passkey', userId, new Uint8Array([1]), 'salt', 'wrapped', Date.now())
      db.prepare(`UPDATE auth_sessions SET credential_id = ?, device_unlock_confirmed_days = 7,
        device_unlock_confirmed_until = ? WHERE id = ?`).run('device-passkey', Date.now() + 60_000, await sessionStorageId(sessionId))
      const beforeUsers = db.prepare('SELECT * FROM passkey_users').all()
      const response = await issueDeviceUnlock({
        request: new Request(`https://example.com${DEVICE_UNLOCK_PATH}`, {
          method: 'POST',
          headers: { ...headers, Origin: 'https://example.com', 'Content-Type': 'application/json' },
          body: JSON.stringify({ days: 7, id: crypto.randomUUID() }),
        }),
        env,
      } as never)
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      const cookie = response.headers.get('Set-Cookie') ?? ''
      expect(cookie).toContain(`${DEVICE_UNLOCK_COOKIE}=`)
      expect(cookie).toContain('HttpOnly')
      expect(cookie).toContain('Secure')
      expect(cookie).toContain('SameSite=Strict')
      expect(cookie).toContain(`Path=${DEVICE_UNLOCK_PATH}`)
      const payload = await response.json() as { secret: string }
      const dump = JSON.stringify({ sessions: db.prepare('SELECT * FROM auth_sessions').all(), users: db.prepare('SELECT * FROM passkey_users').all() })
      expect(db.prepare('SELECT data, device_unlock_digest FROM auth_sessions').get())
        .toEqual({ data: null, device_unlock_digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) })
      expect(db.prepare('SELECT * FROM passkey_users').all()).toEqual(beforeUsers)
      expect(dump).not.toContain(payload.secret)
      expect(dump).not.toContain(key)
    } finally { db.close() }
  })

  it('never writes Google ID token PII or JWTs into Cloudflare Cache storage', async () => {
    const { publicKey, privateKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    ) as CryptoKeyPair
    const publicJwk = await crypto.subtle.exportKey('jwk', publicKey)
    const encode = (value: unknown) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
      .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
    const nowSec = Math.floor(Date.now() / 1000)
    const sentinelEmail = 'sentinel-user@example.com'
    const sentinelSub = 'sentinel-google-sub-id'
    const signingInput = `${encode({ alg: 'RS256', kid: 'privacy-kid' })}.${encode({
      iss: 'https://accounts.google.com',
      aud: 'client-id',
      sub: sentinelSub,
      email: sentinelEmail,
      email_verified: true,
      exp: nowSec + 3600,
      iat: nowSec,
    })}`
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(signingInput))
    const jwt = `${signingInput}.${btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')}`

    const stored = new Map<string, Response>()
    const opened: string[] = []
    vi.stubGlobal('caches', {
      open: vi.fn(async (name: string) => {
        opened.push(name)
        return {
          match: async (req: Request) => stored.get(req.url.split('#')[0])?.clone(),
          put: async (req: Request, res: Response) => { stored.set(req.url.split('#')[0], res.clone()) },
        }
      }),
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      keys: [{ ...publicJwk, kid: 'privacy-kid' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))

    try {
      const claims = await verifyGoogleIdToken(jwt, 'client-id')
      expect(claims.sub).toBe(sentinelSub)
      expect(claims.email).toBe(sentinelEmail)
      expect(opened).not.toContain('google-id-token-claims')
      for (const [key, res] of stored.entries()) {
        expect(key).not.toContain(sentinelEmail)
        expect(key).not.toContain(sentinelSub)
        expect(key).not.toContain(jwt)
        const text = await res.clone().text()
        expect(text).not.toContain(sentinelEmail)
        expect(text).not.toContain(sentinelSub)
        expect(text).not.toContain(jwt)
      }
    } finally {
      fetchSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  })
})

describe('D1 privacy migration', () => {
  function migratedDatabase(): DatabaseSync {
    const db = new DatabaseSync(':memory:')
    db.exec(readFileSync('migrations/auth/0001_auth.sql', 'utf8'))
    db.prepare(`INSERT INTO auth_sessions (id, data, email, google_sub, client_id, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run('legacy', JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, id_token: idToken, aws_secret: awsSecret }), 'user@example.com', 'sub-1', 'client-1', Date.now() + 60_000)
    db.exec(readFileSync('migrations/auth/0002_memory_only_oauth.sql', 'utf8'))
    return db
  }

  it('scrubs pre-existing credential payloads and revokes the old session', () => {
    const db = migratedDatabase()
    const row = db.prepare('SELECT data, revoked FROM auth_sessions WHERE id = ?').get('legacy') as { data: string | null; revoked: number }
    expect(row).toEqual({ data: null, revoked: 1 })
    db.close()
  })

  it('scrubs identity from existing revoked sessions without changing active sessions', () => {
    const db = migratedDatabase()
    db.prepare('INSERT INTO auth_sessions (id, data, email, google_sub, client_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('active', JSON.stringify({ email: 'active@example.com' }), 'active@example.com', 'active-sub', 'client', Date.now() + 60_000)
    db.exec(readFileSync('migrations/auth/0003_scrub_revoked_identity.sql', 'utf8'))
    expect(db.prepare('SELECT data, email, google_sub, client_id, revoked FROM auth_sessions WHERE id = ?').get('legacy'))
      .toEqual({ data: null, email: null, google_sub: null, client_id: null, revoked: 1 })
    expect(db.prepare('SELECT email, revoked FROM auth_sessions WHERE id = ?').get('active'))
      .toEqual({ email: 'active@example.com', revoked: 0 })
    db.close()
  })

  it('removes emails from active sessions and prevents new writes', () => {
    const db = migratedDatabase()
    db.prepare('INSERT INTO auth_sessions (id, data, email, google_sub, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run('active', JSON.stringify({ email: 'active@example.com', google_sub: 'sub' }), 'active@example.com', 'sub', Date.now() + 60_000)
    db.exec(readFileSync('migrations/auth/0004_remove_session_email.sql', 'utf8'))
    expect(db.prepare('SELECT data, email, revoked FROM auth_sessions WHERE id = ?').get('active'))
      .toEqual({ data: JSON.stringify({ google_sub: 'sub' }), email: null, revoked: 0 })
    expect(() => db.prepare('UPDATE auth_sessions SET email = ? WHERE id = ?').run('x@example.com', 'active')).toThrow()
    expect(() => db.prepare('UPDATE auth_sessions SET data = ? WHERE id = ?').run(JSON.stringify({ email: 'x@example.com' }), 'active')).toThrow()
    db.close()
  })

  it('rejects credentials, unknown keys, and nested secret objects on insert and update', () => {
    const db = migratedDatabase()
    const insert = db.prepare('INSERT INTO auth_sessions (id, data, expires_at) VALUES (?, ?, ?)')
    for (const payload of [
      { access_token: accessToken },
      { future_credential: 'sentinel' },
      { folder_id: { access_token: accessToken } },
      [{ email: 'user@example.com' }],
    ]) {
      expect(() => insert.run(crypto.randomUUID(), JSON.stringify(payload), Date.now() + 60_000)).toThrow()
    }
    const update = db.prepare('UPDATE auth_sessions SET data = ? WHERE id = ?')
    expect(() => update.run(JSON.stringify({ refresh_token: refreshToken }), 'legacy')).toThrow()
    db.close()
  })

  it('accepts the current scalar metadata shape', () => {
    const db = migratedDatabase()
    db.prepare('INSERT INTO auth_sessions (id, data, expires_at) VALUES (?, ?, ?)')
      .run('metadata', JSON.stringify({ folder_id: 'folder-1', email: 'user@example.com', google_sub: 'sub-1', renewed_at: Date.now() }), Date.now() + 60_000)
    expect(db.prepare('SELECT data FROM auth_sessions WHERE id = ?').get('metadata')).toBeTruthy()
    db.close()
  })
})

describe('browser credential lifetime', () => {
  beforeEach(async () => {
    clearOAuthCredentials()
    clearVaultKey()
    await unlockVaultWithKey('11111111-1111-4111-8111-111111111111', crypto.getRandomValues(new Uint8Array(32)))
    localStorage.clear()
    sessionStorage.clear()
  })
  afterEach(() => {
    clearOAuthCredentials()
    clearVaultKey()
    vi.restoreAllMocks()
  })

  it('does not persist raw Google identifiers in localStorage auth events', () => {
    announceAccount('sub:sentinel-google-sub')
    const raw = localStorage.getItem(AUTH_EVENT_KEY) ?? ''
    expect(raw).not.toContain('sentinel-google-sub')
    localStorage.clear()
  })

  it('keeps credentials in module memory and clears them on reload-equivalent reset', () => {
    setOAuthCredentials({ accessToken, idToken, expiresAt: Date.now() + 60_000 })
    expect(getAccessToken()).toBe(accessToken)
    expect(getIdToken()).toBe(idToken)
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
    clearOAuthCredentials()
    expect(getAccessToken()).toBeNull()
    expect(getIdToken()).toBeNull()
  })

  it('does not send credentials to external or non-API URLs, and only sends Google tokens to S3 APIs', async () => {
    setOAuthCredentials({ accessToken, idToken, expiresAt: Date.now() + 60_000 })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'))
    await expect(apiFetch('https://attacker.example/collect')).rejects.toThrow(/Authenticated API requests/)
    await expect(apiFetch('//attacker.example/collect')).rejects.toThrow(/Authenticated API requests/)
    await expect(apiFetch('/not-api')).rejects.toThrow(/Authenticated API requests/)
    expect(fetchSpy).not.toHaveBeenCalled()
    await apiFetch('/api/drive/folders?current=1')
    expect(fetchSpy).toHaveBeenCalledWith('/api/drive/folders?current=1', expect.objectContaining({
      redirect: 'error',
      headers: expect.any(Headers),
    }))
    expect((fetchSpy.mock.calls[0][1]?.headers as Headers).has('Authorization')).toBe(false)
    expect((fetchSpy.mock.calls[0][1]?.headers as Headers).has('X-Linger-Google-ID-Token')).toBe(false)
    await apiFetch('/api/drive/upload', { method: 'POST', body: '{}' })
    expect((fetchSpy.mock.calls[1][1]?.headers as Headers).has('Authorization')).toBe(false)
    expect((fetchSpy.mock.calls[1][1]?.headers as Headers).has('X-Linger-Google-ID-Token')).toBe(false)
    await apiFetch('/api/s3/settings', { headers: { 'X-Linger-Google-ID-Token': idToken } })
    expect((fetchSpy.mock.calls[2][1]?.headers as Headers).has('X-Linger-Google-ID-Token')).toBe(false)
    fetchSpy.mockRestore()
  })

  it('documents that the API receives a vault key capable of opening stored metadata', async () => {
    const userId = '11111111-1111-4111-8111-111111111111'
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'))
    await apiFetch('/api/drive/entries')
    const headers = fetchSpy.mock.calls[0][1]?.headers as Headers
    const key = headers.get('X-Linger-Vault-Key')
    expect(headers.get('X-Linger-Vault-User')).toBe(userId)
    expect(key).toBeTruthy()
    const envelope = await sealVaultValue(key!, userId, 'account-metadata', { folder_id: diaryText })
    expect(envelope).not.toContain(diaryText)
    await expect(openVaultValue(key!, userId, 'account-metadata', envelope)).resolves.toEqual({ folder_id: diaryText })
  })

  it('sends diary search terms directly to Google Drive and forbids API response caching', async () => {
    setOAuthCredentials({ accessToken, idToken, expiresAt: Date.now() + 60_000 })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ folderId: 'folder-1' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('{"files":[]}', { status: 200 }))
    await searchEntries(diaryText)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(String(fetchSpy.mock.calls[0][0])).toBe('/api/drive/folders?current=1')
    const [driveUrl, driveOptions] = fetchSpy.mock.calls[1]
    expect(String(driveUrl)).toMatch(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\?q=/)
    expect(driveOptions?.credentials).toBe('omit')
    expect(jsonResponse({ entry: diaryText }).headers.get('Cache-Control')).toBe('no-store')
    fetchSpy.mockRestore()
  })

  it('never places diary dates, file IDs, or revision IDs in application API URLs', async () => {
    clearCachedFolderId()
    setOAuthCredentials({ accessToken, idToken, expiresAt: Date.now() + 60_000 })
    const secretDate = '2026-05-01'
    const secretFileId = 'secretFileId123456'
    const secretFolderId = 'secretFolderId654321'
    const secretRevisionId = 'secretRevId789'
    const entryMeta = {
      id: secretFileId,
      name: `diary-${secretDate}.txt`,
      mimeType: 'text/plain',
      parents: [secretFolderId],
      trashed: false,
      version: '1',
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url === '/api/drive/folders?current=1') return new Response(JSON.stringify({ folderId: secretFolderId }), { status: 200 })
      if (url === '/api/drive/entry') return new Response(null, { status: 204 })
      if (url === '/api/drive/upload') {
        for (const value of [secretDate, secretFileId, secretFolderId, 'upload_id', 'text', accessToken]) expect(String(init?.body)).not.toContain(value)
        expect(new Headers(init?.headers).has('Authorization')).toBe(false)
        return Response.json({ status: 'ok', lease: crypto.randomUUID() })
      }
      if (url.includes('/upload/drive/')) return init?.method === 'PUT' ? Response.json({ ...entryMeta, version: '2' })
        : new Response(null, { headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=secret' } })
      if (init?.method === 'PATCH') return Response.json({ id: secretFileId, trashed: true })
      if (url === '/api/drive/folders') return new Response(JSON.stringify({ selectedFolderId: secretFolderId }), { status: 200 })
      if (url === '/api/s3/settings') return new Response('null')
      if (url === '/api/s3/entry-resync') return new Response(JSON.stringify({ disabled: true }), { status: 200 })
      if (url === '/api/s3/restore') return new Response(JSON.stringify({ ok: true }), { status: 200 })
      if (url === '/api/s3/backfill-continue') return new Response(JSON.stringify({ ok: true }), { status: 200 })
      if (url.includes(`/drive/v3/files/${secretFolderId}?fields=`)) {
        return new Response(JSON.stringify({ id: secretFolderId, name: 'Diary', mimeType: 'application/vnd.google-apps.folder', capabilities: { canAddChildren: true }, permissions: [], trashed: false }), { status: 200 })
      }
      if (url.includes('/drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [entryMeta] }), { status: 200 })
      }
      if (url.includes(`/drive/v3/files/${secretFileId}/revisions?`)) {
        return new Response(JSON.stringify({ revisions: [] }), { status: 200 })
      }
      if (url.includes(`/drive/v3/files/${secretFileId}?fields=`)) {
        return new Response(JSON.stringify(entryMeta), { status: 200 })
      }
      if (url.includes(`/drive/v3/files/${secretFileId}`) && url.includes('alt=media')) {
        return new Response('diary text', { status: 200 })
      }
      if (url.startsWith(`https://www.googleapis.com/drive/v3/files/${secretFileId}`)) {
        return new Response(JSON.stringify(entryMeta), { status: 200 })
      }
      return new Response('ok', { status: 200 })
    })

    await checkEntryMetadata(secretDate, undefined, secretFileId)
    await getEntryByDate(secretDate, undefined, secretFileId)
    await saveEntry(secretDate, { date: secretDate, content: 'text' }, { fileId: secretFileId, baseVersion: '1' })
    await deleteEntry(secretDate, undefined, { fileId: secretFileId, baseVersion: '1' })
    await listRevisions(secretFileId)
    await getRevisionContent(secretFileId, secretRevisionId)
    await inspectDiaryFolder(secretFolderId)
    await getS3EntryStatus(secretDate, '1', '2026-05-01T00:00:00.000Z')
    await retryS3EntrySync(secretDate)
    await restoreS3Entry(secretDate)
    await continueS3Backfill({ total: 10, done: 5, failed: [], updatedAt: '2026-05-01T00:00:00.000Z' })

    const appUrls = fetchSpy.mock.calls.map(([input]) => String(input)).filter(url => url.startsWith('/api/'))
    expect(appUrls.length).toBeGreaterThanOrEqual(7)
    for (const url of appUrls) {
      expect(url).not.toContain(secretDate)
      expect(url).not.toContain(secretFileId)
      expect(url).not.toContain(secretFolderId)
      expect(url).not.toContain(secretRevisionId)
      if (url !== '/api/drive/folders?current=1') {
        expect(url).not.toContain('?')
      }
    }
    fetchSpy.mockRestore()
    clearCachedFolderId()
  })

  it('accepts popup credentials only from the same-origin popup window', async () => {
    const popup = { closed: false, close: vi.fn(function (this: { closed: boolean }) { this.closed = true }) }
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ signedIn: true }), { status: 200 }))
    const pending = startSignIn()
    const data = { type: 'linger-oauth-complete', credential: { accessToken, idToken, expiresAt: Date.now() + 60_000 } }

    window.dispatchEvent(new MessageEvent('message', { origin: 'https://attacker.example', source: popup as never, data }))
    window.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, source: window as never, data }))
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(getAccessToken()).toBeNull()

    window.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, source: popup as never, data }))
    await expect(pending).resolves.toMatchObject({ signedIn: true })
    expect(fetchSpy).toHaveBeenCalledWith('/auth/session', expect.objectContaining({
      headers: expect.any(Headers),
      redirect: 'error',
    }))
    expect(getAccessToken()).toBe(accessToken)
    expect(popup.close).toHaveBeenCalledOnce()
    fetchSpy.mockRestore()
  })

  it('keeps a valid popup result while session verification is still pending', async () => {
    let finishVerification!: (response: Response) => void
    const verify = new Promise<Response>(resolve => { finishVerification = resolve })
    const popup = { closed: false, close: vi.fn(function (this: { closed: boolean }) { this.closed = true }) }
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    vi.spyOn(globalThis, 'fetch').mockReturnValue(verify)
    const pending = startSignIn()
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: popup as never,
      data: { type: 'linger-oauth-complete', credential: { accessToken, idToken, expiresAt: Date.now() + 60_000 } },
    }))
    popup.closed = true
    await new Promise(resolve => setTimeout(resolve, 275))
    // The popup credential must not be published before the server verifies it.
    expect(getAccessToken()).toBeNull()
    finishVerification(new Response(JSON.stringify({ signedIn: true }), { status: 200 }))
    await expect(pending).resolves.toMatchObject({ signedIn: true })
    expect(getAccessToken()).toBe(accessToken)
  })

  it('cancels pending sign-in on logout and ignores a late popup message', async () => {
    const popup = { closed: false, close: vi.fn(function (this: { closed: boolean }) { this.closed = true }) }
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    const pending = startSignIn().catch(error => error)
    await revokeSession()
    await expect(pending).resolves.toBeInstanceOf(Error)
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      source: popup as never,
      data: { type: 'linger-oauth-complete', credential: { accessToken, idToken, expiresAt: Date.now() + 60_000 } },
    }))
    expect(popup.close).toHaveBeenCalledOnce()
    expect(getAccessToken()).toBeNull()
  })

  it('uses a distinct popup name for each Google authorization attempt', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => ({ closed: false, close: vi.fn() }) as unknown as Window)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    const first = startSignIn().catch(error => error)
    const second = startSignIn().catch(error => error)
    expect(open).toHaveBeenCalledTimes(2)
    const firstName = open.mock.calls[0][1]
    const secondName = open.mock.calls[1][1]
    expect(firstName).toMatch(/^linger-google-signin-/)
    expect(secondName).toMatch(/^linger-google-signin-/)
    expect(firstName).not.toBe(secondName)
    await revokeSession()
    await Promise.all([first, second])
  })
})

describe('retired Cloudflare content/search proxy boundary', () => {
  it('rejects all retired Drive content and search proxy routes and never echoes diary text or calls fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const baseData = {
      accessToken,
      sessionId: 'sid-privacy',
      session: { user_id: 'user-privacy', google_sub: 'sub-privacy' },
    }
    const baseEnv = { S3_WORKFLOW_SERVICE: { mutateDiaryEntry: vi.fn() } }

    try {
      const retired410 = await Promise.all([
        onSearchHandler({
          request: new Request('https://example.com/api/drive/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: diaryText }),
          }),
          data: baseData,
          env: baseEnv,
        } as never),
        onEntryHandler({
          request: new Request('https://example.com/api/drive/entry', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ date: '2026-05-01', content: diaryText }),
          }),
          data: baseData,
          env: baseEnv,
        } as never),
        onEntryHandler({
          request: new Request('https://example.com/api/drive/entry', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'save', date: '2026-05-01', content: diaryText }),
          }),
          data: baseData,
          env: baseEnv,
        } as never),
        onRevisionsHandler({
          request: new Request('https://example.com/api/drive/revisions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileId: 'validFileId1234567890', revisionId: 'rev-1' }),
          }),
          data: baseData,
          env: baseEnv,
        } as never),
        onRevisionsHandler({
          request: new Request('https://example.com/api/drive/revisions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileId: 'validFileId1234567890', revisionId: 'rev-1', metadata: false }),
          }),
          data: baseData,
          env: baseEnv,
        } as never),
        onGetMilestonesHandler({
          request: new Request('https://example.com/api/drive/milestones'),
          data: baseData,
          env: baseEnv,
        } as never),
        onGetMilestonesHandler({
          request: new Request('https://example.com/api/drive/milestones?metadata=0'),
          data: baseData,
          env: baseEnv,
        } as never),
        onPutMilestonesHandler({
          request: new Request('https://example.com/api/drive/milestones', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify([{ id: '1', label: diaryText, date: '2026-05-01' }]),
          }),
          data: baseData,
          env: baseEnv,
        } as never),
      ])

      const rejectedContent = await Promise.all([
        onEntryHandler({
          request: new Request('https://example.com/api/drive/entry', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'delete', date: '2026-05-01', content: diaryText }),
          }),
          data: baseData,
          env: baseEnv,
        } as never),
        onEntryHandler({
          request: new Request('https://example.com/api/drive/entry', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'metadata', date: '2026-05-01', content: diaryText }),
          }),
          data: baseData,
          env: baseEnv,
        } as never),
      ])

      for (const response of retired410) {
        expect(response.status).toBe(410)
        expect(response.headers.get('Cache-Control')).toBe('no-store')
        expect(await response.text()).not.toContain(diaryText)
      }
      for (const response of rejectedContent) {
        expect(response.status).toBe(400)
        expect(response.headers.get('Cache-Control')).toBe('no-store')
        expect(await response.text()).not.toContain(diaryText)
      }
      expect(baseEnv.S3_WORKFLOW_SERVICE.mutateDiaryEntry).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('returns only metadata on delete conflict (409) without reading diary content from Drive', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const meta = { id: 'current-file-1', name: 'diary-2026-05-01.txt', version: '9' }
    try {
      const response = await removeDiaryEntry({
        request: new Request('https://example.com/api/drive/entry', {
          method: 'POST',
          headers: { 'X-Linger-File-Id': 'old-file-1', 'If-Match': '1' },
        }),
        params: { date: '2026-05-01' },
        data: {
          accessToken,
          sessionId: 'sid-privacy',
          session: { user_id: 'user-privacy', google_sub: 'sub-privacy' },
        },
        env: {} as never,
        waitUntil: vi.fn(),
        findEntry: async () => meta,
      })

      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ conflict: meta })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
