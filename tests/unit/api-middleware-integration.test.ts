import { createPasskeyTestEnv } from '../helpers/passkeyAuth'
import { getPasskeySessionUserId } from '../../functions/_shared/authStore'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { onRequest as apiMiddleware } from '../../functions/api/_middleware'
import { onRequestPost as onPostEntry } from '../../functions/api/drive/entry'
import { onRequestPost as onPreferences } from '../../functions/api/drive/preferences'
import { onRequestPost as onPostUpload } from '../../functions/api/drive/upload'
import { createFakeKV, type FakeKV } from '../helpers/fakeKV'

// Every other test in this suite calls one layer (middleware or a route handler)
// in isolation, hand-building whatever `context.data`/`context.env` that layer
// expects. That leaves the *contract between* layers unverified — if the
// middleware ever stopped setting `context.data.accessToken`, or the handler
// started reading a differently-named field, every isolated test above would
// keep passing while the real request chain broke. These tests instead compose
// the real middleware with a real route handler, sharing one context object and
// a migrated in-memory SQL database with encrypted metadata, exactly as Cloudflare Pages wires `_middleware.ts` to
// the leaf handler via `context.next()`.

function makeSession(overrides?: Record<string, unknown>) {
  return {
    google_sub: 'account-a',
    ...overrides,
  }
}

async function makeEnv(kv: FakeKV) {
  const seeded = await createPasskeyTestEnv(JSON.parse(await kv.get('session:sid123') ?? '{"google_sub":"account-a"}'))
  const base = seeded.env
  return { ...base, testHeaders: seeded.headers, S3_WORKFLOW_SERVICE: {
    coordinatePreferenceWrite: vi.fn(async () => ({ status: 'ok' })),
    markEntryDeleted: vi.fn(async () => {}),
    getEntryFileIdHint: vi.fn(async () => 'entry-1'),
    uploadDiaryEntry: vi.fn(async () => ({ status: 200, body: { uploadUrl: 'https://upload.example.com/1' } })),
    ensureDiaryFolder: vi.fn(async () => 'diary-folder'),
  } }
}

// Chains api/_middleware.ts to a Pages leaf handler via a single shared
// context, the same object both layers read/write in production.
function makeChainedContext(
  request: Request,
  env: Awaited<ReturnType<typeof makeEnv>>,
  handler: PagesFunction<never, string, never> = onPostEntry as never,
) {
  const context: Record<string, unknown> = {
    request,
    env,
    params: {},
    data: {},
    waitUntil: vi.fn(),
  }
  context.next = vi.fn(() => handler(context as never))
  return context as { next: ReturnType<typeof vi.fn> } & Record<string, unknown>
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-05-01T12:00:00.000Z'))
  vi.clearAllMocks()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
    aud: 'client-id', sub: 'account-a', expires_in: 3600,
    scope: 'openid email https://www.googleapis.com/auth/drive.file',
  }), { status: 200 })))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('api/_middleware.ts + drive/entry.ts & drive/upload.ts — real wiring', () => {
  it('only forwards authenticated metadata for preference coordination', async () => {
    const env = await makeEnv(createFakeKV({ 'session:sid123': JSON.stringify(makeSession()) }))
    const metadata = { action: 'acquire', operationId: crypto.randomUUID(), folderId: 'diary-folder' }
    const send = (body: object) => {
      const request = new Request('https://example.com/api/drive/preferences', {
        method: 'POST',
        headers: { ...env.testHeaders, Cookie: 'linger_session=sid123', 'X-Linger-Account': 'sub:account-a', Origin: 'https://example.com', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      return apiMiddleware(makeChainedContext(request, env, onPreferences as never) as never)
    }
    expect((await send({ ...metadata, font: 'serif' })).status).toBe(400)
    expect((await send(metadata)).status).toBe(200)
    expect(env.S3_WORKFLOW_SERVICE.coordinatePreferenceWrite).toHaveBeenCalledExactlyOnceWith({
      ...metadata, sessionId: 'sid123', accountKey: expect.any(String), vaultKey: expect.any(String),
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('runs token-free deletion notification through real middleware without touching Google tokeninfo', async () => {
    const kv = createFakeKV({ 'session:sid123': JSON.stringify(makeSession({ folder_id: 'diary-folder' })) })
    const env = await makeEnv(kv)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const request = new Request('https://example.com/api/drive/entry', {
      method: 'POST',
      headers: { ...env.testHeaders, Cookie: 'linger_session=sid123', 'X-Linger-Account': 'sub:account-a', Origin: 'https://example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'deleted', date: '2026-05-01' }),
    })
    const context = makeChainedContext(request, env)

    const response = await apiMiddleware(context as never)

    expect(response.status).toBe(204)
    expect(context.next).toHaveBeenCalledOnce()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(env.S3_WORKFLOW_SERVICE.markEntryDeleted).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sid123',
      date: '2026-05-01',
    }))
    expect(response.headers.get('Set-Cookie')).toContain('linger_session=sid123')
  })

  it('rejects legacy content saves with 410 through the real middleware chain without calling Drive or coordinator', async () => {
    const kv = createFakeKV({ 'session:sid123': JSON.stringify(makeSession({ folder_id: 'diary-folder' })) })
    const env = await makeEnv(kv)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const request = new Request('https://example.com/api/drive/entry', {
      method: 'POST',
      headers: { ...env.testHeaders, Cookie: 'linger_session=sid123', 'X-Linger-Account': 'sub:account-a', Origin: 'https://example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: '2026-05-01', content: 'overwrite' }),
    })
    const context = makeChainedContext(request, env)

    const response = await apiMiddleware(context as never)

    expect(response.status).toBe(410)
    expect(context.next).toHaveBeenCalledOnce()
    expect(env.S3_WORKFLOW_SERVICE.markEntryDeleted).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('threads sessionId/accessToken from middleware into drive/upload.ts and returns the upload response', async () => {
    const kv = createFakeKV({ 'session:sid123': JSON.stringify(makeSession()) })
    const env = await makeEnv(kv)
    const request = new Request('https://example.com/api/drive/upload', {
      method: 'POST',
      headers: { ...env.testHeaders, Cookie: 'linger_session=sid123', 'X-Linger-Account': 'sub:account-a', Authorization: 'Bearer at-123', Origin: 'https://example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'prepare', date: '2026-05-01', operationId: '11111111-1111-4111-8111-111111111111', bytes: 12 }),
    })
    const context = makeChainedContext(request, env, onPostUpload as never)

    const response = await apiMiddleware(context as never)

    expect(response.status).toBe(200)
    expect(context.next).toHaveBeenCalledOnce()
    expect(env.S3_WORKFLOW_SERVICE.uploadDiaryEntry).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sid123',
      accessToken: 'at-123',
      date: '2026-05-01',
    }))
    const body = await response.json() as { uploadUrl: string }
    expect(body.uploadUrl).toBe('https://upload.example.com/1')
    expect(response.headers.get('Set-Cookie')).toContain('linger_session=sid123')
    expect(await getPasskeySessionUserId('sid123', env as never)).toBeTruthy()
  })

  it('blocks the handler entirely when there is no session cookie', async () => {
    const kv = createFakeKV()
    const env = await makeEnv(kv)
    const request = new Request('https://example.com/api/drive/entry', {
      method: 'POST',
      headers: { Origin: 'https://example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'file-hint', date: '2026-05-01' }),
    })
    const context = makeChainedContext(request, env)

    const response = await apiMiddleware(context as never)

    expect(response.status).toBe(401)
    expect(context.next).not.toHaveBeenCalled()
    expect(env.S3_WORKFLOW_SERVICE.getEntryFileIdHint).not.toHaveBeenCalled()
  })

  it('blocks drive/upload.ts when request credentials are expired and preserves the metadata session', async () => {
    const kv = createFakeKV({ 'session:sid123': JSON.stringify(makeSession()) })
    const env = await makeEnv(kv)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      aud: 'client-id', sub: 'account-a', expires_in: 0,
      scope: 'openid email https://www.googleapis.com/auth/drive.file',
    }), { status: 200 })))
    const request = new Request('https://example.com/api/drive/upload', {
      method: 'POST',
      headers: { ...env.testHeaders, Cookie: 'linger_session=sid123', 'X-Linger-Account': 'sub:account-a', Authorization: 'Bearer expired', Origin: 'https://example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'prepare', date: '2026-05-01', operationId: '11111111-1111-4111-8111-111111111111', bytes: 12 }),
    })
    const context = makeChainedContext(request, env, onPostUpload as never)

    const response = await apiMiddleware(context as never)

    expect(response.status).toBe(401)
    expect(context.next).not.toHaveBeenCalled()
    expect(env.S3_WORKFLOW_SERVICE.uploadDiaryEntry).not.toHaveBeenCalled()
    expect(await getPasskeySessionUserId('sid123', env as never)).toBeTruthy()
  })
})
