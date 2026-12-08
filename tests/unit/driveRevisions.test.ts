import { expect, test, vi } from 'vitest'
import { listRevisions, getRevisionContent } from '../../src/api/driveRevisions'
import { TokenExpiredError, DriveHttpError } from '../../src/api/driveEntries'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'
import { FetchMock, jsonResponse, textResponse } from '../helpers/mockFetch'

const fetchMock = new FetchMock()

test.beforeEach(() => fetchMock.reset())
test.afterEach(() => { fetchMock.restore(); vi.unstubAllGlobals(); clearOAuthCredentials() })

test.describe('listRevisions', () => {
  test('returns revisions in the order the API provides', async () => {
    // The Worker pre-sorts revisions newest-first; frontend passes through unchanged.
    fetchMock.mock(jsonResponse([
      { id: 'rev-3', modifiedTime: '2026-05-03T14:00:00Z' },
      { id: 'rev-2', modifiedTime: '2026-05-02T12:00:00Z' },
      { id: 'rev-1', modifiedTime: '2026-05-01T10:00:00Z' },
    ]))

    const revisions = await listRevisions('file-1')

    expect(revisions).toHaveLength(3)
    expect(revisions[0].id).toBe('rev-3')
    expect(revisions[1].id).toBe('rev-2')
    expect(revisions[2].id).toBe('rev-1')
  })

  test('calls /api/drive/revisions with credentials and fileId in body', async () => {
    fetchMock.mock(jsonResponse([]))

    await listRevisions('file-abc')

    expect(fetchMock.calls).toHaveLength(1)
    expect(fetchMock.calls[0].url).toBe('/api/drive/revisions')
    expect(fetchMock.calls[0].init?.method).toBe('POST')
    expect(JSON.parse(String(fetchMock.calls[0].init?.body))).toEqual({ fileId: 'file-abc' })
    expect(fetchMock.calls[0].init?.credentials).toBe('include')
  })

  test('returns empty array when response is empty', async () => {
    fetchMock.mock(jsonResponse([]))

    const revisions = await listRevisions('file-1')

    expect(revisions).toEqual([])
  })

  test('throws TokenExpiredError on 401', async () => {
    fetchMock.mock(jsonResponse({ error: 'Unauthorized' }, 401))

    await expect(listRevisions('file-1')).rejects.toThrow(TokenExpiredError)
  })

  test('throws DriveHttpError on 403', async () => {
    fetchMock.mock(jsonResponse({ error: 'Forbidden' }, 403))

    const err = await listRevisions('file-1').catch(e => e)
    expect(err).toBeInstanceOf(DriveHttpError)
    expect((err as DriveHttpError).status).toBe(403)
  })
})

test.describe('getRevisionContent', () => {
  test('downloads a legacy revision directly and parses its date', async () => {
    fetchMock.mock(jsonResponse({ ok: true }), textResponse('---\ndate: 2026-05-01\n---\nold text', 200))

    const result = await getRevisionContent('file-1', 'rev-2')

    expect(result.content).toBe('old text')
    expect(result.date).toBe('2026-05-01')
  })

  test('calls the correct URL with credentials', async () => {
    fetchMock.mock(jsonResponse({ ok: true }), textResponse('', 200))

    await getRevisionContent('file-abc', 'rev-xyz')

    expect(fetchMock.calls[0].url).toBe('/api/drive/revisions')
    expect(fetchMock.calls[0].init?.method).toBe('POST')
    expect(JSON.parse(String(fetchMock.calls[0].init?.body))).toEqual({ fileId: 'file-abc', revisionId: 'rev-xyz', metadata: true })
    expect(fetchMock.calls[0].init?.credentials).toBe('include')
    expect(fetchMock.calls[1].url).toBe('https://www.googleapis.com/drive/v3/files/file-abc/revisions/rev-xyz?alt=media')
    expect(fetchMock.calls[1].init?.credentials).toBe('omit')
  })

  test('throws TokenExpiredError on 401', async () => {
    fetchMock.mock(jsonResponse({ error: 'Unauthorized' }, 401))

    await expect(getRevisionContent('file-1', 'rev-1')).rejects.toThrow(TokenExpiredError)
  })

  test('throws DriveHttpError on 404', async () => {
    fetchMock.mock(jsonResponse({ error: 'Not Found' }, 404))

    const err = await getRevisionContent('file-1', 'bad-rev').catch(e => e)
    expect(err).toBeInstanceOf(DriveHttpError)
    expect((err as DriveHttpError).status).toBe(404)
  })

  test('downloads revision content in parallel with authorization and forwards priority', async () => {
    fetchMock.mock()
    setOAuthCredentials({ accessToken: 'test-access-token', idToken: 'test-id', expiresAt: Date.now() + 120_000 })
    let resolveAuth!: (res: Response) => void
    let resolveContent!: (res: Response) => void
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>((url) => {
      if (url === '/api/drive/revisions') return new Promise<Response>(r => { resolveAuth = r })
      return new Promise<Response>(r => { resolveContent = r })
    })
    vi.stubGlobal('fetch', fetch)

    const pending = getRevisionContent('file-1', 'rev-2', { priority: 'high' })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[0][0]).toBe('/api/drive/revisions')
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ fileId: 'file-1', revisionId: 'rev-2', metadata: true })
    expect((fetch.mock.calls[0][1] as (RequestInit & { priority?: RequestPriority }) | undefined)?.priority).toBe('high')
    expect(fetch.mock.calls[1][0]).toBe('https://www.googleapis.com/drive/v3/files/file-1/revisions/rev-2?alt=media')
    expect((fetch.mock.calls[1][1] as (RequestInit & { priority?: RequestPriority }) | undefined)?.priority).toBe('high')

    resolveAuth(jsonResponse({ ok: true }) as unknown as Response)
    resolveContent(textResponse('---\ndate: 2026-05-01\n---\nparallel rev', 200) as unknown as Response)
    await expect(pending).resolves.toEqual({ date: '2026-05-01', content: 'parallel rev' })
  })

  test.each([404, 401])('aborts parallel revision download when authorization returns %i', async (status) => {
    fetchMock.mock()
    setOAuthCredentials({ accessToken: 'test-access-token', idToken: 'test-id', expiresAt: Date.now() + 120_000 })
    let contentSignal: AbortSignal | undefined
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>((url, init) => {
      if (url === '/api/drive/revisions') {
        return Promise.resolve(jsonResponse({ error: 'failed' }, status) as unknown as Response)
      }
      contentSignal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    vi.stubGlobal('fetch', fetch)

    await expect(getRevisionContent('file-1', 'rev-1')).rejects.toBeInstanceOf(
      status === 401 ? TokenExpiredError : DriveHttpError,
    )
    expect(contentSignal?.aborted).toBe(true)
  })

  test('aborts speculative download and re-fetches with verified token when token changes during authorization', async () => {
    fetchMock.mock()
    const credentials = (token: string) => ({ accessToken: token, idToken: `${token}-id`, expiresAt: Date.now() + 120_000 })
    setOAuthCredentials(credentials('initial'))
    let contentSignal: AbortSignal | undefined
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(async () => {
        setOAuthCredentials(credentials('verified'))
        return textResponse('expired', 401) as unknown as Response
      })
      .mockImplementationOnce((_, init) => {
        contentSignal = init?.signal ?? undefined
        return new Promise<Response>(() => {})
      })
      .mockResolvedValueOnce(jsonResponse({ ok: true }) as unknown as Response)
      .mockResolvedValueOnce(textResponse('verified rev', 200) as unknown as Response)
    vi.stubGlobal('fetch', fetch)

    const result = await getRevisionContent('file-1', 'rev-3', { priority: 'low' })

    expect(result).toEqual({ date: '', content: 'verified rev' })
    expect(contentSignal?.aborted).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(new Headers(fetch.mock.calls[3][1]?.headers).get('Authorization')).toBe('Bearer verified')
    expect((fetch.mock.calls[3][1] as (RequestInit & { priority?: RequestPriority }) | undefined)?.priority).toBe('low')
  })
})
