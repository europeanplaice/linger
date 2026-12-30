import { deferred } from '../helpers/deferred'
import { sealVaultValue } from '../../functions/_shared/vaultCrypto'
import { clearFileIdPool, getKnownDeletionGeneration, keepUpdatedEntry, recoverDiaryWrites } from '../../src/api/diaryWrites'
import { diaryCrypto } from '../../src/lib/diaryCrypto'
import { deletionReceipt, WRITE_LEASE_MS } from '../../src/lib/diaryProtocol'
import { clearVaultKey, unlockVaultWithKey, vaultKeyHeader } from '../../src/lib/passkeyVault'
import { replaySyncQueue } from '../../src/lib/replaySyncQueue'
import type { QueueItem, SyncQueueManager } from '../../src/lib/syncQueue'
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
  checkEntryMetadata,
  migrateExtensions,
  resolveCurrentFolderId,
} from '../../src/api/driveEntries'
import { FetchMock, jsonResponse, textResponse } from '../helpers/mockFetch'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'

const fetchMock = new FetchMock()
const FOLDER_ID = 'folder-123'
const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=test'


const validMeta = (id = 'entry-1', date = '2026-04-29', version = '3') => ({
  id,
  name: `diary-${date}.txt`,
  mimeType: 'text/plain',
  parents: [FOLDER_ID],
  trashed: false,
  version,
})

test.beforeEach(async () => {
  await unlockVaultWithKey('test-vault', new Uint8Array(32).fill(5))
  fetchMock.reset()
  clearCachedFolderId()
  clearFileIdPool()
  setOAuthCredentials({ accessToken: 'test-access-token', idToken: 'test-id', expiresAt: Date.now() + 120_000 })
})
test.afterEach(() => { clearVaultKey(); fetchMock.restore(); vi.unstubAllGlobals(); clearOAuthCredentials() })

test.describe('driveEntries direct & coordinator API', () => {
  test.each(['read', 'delete'])('retries a stale 401 after credentials are refreshed (%s)', async operation => {
    const credentials = (token: string) => ({ accessToken: token, idToken: `${token}-id`, expiresAt: Date.now() + 120_000 })
    setOAuthCredentials(credentials('old'))
    let finishDrive!: (response: Response) => void
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async (url) => {
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (url === '/api/drive/upload') return lease()
      if (operation === 'read') {
        if (!finishDrive) {
          return new Promise<Response>(resolve => { finishDrive = resolve })
        }
        return jsonResponse({ files: [] })
      }
      if (url.includes('/files/folder-123')) return jsonResponse({ id: FOLDER_ID, mimeType: 'application/vnd.google-apps.folder' })
      if (!finishDrive) {
        return new Promise<Response>(resolve => { finishDrive = resolve })
      }
      return url.includes('entry-12345') ? jsonResponse({}, 404) : jsonResponse({ files: [] })
    })
    vi.stubGlobal('fetch', fetch)

    const pending = operation === 'read' ? listEntries(undefined, false) : deleteEntry('2026-05-01', undefined, { fileId: 'entry-12345', baseVersion: '1' })
    await vi.waitFor(() => expect(typeof finishDrive).toBe('function'))
    setOAuthCredentials(credentials('new'))
    finishDrive(new Response(null, { status: 401 }))
    await pending

    const driveCalls = fetch.mock.calls.filter(([u]) => String(u).startsWith('https://www.googleapis.com/') && !String(u).includes('folder-123?'))
    expect(driveCalls.length).toBeGreaterThanOrEqual(2)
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

  const day = '2026-04-29'
  const id = 'entry-12345'
  const current = validMeta(id, day, '3')
  const sealedFolder = (folderId = FOLDER_ID) => sealVaultValue(vaultKeyHeader()!, 'test-vault', 'diary-writer:folder', folderId)
  const lease = async (extra: Record<string, unknown> = {}) => jsonResponse({
    status: 'ok',
    lease: crypto.randomUUID(),
    folder: await sealedFolder(),
    directFinish: true,
    ...extra,
  })
  const legacyLease = () => jsonResponse({ status: 'ok', lease: crypto.randomUUID() })
  const folderMeta = (folderId = FOLDER_ID, trashed = false) => jsonResponse({
    id: folderId, mimeType: 'application/vnd.google-apps.folder', trashed,
  })
  const folder = () => [jsonResponse({ folderId: FOLDER_ID }), folderMeta()]
  const updateChecks = async (file: ReturnType<typeof jsonResponse>) => {
    return [await lease(), file]
  }
  const ok = () => jsonResponse({ status: 'ok' })
  const prepare = (url = uploadUrl) => jsonResponse({}, 200, { Location: url })
  const update = { fileId: id, baseVersion: '3' }
  const entry = { date: day, content: '日記' }
  const idBatch = () => jsonResponse({ ids: [id, 'spare-id-1', 'spare-id-2'] })

  test('creates with a pre-generated ID via 1-RTT direct multipart POST when directFinish is enabled', async () => {
    fetchMock.mock(idBatch(), await lease(), jsonResponse({ files: [] }), folderMeta(), jsonResponse(current), ok())
    expect(await saveEntry(day, entry)).toEqual(current)
    const calls = fetchMock.calls
    expect(calls[4].url).toContain('uploadType=multipart')
    expect(calls[4].init?.method).toBe('POST')
    expect(String(calls[4].init?.body)).toContain(`"id":"${id}"`)
    expect(String(calls[4].init?.body)).toContain(`"parents":["${FOLDER_ID}"]`)
    expect(String(calls[4].init?.body)).toContain('日記')
    for (const call of calls.filter(c => c.url.startsWith('/api/'))) {
      expect(new Headers(call.init?.headers).has('Authorization')).toBe(false)
      for (const secret of [day, id, '日記', FOLDER_ID]) expect(String(call.init?.body)).not.toContain(secret)
    }
  })

  test('creates with a pre-generated ID and stages ciphertext before sending text directly on legacy DO', async () => {
    fetchMock.mock(idBatch(), legacyLease(), jsonResponse({ folderId: FOLDER_ID }), folderMeta(), jsonResponse({ files: [] }), prepare(), ok(), jsonResponse(current), ok())
    expect(await saveEntry(day, entry)).toEqual(current)
    const calls = fetchMock.calls
    expect(JSON.parse(String(calls[5].init?.body))).toMatchObject({ id, parents: [FOLDER_ID], name: current.name })
    expect(new Headers(calls[5].init?.headers).get('X-Upload-Content-Length')).toBe('6')
    expect(JSON.parse(String(calls[6].init?.body))).toMatchObject({ action: 'stage', pending: expect.stringMatching(/^v1\./) })
    expect(calls[7]).toMatchObject({ url: uploadUrl, init: { method: 'PUT', credentials: 'omit', body: '日記' } })
    expect(new Headers(calls[7].init?.headers).has('Authorization')).toBe(false)
    for (const call of calls.filter(c => c.url.startsWith('/api/'))) {
      expect(new Headers(call.init?.headers).has('Authorization')).toBe(false)
      for (const secret of [day, id, '日記', uploadUrl, FOLDER_ID]) expect(String(call.init?.body)).not.toContain(secret)
    }
  })

  test('reads metadata during legacy folder lookup and falls back to resumable upload when DO lacks directFinish', async () => {
    const selected = deferred<{ folderId: string }>()
    const [, verification] = folder()
    fetchMock.mock(legacyLease(), { ...jsonResponse({}), json: () => selected.promise },
      jsonResponse(current), verification, prepare(), ok(), jsonResponse(current), ok())
    const saving = saveEntry(day, entry, update)
    try {
      await vi.waitFor(() => expect(fetchMock.calls[2]?.url).toContain('/files/' + id))
      expect(fetchMock.calls).toHaveLength(3)
    } finally {
      selected.resolve({ folderId: FOLDER_ID })
      await saving
    }
    expect(fetchMock.calls[3].url).toContain('/files/' + FOLDER_ID)
    expect(fetchMock.calls[4].url).toContain('uploadType=resumable')
    expect(fetchMock.calls[5].init?.body).toContain('"stage"')
  })

  test('uses authoritative folder from acquire and uploads directly via media PATCH in 4 RTTs', async () => {
    fetchMock.mock(await lease(), jsonResponse(current), jsonResponse(current), ok())
    await expect(saveEntry(day, entry, update)).resolves.toEqual(current)
    expect(fetchMock.calls).toHaveLength(4)
    expect(fetchMock.calls[0].url).toBe('/api/drive/upload')
    expect(fetchMock.calls[1].url).toContain('/files/' + id)
    expect(fetchMock.calls[1].init?.cache).toBe('no-store')
    expect(fetchMock.calls[2].url).toContain('uploadType=media')
    expect(fetchMock.calls[2].init?.method).toBe('PATCH')
    expect(fetchMock.calls[2].init?.cache).toBe('default')
    expect(fetchMock.calls[3].init?.body).toContain('"finish"')
  })

  test('supersedes a stale cached folder immediately from acquire without WS notification', async () => {
    fetchMock.mock(jsonResponse({ folderId: 'old-folder' }))
    await resolveCurrentFolderId()
    fetchMock.mock(await lease(), jsonResponse(current), jsonResponse(current), ok())
    await expect(saveEntry(day, entry, update)).resolves.toEqual(current)
    // Authoritative folder from acquire matches current.parents (FOLDER_ID) with zero /api/drive/folders calls.
    expect(fetchMock.calls.some(c => c.url.includes('/api/drive/folders'))).toBe(false)
    expect(fetchMock.calls[2].url).toContain('uploadType=media')
  })

  test('recovers from a trashed folder on create instead of creating inside Trash', async () => {
    const trashedFolder = 'trashed-folder-1'
    fetchMock.mock(
      idBatch(),
      await lease({ folder: await sealedFolder(trashedFolder) }),
      jsonResponse({ files: [] }),
      folderMeta(trashedFolder, true),
      ok(), // release before folder recovery
      jsonResponse({ folderId: trashedFolder }),
      folderMeta(trashedFolder, true),
      jsonResponse({ folderId: null }), // invalidate
      jsonResponse({ files: [] }), // search for existing live folder
      jsonResponse({ id: FOLDER_ID }), // create new folder
      jsonResponse({ folderId: FOLDER_ID }), // claim new folder
      await lease({ folder: await sealedFolder(FOLDER_ID) }),
      folderMeta(FOLDER_ID, false),
      jsonResponse({ files: [] }),
      jsonResponse(current),
      ok(),
    )
    await expect(saveEntry(day, entry)).resolves.toEqual(current)
    const createCall = fetchMock.calls.find(c => c.url.includes('uploadType=multipart') && c.init?.method === 'POST')
    expect(String(createCall?.init?.body)).toContain(`"id":"${id}"`)
    expect(String(createCall?.init?.body)).toContain(`"parents":["${FOLDER_ID}"]`)
  })

  test('recovers from a 404 during media PATCH by re-verifying the folder under a fresh lease', async () => {
    fetchMock.mock(
      await lease(), jsonResponse(current), jsonResponse({}, 404), ok(),
      jsonResponse({ folderId: FOLDER_ID }), folderMeta(),
      await lease(), jsonResponse(current), folderMeta(), jsonResponse(current), ok(),
    )
    await expect(saveEntry(day, entry, update)).resolves.toEqual(current)
    expect(fetchMock.calls[4].url).toBe('/api/drive/folders?current=1')
    expect(fetchMock.calls[9].url).toContain('uploadType=media')
  })

  test('falls back to staged resumable upload and fences stale updates when the lease is near expiry', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const slowMeta = {
      ...jsonResponse(current),
      json: async () => {
        clock.mockReturnValue(now + WRITE_LEASE_MS)
        return current
      },
    }
    try {
      fetchMock.mock(await lease(), slowMeta, prepare(), jsonResponse({ status: 'stale' }, 409), ok())
      setOAuthCredentials({ accessToken: 'test-access-token', idToken: 'test-id', expiresAt: now + 300_000 })
      await expect(saveEntry(day, entry, update)).rejects.toMatchObject({ status: 409 })
      expect(fetchMock.calls.some(c => c.url.includes('uploadType=media'))).toBe(false)
      expect(fetchMock.calls.some(c => c.init?.method === 'PUT')).toBe(false)
      expect(fetchMock.calls.some(c => String(c.init?.body).includes('"stage"'))).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  test('releases without attempting folder recovery on a metadata conflict', async () => {
    fetchMock.mock(...await updateChecks(jsonResponse({}, 409)), ok())
    await expect(saveEntry(day, entry, update)).rejects.toMatchObject({ status: 409 })
    expect(fetchMock.calls).toHaveLength(3)
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')
  })

  test('tries the editor file ID after a missing writer hint', async () => {
    const vault = diaryCrypto()
    const hint = await vault.seal('hint:' + await vault.entryKey(day), 'old-entry-123')
    fetchMock.mock(
      await lease({ hint }),
      jsonResponse({}, 404),
      jsonResponse(current),
      folderMeta(),
      jsonResponse(current),
      ok(),
    )
    await expect(saveEntry(day, entry, update)).resolves.toEqual(current)
    expect(fetchMock.calls[1].url).toContain('/files/old-entry-123')
    expect(fetchMock.calls[2].url).toContain('/files/' + id)
    expect(fetchMock.calls[4].url).toContain('uploadType=media')
  })

  test('rejects metadata from a different parent even when the file ID matches', async () => {
    fetchMock.mock(
      ...await updateChecks(jsonResponse({ ...current, parents: ['other'] })),
      jsonResponse({ files: [] }),
      folderMeta(),
      ok(),
    )
    await expect(saveEntry(day, entry, update)).rejects.toBeInstanceOf(SaveConflictError)
    expect(fetchMock.calls.some(c => c.init?.method === 'PATCH')).toBe(false)
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')
  })

  test('rejects an unexpected session origin and relinquishes the lease', async () => {
    fetchMock.mock(idBatch(), legacyLease(), jsonResponse({ folderId: FOLDER_ID }), folderMeta(), jsonResponse({ files: [] }), prepare('https://example.org/upload/drive/v3/files?upload_id=x'), ok())
    await expect(saveEntry(day, entry)).rejects.toMatchObject({ status: 502 })
    expect(fetchMock.calls.some(c => c.init?.method === 'PUT')).toBe(false)
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')
  })

  test('confirms ambiguous upload results directly with Drive', async () => {
    fetchMock.mock(idBatch(), legacyLease(), jsonResponse({ folderId: FOLDER_ID }), folderMeta(), jsonResponse({ files: [] }), prepare(), ok(), textResponse('lost', 503), jsonResponse(current), ok())
    await expect(saveEntry(day, entry)).resolves.toEqual(current)
    expect(new Headers(fetchMock.calls[8].init?.headers).get('Content-Range')).toBe('bytes */6')
  })

  test.each([true, false])('keeps only small PUTs alive (%s)', async small => {
    fetchMock.mock(idBatch(), legacyLease(), jsonResponse({ folderId: FOLDER_ID }), folderMeta(), jsonResponse({ files: [] }), prepare(), ok(), jsonResponse(current), ok())
    await saveEntry(day, { date: day, content: small ? 'small' : 'x'.repeat(65_000) })
    expect(fetchMock.calls[7].init?.keepalive).toBe(false)
    fetchMock.reset()
    clearFileIdPool()
    fetchMock.mock(legacyLease(), jsonResponse({ folderId: FOLDER_ID }), folderMeta(), jsonResponse({ files: [] }), jsonResponse({ ids: [id] }), prepare(), ok(), jsonResponse(current), ok())
    await saveEntry(day, { date: day, content: small ? 'small' : 'x'.repeat(65_000) }, { keepalive: true })
    expect(fetchMock.calls[7].init?.keepalive).toBe(small)
  })

  test('reports a conflict without sending either text through Pages', async () => {
    fetchMock.mock(...await updateChecks(jsonResponse(current)), textResponse('remote', 200), jsonResponse(current), ok())
    await expect(saveEntry(day, entry, { fileId: id, baseVersion: '2', baseContent: 'base text' }))
      .rejects.toMatchObject({ remote: { entry: { date: day, content: 'remote' }, meta: current } })
    expect(fetchMock.calls[2].url).toContain('?alt=media')
    expect(JSON.stringify(fetchMock.calls)).not.toContain('base text')
  })

  test('returns the verified version when the body changed between conflict reads', async () => {
    const older = { ...current, sha256Checksum: await driveChecksum('old') }
    const newer = { ...current, version: '4', sha256Checksum: await driveChecksum(entry.content) }
    fetchMock.mock(...await updateChecks(jsonResponse(older)), textResponse(entry.content, 200),
      jsonResponse(newer), textResponse(entry.content, 200), ok())
    await expect(saveEntry(day, entry, { fileId: id, baseVersion: '2' })).resolves.toMatchObject({ version: '4' })
    expect(fetchMock.calls.some(c => c.init?.method === 'PUT' || c.init?.method === 'PATCH')).toBe(false)
  })

  test('skips both body download and redundant re-GET on a local checksum hit', async () => {
    const base = { ...current, sha256Checksum: await driveChecksum('') }
    fetchMock.mock(...await updateChecks(jsonResponse(base)), jsonResponse({ ...current, version: '4' }), ok())
    await expect(saveEntry(day, entry, { fileId: id, baseVersion: '2', baseContent: '' }))
      .resolves.toMatchObject({ version: '4' })
    expect(fetchMock.calls.filter(c => c.url.includes('alt=media'))).toHaveLength(0)
    expect(fetchMock.calls.filter(c => c.url.includes('/files/' + id + '?fields='))).toHaveLength(1)
    expect(fetchMock.calls.some(c => c.init?.method === 'PATCH')).toBe(true)
  })

  test('downloads and parses legacy bytes when the local text lacks frontmatter', async () => {
    const raw = '---\ndate: ' + day + '\n---\nbase'
    const legacy = { ...current, sha256Checksum: await driveChecksum(raw) }
    fetchMock.mock(...await updateChecks(jsonResponse(legacy)), textResponse(raw, 200),
      jsonResponse(legacy), jsonResponse({ ...current, version: '4' }), ok())
    await expect(saveEntry(day, entry, { fileId: id, baseVersion: '2', baseContent: 'base' }))
      .resolves.toMatchObject({ version: '4' })
    expect(fetchMock.calls[2].url).toContain('alt=media')
  })

  test('rebases when the text still matches the base', async () => {
    fetchMock.mock(...await updateChecks(jsonResponse(current)), textResponse('base', 200), jsonResponse(current), jsonResponse(current), jsonResponse({ ...current, version: '4' }), ok())
    await expect(saveEntry(day, entry, { fileId: id, baseVersion: '2', baseContent: 'base' })).resolves.toMatchObject({ version: '4' })
  })

  test('does not recreate an entry that disappeared', async () => {
    fetchMock.mock(...await updateChecks(jsonResponse({}, 404)), jsonResponse({ files: [] }), folderMeta(), ok())
    await expect(saveEntry(day, entry, update)).rejects.toMatchObject({ name: 'SaveConflictError', remote: null })
  })

  test('trashes the reviewed ID directly after staging', async () => {
    fetchMock.mock(legacyLease(), ...folder(), jsonResponse(current), ok(), jsonResponse({ id, trashed: true }), ok())
    await deleteEntry(day, undefined, update)
    expect(fetchMock.calls[5]).toMatchObject({ url: expect.stringContaining('/files/' + id), init: { method: 'PATCH', body: '{"trashed":true}' } })
  })

  test('does not send a trash request when the staging acknowledgement arrives after lease expiry', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const stage = {
      ...ok(),
      json: async () => {
        clock.mockReturnValue(now + WRITE_LEASE_MS)
        return { status: 'ok' }
      },
    }
    try {
      fetchMock.mock(legacyLease(), ...folder(), jsonResponse(current), stage, ok())
      await expect(deleteEntry(day, undefined, update)).rejects.toMatchObject({ status: 503 })
      expect(fetchMock.calls.some(c => c.init?.method === 'PATCH')).toBe(false)
      expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')
    } finally {
      clock.mockRestore()
    }
  })

  test('does not delete a replacement with the same version', async () => {
    fetchMock.mock(legacyLease(), ...folder(), jsonResponse({}, 404), jsonResponse({ files: [current] }), textResponse('updated', 200), jsonResponse(current), ok())
    await expect(deleteEntry(day, undefined, { ...update, fileId: 'old-file-123' })).rejects.toBeInstanceOf(SaveConflictError)
    expect(fetchMock.calls.some(c => c.init?.method === 'PATCH')).toBe(false)
  })

  test('a second device cancels and checks the old upload before accepting another writer', async () => {
    const vault = diaryCrypto()
    const key = await vault.entryKey(day)
    const pending = await vault.seal('pending:' + key, { date: day, fileId: id, bytes: 6, url: uploadUrl })
    const interrupted = () => jsonResponse({ status: 'ok', pending, lease: crypto.randomUUID() })
    fetchMock.mock(interrupted(), jsonResponse({}, 308), ok(), jsonResponse({}, 308), ok())
    await expect(saveEntry(day, entry, update)).rejects.toMatchObject({ status: 503 })
    expect(fetchMock.calls.map(c => c.init?.method ?? 'GET')).toEqual(['POST', 'PUT', 'DELETE', 'PUT', 'POST'])
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')
    fetchMock.mock(interrupted(), jsonResponse({}, 308), ok(), jsonResponse({}, 404), ok(), await lease(), jsonResponse(current), jsonResponse(current), ok())
    await expect(saveEntry(day, entry, update)).resolves.toEqual(current)
    expect(fetchMock.calls[4].init?.body).toContain('finish')
  })

  test('does not send text when staging is fenced by another writer', async () => {
    fetchMock.mock(idBatch(), legacyLease(), jsonResponse({ folderId: FOLDER_ID }), folderMeta(), jsonResponse({ files: [] }), prepare(), jsonResponse({ status: 'stale' }, 409), ok())
    await expect(saveEntry(day, entry)).rejects.toMatchObject({ status: 409 })
    expect(fetchMock.calls.some(c => c.init?.method === 'PUT')).toBe(false)
  })

  test('other devices derive the same entry key, while another vault and the metadata key cannot read records', async () => {
    const first = diaryCrypto()
    const key = await first.entryKey(day)
    const record = await first.seal('pending:' + key, { date: day, fileId: id })
    await expect(first.openServerRecord('pending:' + key, record)).rejects.toThrow()
    await unlockVaultWithKey('test-vault', new Uint8Array(32).fill(5))
    const second = diaryCrypto()
    expect(await second.entryKey(day)).toBe(key)
    expect(await second.open('pending:' + key, record)).toEqual({ date: day, fileId: id })
    await expect(second.open('hint:' + key, record)).rejects.toThrow()
    await unlockVaultWithKey('other-vault', new Uint8Array(32).fill(5))
    expect(await diaryCrypto().entryKey(day)).not.toBe(key)
    await expect(diaryCrypto().open('pending:' + key, record)).rejects.toThrow()
    expect(() => first.assertCurrent()).toThrow()
  })

  test('reconnect uses the Drive receipt to publish a sealed event and a hint for the next device', async () => {
    const vault = diaryCrypto()
    const entryKey = await vault.entryKey(day)
    const pending = await vault.seal('pending:' + entryKey, { date: day, fileId: id, bytes: 6, url: uploadUrl })
    fetchMock.mock(jsonResponse({ status: 'ok', entries: [entryKey] }),
      jsonResponse({ status: 'ok', pending, lease: crypto.randomUUID() }), jsonResponse(current), ok())
    expect(await recoverDiaryWrites()).toMatchObject({ recovered: true })
    const finish = JSON.parse(String(fetchMock.calls.at(-1)?.init?.body))
    expect(await vault.open('event', finish.event)).toEqual({ type: 'DIARY_UPDATED', date: day, version: current.version })
    expect(await vault.open('hint:' + entryKey, finish.hint)).toBe(id)
    expect(fetchMock.calls[2].url).toBe(uploadUrl)
  })

  test('does not clear an ambiguous trash request or overwrite the still-visible file', async () => {
    const vault = diaryCrypto()
    const key = await vault.entryKey(day)
    const pending = await vault.seal('pending:' + key, { date: day, ...update })
    fetchMock.mock(jsonResponse({ status: 'ok', pending, lease: crypto.randomUUID() }),
      jsonResponse({ folderId: FOLDER_ID }), jsonResponse(current), ok())
    await expect(saveEntry(day, entry, update)).rejects.toMatchObject({ status: 409 })
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')
    expect(fetchMock.calls.some(c => c.init?.method === 'PUT' || c.init?.method === 'PATCH')).toBe(false)
  })

  test('surfaces a review for an unresolved unchanged trash request so it can be kept or retried', async () => {
    const vault = diaryCrypto()
    const key = await vault.entryKey(day)
    const pending = await vault.seal('pending:' + key, { date: day, ...update })
    const interrupted = () => jsonResponse({ status: 'ok', pending, lease: crypto.randomUUID() })
    const review = { date: day, fileId: id, version: current.version, pending }

    fetchMock.mock(jsonResponse({ status: 'ok', entries: [key] }), interrupted(),
      jsonResponse({ folderId: FOLDER_ID }), jsonResponse(current), ok())
    expect(await recoverDiaryWrites()).toMatchObject({ recovered: false, reviews: [review] })

    // Retrying deletion of the exact staged version still works without triggering review.
    fetchMock.mock(interrupted(), jsonResponse(current), ...folder(), jsonResponse(current),
      ok(), jsonResponse({ id, trashed: true }), ok())
    await deleteEntry(day, undefined, update)
    expect(fetchMock.calls.some(c => c.init?.method === 'PATCH')).toBe(true)
    expect(fetchMock.calls.some(c => String(c.init?.body).includes('"pending":"' + pending + '"'))).toBe(true)

    // Keeping the intact entry clears the stalled lock without sending a trash request.
    fetchMock.mock(interrupted(), jsonResponse(current), ok())
    await keepUpdatedEntry(review)
    expect(fetchMock.calls.some(c => c.init?.method === 'PATCH' || c.init?.method === 'PUT')).toBe(false)
    const finish = JSON.parse(String(fetchMock.calls.at(-1)?.init?.body))
    expect(finish.action).toBe('finish')
    expect(finish.keep).toBe(true)
    expect(await vault.open('event', finish.event)).toEqual({ type: 'DIARY_UPDATED', date: day, version: current.version })
  })

  test('blocks replay after Keep even if the file still has the same version', async () => {
    const vault = diaryCrypto()
    const key = await vault.entryKey(day)
    const pending = await vault.seal('pending:' + key, { date: day, ...update })
    fetchMock.mock(
      jsonResponse({ status: 'ok', pending, lease: crypto.randomUUID(), deletionGeneration: 2 }),
      jsonResponse({ folderId: FOLDER_ID }), jsonResponse(current), ok(),
    )
    await keepUpdatedEntry({ date: day, fileId: id, version: current.version, pending })
    expect(JSON.parse(String(fetchMock.calls.at(-1)?.init?.body))).toMatchObject({ action: 'finish', keep: true })

    const keptDeletion = await deletionReceipt(pending)
    const afterKeep = () => jsonResponse({ status: 'ok', lease: crypto.randomUUID(), deletionGeneration: 3, keptDeletion })
    fetchMock.mock(afterKeep(), jsonResponse(current), ok())
    await keepUpdatedEntry({ date: day, fileId: id, version: current.version, pending })
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')

    for (const deletionGeneration of [undefined, 2]) {
      const queued: QueueItem = { id: 'old', type: 'REMOVE', date: day, ...update, timestamp: 1, deletionGeneration }
      const queue: Pick<SyncQueueManager, 'process'> = {
        process: async handler => { expect(await handler(queued)).toBe(true) },
      }
      const onDeleted = vi.fn()
      fetchMock.mock(afterKeep(), ok())
      const result = await replaySyncQueue(queue as SyncQueueManager, {
        owner: 'test@example.com', signal: new AbortController().signal, onDeleted,
      })
      expect(result).toMatchObject({ storageFailed: false, deletionCancelled: true })
      expect(onDeleted).not.toHaveBeenCalled()
      expect(fetchMock.calls.map(c => JSON.parse(String(c.init?.body)).action)).toEqual(['acquire', 'release'])
    }

    fetchMock.mock(afterKeep(), ...folder(), jsonResponse(current), ok(), jsonResponse({ id, trashed: true }), ok())
    await deleteEntry(day, undefined, update, { generation: 3 })
    expect(fetchMock.calls.some(c => c.init?.method === 'PATCH')).toBe(true)
  })

  test('recoverDiaryWrites caches deletion generations from inspect for subsequent offline deletes', async () => {
    const vault = diaryCrypto()
    const key = await vault.entryKey(day)
    fetchMock.mock(jsonResponse({ status: 'ok', entries: [], active: false, generations: { [key]: 4 } }))

    expect(await recoverDiaryWrites()).toMatchObject({ recovered: false, reviews: [] })
    expect(await getKnownDeletionGeneration(day)).toBe(4)
  })

  test('retried deleteEntry clears staged trash on definitive Drive refusal (403) but keeps it on 401', async () => {
    const vault = diaryCrypto()
    const key = await vault.entryKey(day)
    const pending = await vault.seal('pending:' + key, { date: day, ...update })
    const stagedAcquire = () => jsonResponse({ status: 'ok', pending, lease: crypto.randomUUID(), deletionGeneration: 1 })

    fetchMock.mock(
      stagedAcquire(), jsonResponse({ folderId: FOLDER_ID }), jsonResponse(current), ...folder(), jsonResponse(current), ok(),
      textResponse('forbidden', 403), ok(),
    )
    await expect(deleteEntry(day, undefined, update)).rejects.toMatchObject({ status: 403 })
    expect(fetchMock.calls.map(c => c.init?.method === 'POST' ? JSON.parse(String(c.init?.body)).action : c.init?.method))
      .toContain('finish')

    fetchMock.mock(
      stagedAcquire(), jsonResponse(current), ...folder(), jsonResponse(current), ok(),
      textResponse('expired', 401), ok(),
    )
    await expect(deleteEntry(day, undefined, update)).rejects.toBeInstanceOf(TokenExpiredError)
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')
  })

  test('keeps a changed entry only after review and never sends a trash request', async () => {
    const vault = diaryCrypto()
    const key = await vault.entryKey(day)
    const pending = await vault.seal('pending:' + key, { date: day, ...update })
    const interrupted = () => jsonResponse({ status: 'ok', pending, lease: crypto.randomUUID() })
    const changed = { ...current, version: '4' }
    const review = { date: day, fileId: id, version: '4', pending }
    fetchMock.mock(jsonResponse({ status: 'ok', entries: [key] }), interrupted(),
      jsonResponse({ folderId: FOLDER_ID }), jsonResponse(changed), ok())
    expect(await recoverDiaryWrites()).toMatchObject({ recovered: false, reviews: [review] })
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')

    fetchMock.mock(interrupted(), jsonResponse(changed), ok())
    await expect(deleteEntry(day, undefined, update)).rejects.toMatchObject({ status: 409, review })
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')

    fetchMock.mock(interrupted(), jsonResponse(changed), ok())
    await keepUpdatedEntry(review)
    expect(fetchMock.calls.some(c => c.init?.method === 'PATCH' || c.init?.method === 'PUT')).toBe(false)
    const finish = JSON.parse(String(fetchMock.calls.at(-1)?.init?.body))
    expect(finish.action).toBe('finish')
    expect(await vault.open('event', finish.event)).toEqual({ type: 'DIARY_UPDATED', date: day, version: '4' })
  })

  test('a stale review cannot retire another operation or acknowledge a different version', async () => {
    const vault = diaryCrypto()
    const key = await vault.entryKey(day)
    const pending = await vault.seal('pending:' + key, { date: day, ...update })
    const review = { date: day, fileId: id, version: '4', pending }
    const interrupted = () => jsonResponse({ status: 'ok', pending, lease: crypto.randomUUID() })
    fetchMock.mock(interrupted(), ok())
    await expect(keepUpdatedEntry({ ...review, pending: 'older' })).rejects.toMatchObject({ status: 409 })
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')
    fetchMock.mock(interrupted(), jsonResponse({ folderId: FOLDER_ID }), jsonResponse({ ...current, version: '5' }), ok())
    await expect(keepUpdatedEntry(review)).rejects.toMatchObject({ status: 409, review: { version: '5' } })
    expect(fetchMock.calls.at(-1)?.init?.body).toContain('release')
  })

  test('retires the pending deletion and rejects with 404 when the file is gone during review', async () => {
    const vault = diaryCrypto()
    const key = await vault.entryKey(day)
    const pending = await vault.seal('pending:' + key, { date: day, ...update })
    const review = { date: day, fileId: id, version: '4', pending }
    fetchMock.mock(
      jsonResponse({ status: 'ok', pending, lease: crypto.randomUUID() }),
      jsonResponse({ folderId: FOLDER_ID }),
      new Response(null, { status: 404 }),
      ok(),
    )
    await expect(keepUpdatedEntry(review)).rejects.toMatchObject({ status: 404 })
    const finish = JSON.parse(String(fetchMock.calls.at(-1)?.init?.body))
    expect(finish.action).toBe('finish')
    expect(finish.hint).toBeNull()
    expect(await vault.open('event', finish.event)).toEqual({ type: 'DIARY_REMOVED', date: day })
  })

  test('settles a pre-upgrade session before acquiring a new lock', async () => {
    const legacyKey = 'L'.repeat(43)
    const pending = await sealVaultValue(vaultKeyHeader()!, 'test-vault', 'diary-writer:upload:pending:' + legacyKey,
      { date: day, fileId: id, bytes: 6, url: uploadUrl })
    fetchMock.mock(jsonResponse({ status: 'legacy', entryKey: legacyKey, pending }),
      jsonResponse(current), ok(), await lease(), jsonResponse(current), jsonResponse(current), ok())
    await saveEntry(day, entry, update)
    expect(fetchMock.calls[1].url).toBe(uploadUrl)
    expect(JSON.parse(String(fetchMock.calls[2].init?.body))).toMatchObject({
      action: 'retire', entryKey: legacyKey, pending, newKey: await diaryCrypto().entryKey(day),
    })
    expect(fetchMock.calls[3].init?.body).toContain('acquire')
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

test.describe('checkEntryMetadata current fileId fallback', () => {
  test('falls back to caller fileId when DO hint is missing and skips files.list', async () => {
    const meta = validMeta('created-file-12345', '2026-04-29', '1')
    fetchMock.mock(
      jsonResponse({ status: 'ok', hint: null }),
      jsonResponse({ folderId: FOLDER_ID }),
      jsonResponse(meta),
    )

    const result = await checkEntryMetadata('2026-04-29', undefined, meta.id, undefined, true)

    expect(result).toEqual(meta)
    expect(fetchMock.calls.some(call => call.url.includes('?q='))).toBe(false)
    expect(fetchMock.calls.some(call => call.url.includes(`/files/${meta.id}?fields=`))).toBe(true)
  })

  test('falls back to caller fileId when DO hint returns 404', async () => {
    const staleHintId = 'stale-hint-12345'
    const liveMeta = validMeta('live-file-12345', '2026-04-29', '2')
    const sealedHint = await diaryCrypto().seal('hint:' + await diaryCrypto().entryKey('2026-04-29'), staleHintId)
    const fetch = vi.fn(async (url: string) => {
      if (url === '/api/drive/upload') return jsonResponse({ status: 'ok', hint: sealedHint })
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (url.includes(`/files/${staleHintId}?fields=`)) return jsonResponse({}, 404)
      if (url.includes(`/files/${liveMeta.id}?fields=`)) return jsonResponse(liveMeta)
      return jsonResponse({ files: [] })
    })
    vi.stubGlobal('fetch', fetch)

    const result = await checkEntryMetadata('2026-04-29', undefined, liveMeta.id, undefined, true)

    expect(result).toEqual(liveMeta)
    expect(fetch.mock.calls.some(([u]) => String(u).includes(`/files/${staleHintId}?fields=`))).toBe(true)
    expect(fetch.mock.calls.some(([u]) => String(u).includes(`/files/${liveMeta.id}?fields=`))).toBe(true)
  })

  test('keeps live DO hint authoritative over a stale caller fileId', async () => {
    const liveHintMeta = validMeta('hint-live-12345', '2026-04-29', '3')
    const staleCallerId = 'stale-caller-12345'
    const sealedHint = await diaryCrypto().seal('hint:' + await diaryCrypto().entryKey('2026-04-29'), liveHintMeta.id)
    const fetch = vi.fn(async (url: string) => {
      if (url === '/api/drive/upload') return jsonResponse({ status: 'ok', hint: sealedHint })
      if (url === '/api/drive/folders?current=1') return jsonResponse({ folderId: FOLDER_ID })
      if (url.includes(`/files/${liveHintMeta.id}?fields=`)) return jsonResponse(liveHintMeta)
      return jsonResponse({}, 404)
    })
    vi.stubGlobal('fetch', fetch)

    const result = await checkEntryMetadata('2026-04-29', undefined, staleCallerId, undefined, true)

    expect(result).toEqual(liveHintMeta)
    expect(fetch.mock.calls.some(([u]) => String(u).includes(`/files/${staleCallerId}?fields=`))).toBe(false)
  })
})
