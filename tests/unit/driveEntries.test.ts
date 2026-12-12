import { driveChecksum } from '../helpers/driveChecksum'
import { expect, test, vi } from 'vitest'
import type { DriveFileMeta } from '../../src/types'
import {
  TokenExpiredError,
  DriveHttpError,
  SaveConflictError,
  listEntries,
  searchEntries,
  clearCachedFolderId,
  getEntryByDate,
  saveEntry,
  deleteEntry,
  getChanges,
  migrateExtensions,
  resolveCurrentFolderId,
} from '../../src/api/driveEntries'
import { FetchMock, jsonResponse, textResponse } from '../helpers/mockFetch'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'

const fetchMock = new FetchMock()
const FOLDER_ID = 'folder-123'
const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=test'
const prepared = () => jsonResponse({ uploadUrl })

const validMeta = (id = 'entry-1', date = '2026-04-29', version = '3') => ({
  id,
  name: `diary-${date}.txt`,
  mimeType: 'text/plain',
  parents: [FOLDER_ID],
  trashed: false,
  version,
})

test.beforeEach(() => {
  fetchMock.reset()
  clearCachedFolderId()
  setOAuthCredentials({ accessToken: 'test-access-token', idToken: 'test-id', expiresAt: Date.now() + 120_000 })
})
test.afterEach(() => { fetchMock.restore(); vi.unstubAllGlobals(); clearOAuthCredentials() })

test.describe('driveEntries direct & coordinator API', () => {
  test.each(['read', 'delete'])('retries a stale 401 after credentials are refreshed (%s)', async operation => {
    const credentials = (token: string) => ({ accessToken: token, idToken: `${token}-id`, expiresAt: Date.now() + 120_000 })
    setOAuthCredentials(credentials('old'))
    let finishDrive!: (response: Response) => void
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async (url) => {
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (url === '/api/drive/entry') return new Response(null, { status: 204 })
      if (operation === 'read') {
        if (!finishDrive) {
          return new Promise<Response>(resolve => { finishDrive = resolve })
        }
        return jsonResponse({ files: [] })
      }
      // The coordinator retries with refreshed credentials.
      if (!finishDrive) {
        return new Promise<Response>(resolve => { finishDrive = resolve })
      }
      return jsonResponse({ deleted: true })
    })
    vi.stubGlobal('fetch', fetch)

    const pending = operation === 'read' ? listEntries(undefined, false) : deleteEntry('2026-05-01', undefined, { fileId: 'entry-12345', baseVersion: '1' })
    await vi.waitFor(() => expect(typeof finishDrive).toBe('function'))
    setOAuthCredentials(credentials('new'))
    finishDrive(new Response(null, { status: 401 }))
    await pending

    const driveCalls = fetch.mock.calls.filter(([u]) => u === '/api/drive/upload' || String(u).startsWith('https://www.googleapis.com/'))
    expect(driveCalls).toHaveLength(2)
    expect(new Headers(driveCalls[1][1]?.headers).get('Authorization')).toBe('Bearer new')
  })

  test('listEntries lists directly from Drive after token-free folder lookup', async () => {
    const files: DriveFileMeta[] = [
      { id: 'entry-1', name: 'diary-2026-04-29.txt', version: '11' },
    ]
    const tokens: string[] = []
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async (url) => {
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (url.includes('/changes/startPageToken')) return jsonResponse({ startPageToken: 'tok-start' })
      if (url.includes('/drive/v3/files?')) return jsonResponse({ files })
      return textResponse('unexpected', 500)
    })
    vi.stubGlobal('fetch', fetch)

    const result = await listEntries(undefined, true, false, token => tokens.push(token))

    expect(result).toEqual(files)
    expect(tokens).toEqual(['tok-start'])
    const folderCall = fetch.mock.calls.find(([u]) => u === '/api/drive/folders?current=1')!
    expect(new Headers(folderCall[1]?.headers).has('Authorization')).toBe(false)
    expect(new Headers(folderCall[1]?.headers).has('X-Linger-Google-ID-Token')).toBe(false)
    const driveListCall = fetch.mock.calls.find(([u]) => String(u).includes('/drive/v3/files?'))!
    expect(driveListCall[1]).toMatchObject({ credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' })
    expect(new Headers(driveListCall[1]?.headers).get('Authorization')).toBe('Bearer test-access-token')
  })

  test('listEntries returns empty array when files missing', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      return jsonResponse({})
    })
    vi.stubGlobal('fetch', fetch)

    const result = await listEntries(undefined, false)

    expect(result).toEqual([])
  })

  test('searchEntries queries Google Drive directly without sending query text to /api/drive/search', async () => {
    const files: DriveFileMeta[] = [{ id: 'e-1', name: 'diary-2026-05-01.txt', version: '1' }]
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), jsonResponse({ files }))

    const result = await searchEntries('hello world')

    expect(result).toEqual(files)
    expect(fetchMock.calls).toHaveLength(2)
    expect(fetchMock.calls[0].url).toBe('/api/drive/folders?current=1')
    expect(new Headers(fetchMock.calls[0].init?.headers).has('Authorization')).toBe(false)
    expect(fetchMock.calls[1].url).toContain('https://www.googleapis.com/drive/v3/files?q=')
    expect(decodeURIComponent(fetchMock.calls[1].url)).toContain("'folder-123' in parents")
    expect(decodeURIComponent(fetchMock.calls[1].url)).toContain("fullText contains 'hello'")
    expect(decodeURIComponent(fetchMock.calls[1].url)).toContain("fullText contains 'world'")
    expect(fetchMock.calls[1].init?.credentials).toBe('omit')
    expect(new Headers(fetchMock.calls[1].init?.headers).get('Authorization')).toBe('Bearer test-access-token')
  })

  test('searchEntries uses cached folder without touching Linger on subsequent search and retries Drive 401 with refreshed token', async () => {
    const credentials = (token: string) => ({ accessToken: token, idToken: `${token}-id`, expiresAt: Date.now() + 120_000 })
    setOAuthCredentials(credentials('old'))
    const files = [{ id: 'e-1', name: 'diary-2026-05-01.txt', version: '1' }]
    const fetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ folderId: FOLDER_ID }))
      .mockImplementationOnce(async () => {
        setOAuthCredentials(credentials('new'))
        return textResponse('', 401)
      })
      .mockResolvedValueOnce(jsonResponse({ files }))
    vi.stubGlobal('fetch', fetch)

    await expect(searchEntries('hello')).resolves.toEqual(files)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetch.mock.calls[0][0]).toBe('/api/drive/folders?current=1')
    expect(new Headers(fetch.mock.calls[2][1].headers).get('Authorization')).toBe('Bearer new')
  })

  test('loads metadata and content directly from Drive with omit credentials', async () => {
    const entry = { date: '2026-04-29', content: 'today' }
    const meta = validMeta('entry-12345', '2026-04-29', '3')
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), jsonResponse({ files: [{ ...meta, sha256Checksum: await driveChecksum('today') }] }), textResponse('today', 200))

    expect(await getEntryByDate('2026-04-29')).toEqual({ entry, meta })
    expect(fetchMock.calls[0].url).toBe('/api/drive/folders?current=1')
    expect(new Headers(fetchMock.calls[0].init?.headers).has('Authorization')).toBe(false)
    expect(fetchMock.calls[1].url).toContain('https://www.googleapis.com/drive/v3/files?q=')
    expect(fetchMock.calls[2].url).toBe('https://www.googleapis.com/drive/v3/files/entry-12345?alt=media')
    expect(fetchMock.calls[2].init).toMatchObject({
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    })
    expect(new Headers(fetchMock.calls[2].init?.headers).get('Authorization')).toBe('Bearer test-access-token')
  })

  test('getEntryByDate returns null when Drive lookup finds no files', async () => {
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), jsonResponse({ files: [] }))

    expect(await getEntryByDate('2026-04-29')).toBeNull()
  })

  test('conditional metadata read skips content download when Drive version matches cachedVersion', async () => {
    const meta = validMeta('entry-12345', '2026-04-29', '3')
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), jsonResponse(meta))

    expect(await getEntryByDate('2026-04-29', '3', 'entry-12345')).toBe('not-modified')
    expect(fetchMock.calls).toHaveLength(2)
    expect(fetchMock.calls[1].url).toContain('https://www.googleapis.com/drive/v3/files/entry-12345?fields=')
  })

  test('downloads content in parallel with Drive metadata verification when fileId is known and uncached', async () => {
    const meta = validMeta('entry-12345', '2026-04-29', '3')
    let resolveMeta!: (res: unknown) => void
    let resolveContent!: (res: unknown) => void
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>((url) => {
      if (url === '/api/drive/folders?current=1') return Promise.resolve(jsonResponse({ folderId: FOLDER_ID }))
      if (url.includes('entry-12345?alt=media')) return new Promise(r => { resolveContent = r })
      return new Promise(r => { resolveMeta = r })
    })
    vi.stubGlobal('fetch', fetch)

    const pending = getEntryByDate('2026-04-29', undefined, 'entry-12345')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))

    resolveMeta(jsonResponse({ ...meta, sha256Checksum: await driveChecksum('parallel body') }))
    resolveContent(textResponse('parallel body', 200))
    await expect(pending).resolves.toEqual({ entry: { date: '2026-04-29', content: 'parallel body' }, meta })
  })

  test('retries when the parallel body predates the version metadata', async () => {
    const meta = { ...validMeta('entry-12345'), sha256Checksum: await driveChecksum('new') }
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), jsonResponse(meta), textResponse('old', 200),
      jsonResponse(meta), textResponse('new', 200))
    await expect(getEntryByDate('2026-04-29', undefined, meta.id)).resolves.toMatchObject({
      entry: { content: 'new' }, meta: { version: '3' },
    })
  })

  test('brackets an unchecksummed download and refuses a continually moving version', async () => {
    const meta = validMeta('entry-12345')
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), jsonResponse({ files: [meta] }),
      textResponse('v3', 200), jsonResponse({ ...meta, version: '4' }),
      textResponse('v4', 200), jsonResponse({ ...meta, version: '5' }))
    await expect(getEntryByDate('2026-04-29')).rejects.toMatchObject({ status: 409 })
  })

  test('discards parallel content download when Drive metadata verification returns 404', async () => {
    let contentSignal: AbortSignal | undefined
    const fetch = vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/drive/folders?current=1') return Promise.resolve(jsonResponse({ folderId: FOLDER_ID }))
      if (url.includes('entry-12345?fields=')) return Promise.resolve(textResponse('not found', 404))
      contentSignal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    vi.stubGlobal('fetch', fetch)

    await expect(getEntryByDate('2026-04-29', undefined, 'entry-12345')).resolves.toBeNull()
    expect(contentSignal?.aborted).toBe(true)
  })

  test('forwards request priority to Drive metadata and content fetches', async () => {
    const meta = validMeta('entry-12345', '2026-04-29', '3')

    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), jsonResponse({ ...meta, sha256Checksum: await driveChecksum('high') }), textResponse('high', 200))
    await getEntryByDate('2026-04-29', undefined, 'entry-12345', undefined, 'high')
    expect((fetchMock.calls[1].init as RequestInit & { priority?: RequestPriority })?.priority).toBe('high')
    expect((fetchMock.calls[2].init as RequestInit & { priority?: RequestPriority })?.priority).toBe('high')

    fetchMock.mock(jsonResponse({ files: [{ ...meta, sha256Checksum: await driveChecksum('low') }] }), textResponse('low', 200))
    await getEntryByDate('2026-04-29', undefined, undefined, undefined, 'low')
    expect((fetchMock.calls[0].init as RequestInit & { priority?: RequestPriority })?.priority).toBe('low')
    expect((fetchMock.calls[1].init as RequestInit & { priority?: RequestPriority })?.priority).toBe('low')
  })

  test('sends only the diary text to Drive, then confirms with metadata', async () => {
    const meta: DriveFileMeta = { id: 'entry-1', name: 'diary-2026-04-29.txt', version: '1' }
    fetchMock.mock(prepared(), textResponse('', 200), jsonResponse({ meta }))

    const entry = { date: '2026-04-29', content: '日記' }
    expect(await saveEntry(entry.date, entry, { fileId: 'entry-1', baseVersion: '1', baseContent: 'private base' })).toEqual(meta)

    const [prepare, upload, complete] = fetchMock.calls
    expect(prepare.url).toBe('/api/drive/upload')
    expect(complete.url).toBe(prepare.url)
    const prepareBody = JSON.parse(String(prepare.init?.body))
    expect(prepareBody).toEqual({ action: 'prepare', date: '2026-04-29', bytes: 6, fileId: 'entry-1', baseVersion: '1', operationId: expect.any(String) })
    expect(upload).toMatchObject({ url: uploadUrl, init: { method: 'PUT', credentials: 'omit', body: '日記' } })
    expect(new Headers(upload.init?.headers).has('Authorization')).toBe(false)
    expect(JSON.parse(String(complete.init?.body))).toEqual({ action: 'complete', date: '2026-04-29', operationId: prepareBody.operationId })
  })

  test('rejects an upload session on an unexpected origin before sending text', async () => {
    fetchMock.mock(jsonResponse({ uploadUrl: 'https://example.com/upload/drive/v3/files?upload_id=invalid' }))
    await expect(saveEntry('2026-04-29', { date: '2026-04-29', content: 'secret' })).rejects.toMatchObject({ status: 502 })
    expect(fetchMock.calls).toHaveLength(1)
  })

  test('checks for a successful Drive commit when the upload response was lost', async () => {
    const meta = { id: 'entry-1', name: 'diary-2026-04-29.txt', version: '2' }
    setOAuthCredentials({ accessToken: 'test-token', idToken: 'test-id', expiresAt: Date.now() + 60_000 })
    const fetch = vi.fn()
      .mockResolvedValueOnce(prepared())
      .mockRejectedValueOnce(new TypeError('Connection lost'))
      .mockResolvedValueOnce(jsonResponse({ meta }))
    vi.stubGlobal('fetch', fetch)

    await expect(saveEntry('2026-04-29', { date: '2026-04-29', content: 'saved' })).resolves.toEqual(meta)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  test('allows upload keepalive for small bodies only', async () => {
    const meta: DriveFileMeta = { id: 'entry-1', name: 'diary-2026-04-29.txt', version: '2' }
    fetchMock.mock(prepared(), textResponse('', 200), jsonResponse({ meta }), prepared(), textResponse('', 200), jsonResponse({ meta }))

    await saveEntry('2026-04-29', { date: '2026-04-29', content: 'short note' }, { keepalive: true })
    await saveEntry('2026-04-29', { date: '2026-04-29', content: 'x'.repeat(65_000) }, { keepalive: true })
    expect(fetchMock.calls[1].init?.keepalive).toBe(true)
    expect(fetchMock.calls[4].init?.keepalive).toBe(false)
  })

  test('downloads conflicting text directly and keeps it out of Linger requests', async () => {
    const conflict = { id: 'entry-1', name: 'diary-2026-04-29.txt', version: '3' }
    fetchMock.mock(jsonResponse({ conflict, canRebase: true }, 409), textResponse('remote', 200))

    const entry = { date: '2026-04-29', content: 'updated' }
    await expect(saveEntry(entry.date, entry, { fileId: conflict.id, baseVersion: '2', baseContent: 'local base' }))
      .rejects.toMatchObject({ remote: { entry: { date: entry.date, content: 'remote' }, meta: conflict } })

    expect(fetchMock.calls[0].init?.body).not.toContain('local base')
    expect(fetchMock.calls[1].url).toBe('https://www.googleapis.com/drive/v3/files/entry-1?alt=media')
  })

  test('rechecks the version with Linger when the remote text still matches the base', async () => {
    const meta = { id: 'entry-1', name: 'diary-2026-04-29.txt', version: '3' }
    fetchMock.mock(jsonResponse({ conflict: meta, canRebase: true }, 409), textResponse('base', 200),
      prepared(), textResponse('', 200), jsonResponse({ meta: { ...meta, version: '4' } }))

    await expect(saveEntry('2026-04-29', { date: '2026-04-29', content: 'edit' }, {
      fileId: meta.id, baseVersion: '2', baseContent: 'base',
    })).resolves.toMatchObject({ version: '4' })
    expect(JSON.parse(String(fetchMock.calls[2].init?.body))).toMatchObject({ fileId: meta.id, baseVersion: '3' })
  })

  test('saveEntry maps deleted-entry conflicts to SaveConflictError with null remote', async () => {
    fetchMock.mock(jsonResponse({ conflict: null }, 409))
    const entry = { date: '2026-04-29', content: 'updated' }

    const err = await saveEntry(entry.date, entry, { fileId: 'entry-1', baseVersion: '2' }).catch(e => e)
    expect(err).toBeInstanceOf(SaveConflictError)
    expect((err as SaveConflictError).remote).toBeNull()
  })

  test('getChanges initializes startPageToken directly from Drive when no pageToken is given', async () => {
    fetchMock.mock(
      jsonResponse({ folderId: FOLDER_ID }),
      jsonResponse({ startPageToken: 'tok-next' }),
    )

    const result = await getChanges()

    expect(result).toEqual({ changes: [], newStartPageToken: 'tok-next' })
    expect(fetchMock.calls).toHaveLength(2)
    expect(fetchMock.calls[0].url).toBe('/api/drive/folders?current=1')
    expect(fetchMock.calls[1].url).toContain('https://www.googleapis.com/drive/v3/changes/startPageToken')
    expect(fetchMock.calls[1].init?.credentials).toBe('omit')
  })

  test('getChanges queries Drive directly with pageToken and filters files outside the diary folder', async () => {
    const matchingFile = { id: 'file-1', name: 'diary-2026-05-01.txt', version: '2', parents: [FOLDER_ID], trashed: false }
    const otherFolderFile = { id: 'file-3', name: 'diary-2026-05-02.txt', version: '1', parents: ['other-folder'], trashed: false }
    fetchMock.mock(
      jsonResponse({ folderId: FOLDER_ID }),
      jsonResponse({
        changes: [
          { fileId: 'file-1', removed: false, file: matchingFile },
          { fileId: 'file-2', removed: true },
          { fileId: 'file-3', removed: false, file: otherFolderFile },
        ],
        newStartPageToken: 'tok-2',
      }),
    )

    const result = await getChanges(undefined, 'tok-1')

    expect(result).toEqual({
      changes: [
        { fileId: 'file-1', removed: false, file: matchingFile },
        { fileId: 'file-2', removed: true },
        { fileId: 'file-3', removed: true },
      ],
      newStartPageToken: 'tok-2',
    })
    expect(fetchMock.calls[1].url).toContain('https://www.googleapis.com/drive/v3/changes?pageToken=tok-1')
  })

  test('getChanges defaults to empty startPageToken when field is missing', async () => {
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), jsonResponse({}))

    const result = await getChanges()

    expect(result).toEqual({ changes: [], newStartPageToken: '' })
  })

  test('getChanges throws TokenExpiredError on 401', async () => {
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), textResponse('expired', 401))

    await expect(getChanges()).rejects.toBeInstanceOf(TokenExpiredError)
  })

  test('deleteEntry only sends the reviewed target to the serialized writer', async () => {
    fetchMock.mock(jsonResponse({ deleted: true }))
    const target = { fileId: 'original-file', baseVersion: '7' }
    await deleteEntry('2026-04-29', undefined, target)
    expect(fetchMock.calls).toHaveLength(1)
    expect(fetchMock.calls[0].url).toBe('/api/drive/upload')
    expect(JSON.parse(String(fetchMock.calls[0].init?.body))).toEqual({
      action: 'trash', date: '2026-04-29', operationId: expect.any(String), ...target,
    })
  })

  test('deleteEntry reports a version conflict without trashing or retrying the deletion', async () => {
    const meta = validMeta('new-file-123', '2026-04-29', '8')
    fetchMock.mock(
      jsonResponse({ conflict: meta }, 409),
      textResponse('updated', 200),
    )

    const error = await deleteEntry('2026-04-29', undefined, { fileId: 'old-file-123', baseVersion: '7' }).catch(e => e)
    expect(error).toBeInstanceOf(SaveConflictError)
    expect(error.remote).toEqual({ entry: { date: '2026-04-29', content: 'updated' }, meta })
    expect(fetchMock.calls).toHaveLength(2)
    expect(fetchMock.calls[1].url).toBe('https://www.googleapis.com/drive/v3/files/new-file-123?alt=media')
  })

  test('migrateExtensions renames legacy .md files directly on Drive and triggers scoped S3 resync', async () => {
    const onBulkState = vi.fn()
    fetchMock.mock(
      jsonResponse({ folderId: FOLDER_ID }),
      jsonResponse({ files: [
        { id: 'f-md-1', name: 'diary-2026-05-01.md', version: '1' },
        { id: 'f-txt-1', name: 'diary-2026-05-02.txt', version: '2' },
      ] }),
      jsonResponse({ id: 'f-md-1' }),
      jsonResponse({ ok: true }),
    )

    const result = await migrateExtensions({ onBulkState })

    expect(result).toEqual({ migrated: 1, s3Resyncing: true })
    expect(onBulkState).toHaveBeenNthCalledWith(1, 'started', expect.any(String))
    expect(onBulkState).toHaveBeenNthCalledWith(2, 'finished', expect.any(String), 1)
    expect(fetchMock.calls[2].url).toBe('https://www.googleapis.com/drive/v3/files/f-md-1?fields=id')
    expect(fetchMock.calls[2].init?.method).toBe('PATCH')
    expect(JSON.parse(String(fetchMock.calls[2].init?.body))).toEqual({ name: 'diary-2026-05-01.txt' })
    expect(fetchMock.calls[3].url).toBe('/api/s3/resync')
    expect(new Headers(fetchMock.calls[3].init?.headers).get('Authorization')).toBe('Bearer test-access-token')
    expect(JSON.parse(String(fetchMock.calls[3].init?.body))).toEqual({ dates: ['2026-05-01'] })
  })

  test('concurrent folder resolutions share one search/create/claim sequence', async () => {
    const calls: Array<{ url: string; method: string }> = []
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' })
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: null })
      if (url === '/api/drive/folders') return jsonResponse({ folderId: 'created-folder-1' })
      if (String(url).startsWith('https://www.googleapis.com/drive/v3/files?')) return jsonResponse({ files: [] })
      if (String(url) === 'https://www.googleapis.com/drive/v3/files') return jsonResponse({ id: 'created-folder-1' })
      return textResponse('unexpected', 500)
    })
    vi.stubGlobal('fetch', fetch)

    const [first, second] = await Promise.all([resolveCurrentFolderId(), resolveCurrentFolderId()])

    expect(first).toBe('created-folder-1')
    expect(second).toBe('created-folder-1')
    expect(calls.filter(c => c.url === '/api/drive/folders?current=1')).toHaveLength(1)
    expect(calls.filter(c => c.url.startsWith('https://www.googleapis.com/drive/v3/files?'))).toHaveLength(1)
    expect(calls.filter(c => c.url === 'https://www.googleapis.com/drive/v3/files' && c.method === 'POST')).toHaveLength(1)
    expect(calls.filter(c => c.url === '/api/drive/folders')).toHaveLength(1)

    // Settled resolutions are served from the cache without new requests.
    const callsAfterSettle = calls.length
    await expect(resolveCurrentFolderId()).resolves.toBe('created-folder-1')
    expect(calls).toHaveLength(callsAfterSettle)
  })

  test('concurrent resolutions with different refresh flags dedupe per key', async () => {
    const calls: Array<{ url: string; method: string }> = []
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' })
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (String(url).startsWith(`https://www.googleapis.com/drive/v3/files/${FOLDER_ID}?`)) {
        return jsonResponse({ id: FOLDER_ID, name: 'linger_diary', mimeType: 'application/vnd.google-apps.folder', trashed: false })
      }
      return textResponse('unexpected', 500)
    })
    vi.stubGlobal('fetch', fetch)

    const results = await Promise.all([
      resolveCurrentFolderId(),
      resolveCurrentFolderId(undefined, true, true),
      resolveCurrentFolderId(),
    ])

    expect(results).toEqual([FOLDER_ID, FOLDER_ID, FOLDER_ID])
    // One lookup per distinct key (plain + refresh/verify), not one per caller.
    expect(calls.filter(c => c.url === '/api/drive/folders?current=1')).toHaveLength(2)
  })

  test('aborting the creator signal does not poison a joiner', async () => {
    let finishFolder!: (res: unknown) => void
    const folderResponse = new Promise<unknown>(resolve => { finishFolder = resolve })
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async (url) => {
      if (url === '/api/drive/folders?current=1') return folderResponse
      return textResponse('unexpected', 500)
    })
    vi.stubGlobal('fetch', fetch)

    const creator = new AbortController()
    const creatorPromise = resolveCurrentFolderId(creator.signal)
    const joinerPromise = resolveCurrentFolderId()
    creator.abort()
    await expect(creatorPromise).rejects.toMatchObject({ name: 'AbortError' })

    finishFolder(jsonResponse({ folderId: FOLDER_ID }))
    await expect(joinerPromise).resolves.toBe(FOLDER_ID)
  })

  test('aborting a joiner rejects promptly without cancelling the shared resolution', async () => {
    let finishFolder!: (res: unknown) => void
    const folderResponse = new Promise<unknown>(resolve => { finishFolder = resolve })
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async (url) => {
      if (url === '/api/drive/folders?current=1') return folderResponse
      return textResponse('unexpected', 500)
    })
    vi.stubGlobal('fetch', fetch)

    const creatorPromise = resolveCurrentFolderId()
    const joiner = new AbortController()
    const joinerPromise = resolveCurrentFolderId(joiner.signal)
    joiner.abort()

    const settled = await Promise.race([
      joinerPromise.then(() => 'joiner', (e: unknown) => (e as { name?: string })?.name),
      new Promise<string>(resolve => setTimeout(() => resolve('pending'), 50)),
    ])
    expect(settled).toBe('AbortError')

    finishFolder(jsonResponse({ folderId: FOLDER_ID }))
    await expect(creatorPromise).resolves.toBe(FOLDER_ID)
  })

  test('migrateExtensions resyncs already-migrated dates before rethrowing a rename failure', async () => {
    const onBulkState = vi.fn()
    fetchMock.mock(
      jsonResponse({ folderId: FOLDER_ID }),
      jsonResponse({ files: [
        { id: 'f-md-1', name: 'diary-2026-05-01.md', version: '1' },
        { id: 'f-md-2', name: 'diary-2026-05-02.md', version: '1' },
      ] }),
      jsonResponse({ id: 'f-md-1' }),
      textResponse('forbidden', 403),
      jsonResponse({ ok: true }),
    )

    const error = await migrateExtensions({ onBulkState }).catch(e => e)

    expect(error).toBeInstanceOf(DriveHttpError)
    expect(onBulkState).toHaveBeenCalledWith('finished', expect.any(String), 1)
    const resyncCall = fetchMock.calls.find(c => c.url === '/api/s3/resync')
    expect(resyncCall).toBeTruthy()
    expect(JSON.parse(String(resyncCall!.init?.body))).toEqual({ dates: ['2026-05-01'] })
  })

  test('migrateExtensions propagates TokenExpiredError from the S3 resync', async () => {
    fetchMock.mock(
      jsonResponse({ folderId: FOLDER_ID }),
      jsonResponse({ files: [{ id: 'f-md-1', name: 'diary-2026-05-01.md', version: '1' }] }),
      jsonResponse({ id: 'f-md-1' }),
      textResponse('expired', 401),
    )

    await expect(migrateExtensions()).rejects.toBeInstanceOf(TokenExpiredError)
  })

  test('throws TokenExpiredError on 401', async () => {
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), textResponse('expired', 401))

    await expect(listEntries(undefined, false)).rejects.toBeInstanceOf(TokenExpiredError)
  })

  test('throws DriveHttpError on non-retryable error', async () => {
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), textResponse('forbidden', 403))

    const err = await listEntries(undefined, false).catch(e => e)
    expect(err).toBeInstanceOf(DriveHttpError)
    expect((err as DriveHttpError).status).toBe(403)
  })
})

test.describe('retry behaviour', () => {
  test('503 retries and succeeds on second attempt', async () => {
    fetchMock.mock(
      jsonResponse({ folderId: FOLDER_ID }),
      textResponse('unavailable', 503, { 'Retry-After': '0.01' }),
      jsonResponse({ files: [] }),
    )

    await expect(listEntries(undefined, false)).resolves.toEqual([])
    expect(fetchMock.calls).toHaveLength(3)
  })

  test('429 with Retry-After: 0.1 retries using the header value', async () => {
    fetchMock.mock(
      jsonResponse({ folderId: FOLDER_ID }),
      textResponse('rate limited', 429, { 'Retry-After': '0.1' }),
      jsonResponse({ files: [] }),
    )

    await expect(listEntries(undefined, false)).resolves.toEqual([])
    expect(fetchMock.calls).toHaveLength(3)
  })

  test('401 throws TokenExpiredError immediately without retry', async () => {
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), textResponse('expired', 401))

    await expect(listEntries(undefined, false)).rejects.toBeInstanceOf(TokenExpiredError)
    expect(fetchMock.calls).toHaveLength(2)
  })

  test('500 repeated 4 times throws DriveHttpError after exhausting retries', async () => {
    const r500 = () => textResponse('server error', 500, { 'Retry-After': '0.01' })
    fetchMock.mock(jsonResponse({ folderId: FOLDER_ID }), r500(), r500(), r500(), r500())

    const err = await listEntries(undefined, false).catch(e => e)
    expect(err).toBeInstanceOf(DriveHttpError)
    expect((err as DriveHttpError).status).toBe(500)
    expect(fetchMock.calls).toHaveLength(5)
  })
})
