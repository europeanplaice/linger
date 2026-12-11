import { expect, test, vi } from 'vitest'
import { listRevisions, getRevisionContent } from '../../src/api/driveRevisions'
import { clearCachedFolderId, DriveHttpError, TokenExpiredError } from '../../src/api/driveEntries'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'
import { jsonResponse, textResponse } from '../helpers/mockFetch'

const FILE_ID = 'file-1234567890'
const FOLDER_ID = 'folder-123'

function validMeta(overrides: Record<string, unknown> = {}) {
  return {
    id: FILE_ID,
    name: 'diary-2026-05-01.txt',
    mimeType: 'text/plain',
    parents: [FOLDER_ID],
    trashed: false,
    ...overrides,
  }
}

test.beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } })
  clearCachedFolderId()
  setOAuthCredentials({ accessToken: 'test-access-token', idToken: 'test-id', expiresAt: Date.now() + 120_000 })
})

test.afterEach(() => {
  clearCachedFolderId()
  vi.unstubAllGlobals()
  clearOAuthCredentials()
})

test.describe('listRevisions', () => {
  test('validates fileId format before hitting Drive', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)

    await expect(listRevisions('short')).rejects.toThrow(DriveHttpError)
    expect(fetch).not.toHaveBeenCalled()
  })

  test('verifies folder membership and reverses Drive revisions newest-first without sending Google tokens to Linger', async () => {
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async (url) => {
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (url.includes(`/drive/v3/files/${FILE_ID}/revisions?`)) {
        return jsonResponse({
          revisions: [
            { id: 'rev-1', modifiedTime: '2026-05-01T10:00:00Z' },
            { id: 'rev-2', modifiedTime: '2026-05-02T12:00:00Z' },
            { id: 'rev-3', modifiedTime: '2026-05-03T14:00:00Z' },
          ],
        })
      }
      if (url.includes(`/drive/v3/files/${FILE_ID}?fields=`)) return jsonResponse(validMeta())
      return textResponse('unexpected', 500)
    })
    vi.stubGlobal('fetch', fetch)

    const revisions = await listRevisions(FILE_ID)

    expect(revisions.map(r => r.id)).toEqual(['rev-3', 'rev-2', 'rev-1'])
    const folderCall = fetch.mock.calls.find(([u]) => u === '/api/drive/folders?current=1')!
    expect(new Headers(folderCall[1]?.headers).has('Authorization')).toBe(false)
    expect(new Headers(folderCall[1]?.headers).has('X-Linger-Google-ID-Token')).toBe(false)
    const revCall = fetch.mock.calls.find(([u]) => String(u).includes('/revisions?'))!
    expect(revCall[1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' })
    expect(new Headers(revCall[1]?.headers).get('Authorization')).toBe('Bearer test-access-token')
  })

  test('returns empty array when revisions array is empty', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (url.includes('/revisions?')) return jsonResponse({})
      return jsonResponse(validMeta())
    }))

    await expect(listRevisions(FILE_ID)).resolves.toEqual([])
  })

  test('throws TokenExpiredError on Drive 401 and DriveHttpError on 403', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (url.includes('/revisions?')) return textResponse('Unauthorized', 401)
      return jsonResponse(validMeta())
    }))
    await expect(listRevisions(FILE_ID)).rejects.toThrow(TokenExpiredError)

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (url.includes('/revisions?')) return textResponse('Forbidden', 403)
      return jsonResponse(validMeta())
    }))
    const err = await listRevisions(FILE_ID).catch(e => e)
    expect(err).toBeInstanceOf(DriveHttpError)
    expect((err as DriveHttpError).status).toBe(403)
  })
})

test.describe('getRevisionContent', () => {
  test('downloads a legacy revision directly after verifying file belongs to diary folder', async () => {
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async (url) => {
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (url.includes(`/drive/v3/files/${FILE_ID}/revisions/rev-2?alt=media`)) {
        return textResponse('---\ndate: 2026-05-01\n---\nold text', 200)
      }
      if (url.includes(`/drive/v3/files/${FILE_ID}?fields=`)) return jsonResponse(validMeta())
      return textResponse('unexpected', 500)
    })
    vi.stubGlobal('fetch', fetch)

    const result = await getRevisionContent(FILE_ID, 'rev-2')

    expect(result).toEqual({ date: '2026-05-01', content: 'old text' })
    const revCall = fetch.mock.calls.find(([u]) => String(u).includes('/revisions/rev-2?alt=media'))!
    expect(revCall[1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' })
  })

  test('downloads revision content in parallel with metadata verification and forwards priority', async () => {
    let resolveMeta!: (res: Response) => void
    let resolveContent!: (res: Response) => void
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>((url) => {
      if (url === '/api/drive/folders?current=1') return Promise.resolve(jsonResponse({ folderId: FOLDER_ID }) as unknown as Response)
      if (url.includes('/revisions/rev-2?alt=media')) return new Promise<Response>(r => { resolveContent = r })
      return new Promise<Response>(r => { resolveMeta = r })
    })
    vi.stubGlobal('fetch', fetch)

    const pending = getRevisionContent(FILE_ID, 'rev-2', { priority: 'high' })
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(3)
    })
    const metaCall = fetch.mock.calls.find(([u]) => u.includes(`/${FILE_ID}?fields=`))!
    const contentCall = fetch.mock.calls.find(([u]) => u.includes('/revisions/rev-2?alt=media'))!
    expect((metaCall[1] as RequestInit & { priority?: RequestPriority })?.priority).toBe('high')
    expect((contentCall[1] as RequestInit & { priority?: RequestPriority })?.priority).toBe('high')

    resolveMeta(jsonResponse(validMeta()) as unknown as Response)
    resolveContent(textResponse('---\ndate: 2026-05-01\n---\nparallel rev', 200) as unknown as Response)
    await expect(pending).resolves.toEqual({ date: '2026-05-01', content: 'parallel rev' })
  })

  test.each([404, 401])('aborts parallel revision download when metadata verification returns %i', async (status) => {
    let contentSignal: AbortSignal | undefined
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>((url, init) => {
      if (url === '/api/drive/folders?current=1') return Promise.resolve(jsonResponse({ folderId: FOLDER_ID }) as unknown as Response)
      if (url.includes('/revisions/rev-1?alt=media')) {
        contentSignal = init?.signal ?? undefined
        return new Promise<Response>(() => {})
      }
      return Promise.resolve(textResponse('failed', status) as unknown as Response)
    })
    vi.stubGlobal('fetch', fetch)

    await expect(getRevisionContent(FILE_ID, 'rev-1')).rejects.toBeInstanceOf(
      status === 401 ? TokenExpiredError : DriveHttpError,
    )
    expect(contentSignal?.aborted).toBe(true)
  })

  test('aborts speculative download and re-fetches with verified token when token changes during verification', async () => {
    const credentials = (token: string) => ({ accessToken: token, idToken: `${token}-id`, expiresAt: Date.now() + 120_000 })
    setOAuthCredentials(credentials('initial'))
    let contentSignal: AbortSignal | undefined
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockImplementation((url, init) => {
        if (url === '/api/drive/folders?current=1') {
          return Promise.resolve(jsonResponse({ folderId: FOLDER_ID }) as unknown as Response)
        }
        if (url.includes(`/${FILE_ID}?fields=`)) {
          setOAuthCredentials(credentials('verified'))
          return Promise.resolve(jsonResponse(validMeta()) as unknown as Response)
        }
        if (!contentSignal) {
          contentSignal = init?.signal ?? undefined
          return new Promise<Response>(() => {})
        }
        return Promise.resolve(textResponse('verified rev', 200) as unknown as Response)
      })
    vi.stubGlobal('fetch', fetch)

    const result = await getRevisionContent(FILE_ID, 'rev-3', { priority: 'low' })

    expect(result).toEqual({ date: '', content: 'verified rev' })
    expect(contentSignal?.aborted).toBe(true)
    const revCalls = fetch.mock.calls.filter(([u]) => u.includes('/revisions/rev-3?alt=media'))
    expect(revCalls).toHaveLength(2)
    expect(new Headers(revCalls[1][1]?.headers).get('Authorization')).toBe('Bearer verified')
    expect((revCalls[1][1] as (RequestInit & { priority?: RequestPriority }) | undefined)?.priority).toBe('low')
  })
})
