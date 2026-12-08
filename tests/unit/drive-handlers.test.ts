import * as sessionStore from '../../functions/_shared/session'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { onRequestPost as onSearch } from '../../functions/api/drive/search'
import { onRequestGet as onListEntries } from '../../functions/api/drive/entries'
import { onRequestPost as onGetEntry } from '../../functions/api/drive/entry'
import { onRequestPost as onRevisions } from '../../functions/api/drive/revisions'
import { onRequestGet as onChanges } from '../../functions/api/drive/changes'
import { onRequestGet as onGetMilestones, onRequestPost as onPostMilestones, onRequestPut as onPutMilestones } from '../../functions/api/drive/milestones'
import { saveDiaryEntry as onPostEntry, removeDiaryEntry as onDeleteEntry } from '../../functions/_shared/entryMutation'
import * as drive from '../../functions/_shared/drive'
import * as s3Settings from '../../functions/_shared/s3Settings'

vi.mock('../../functions/_shared/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../functions/_shared/session')>()),
  saveSession: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../functions/_shared/s3Settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../functions/_shared/s3Settings')>()),
  mirrorEntrySave: vi.fn().mockResolvedValue(undefined),
  mirrorEntryDelete: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../functions/_shared/drive', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../functions/_shared/drive')>()),
  listEntries: vi.fn().mockResolvedValue([]),
  searchEntries: vi.fn().mockResolvedValue([{ id: 'f1' }]),
  findEntryMeta: vi.fn().mockResolvedValue({ id: 'entry-1', name: 'diary-2026-05-01.json', version: '7' }),
  getEntryContent: vi.fn().mockResolvedValue({ date: '2026-05-01', content: 'hi', updated_at: '' }),
  getEntryMeta: vi.fn().mockResolvedValue({ id: 'entry-1', name: 'diary-2026-05-01.json', version: '8' }),
  getDiaryFileMeta: vi.fn().mockResolvedValue({ id: 'entry-1', name: 'diary-2026-05-01.json', version: '8' }),
  getJsonFileMeta: vi.fn().mockResolvedValue({ id: 'milestonesFileId123', name: 'milestones.json', mimeType: 'application/json' }),
  ensureFolder: vi.fn().mockResolvedValue('folder-1'),
  saveEntry: vi.fn().mockResolvedValue({ id: 'entry-1', name: 'diary-2026-05-01.json', version: '9' }),
  listRevisions: vi.fn().mockResolvedValue([]),
  getRevisionContent: vi.fn().mockResolvedValue({ date: '2026-05-01', content: 'hi', updated_at: '' }),
  getStartPageToken: vi.fn().mockResolvedValue('tok-init'),
  getChanges: vi.fn().mockResolvedValue({ changes: [{ fileId: 'f1', removed: false }], newStartPageToken: 'tok-next' }),
  findJsonFile: vi.fn().mockResolvedValue(null),
  findJsonFiles: vi.fn().mockResolvedValue({}),
  readJsonFile: vi.fn().mockResolvedValue([]),
  writeJsonFile: vi.fn().mockResolvedValue({ id: 'milestones-file', name: 'milestones.json' }),
  trashEntry: vi.fn().mockResolvedValue(undefined),
}))

function makeContext(overrides: Record<string, unknown> = {}) {
  return {
    request: new Request('http://localhost/'),
    data: { accessToken: 'tok', sessionId: 'sid', session: {} },
    env: {},
    waitUntil: vi.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('list entries handler', () => {
  it('fetches start page token in parallel with listing entries', async () => {
    let listResolves: (() => void) | undefined
    let tokenResolves: (() => void) | undefined
    const listStarted = vi.fn()
    const tokenStarted = vi.fn()

    vi.mocked(drive.listEntries).mockImplementationOnce(() => {
      listStarted()
      return new Promise(resolve => { listResolves = () => resolve([{ id: 'f1', name: 'diary-2026-05-01.txt', version: '1' }]) })
    })
    vi.mocked(drive.getStartPageToken).mockImplementationOnce(() => {
      tokenStarted()
      return new Promise(resolve => { tokenResolves = () => resolve('tok-fresh') })
    })

    const put = vi.fn()
    const ctx = makeContext({ env: { SESSIONS: { get: vi.fn().mockResolvedValue(null), put } } })
    const resPromise = onListEntries(ctx as any)

    // Both calls should have started before either resolves
    expect(listStarted).toHaveBeenCalledOnce()
    expect(tokenStarted).toHaveBeenCalledOnce()

    // Resolve both
    listResolves!()
    tokenResolves!()
    const res = await resPromise

    expect(res.status).toBe(200)
    const body = await res.json() as { files: unknown[] }
    expect(body.files).toHaveLength(1)
    expect(sessionStore.saveSession).toHaveBeenCalledOnce()
  })

  it('still returns entries when getStartPageToken fails', async () => {
    vi.mocked(drive.getStartPageToken).mockRejectedValueOnce(new Error('token fetch failed'))

    const put = vi.fn()
    const ctx = makeContext({ env: { SESSIONS: { get: vi.fn().mockResolvedValue(null), put } } })
    const res = await onListEntries(ctx as any)

    expect(res.status).toBe(200)
    const body = await res.json() as { files: unknown[] }
    expect(body.files).toEqual([])
    // Session should not be updated when token fetch fails
    expect(sessionStore.saveSession).not.toHaveBeenCalled()
  })
})

describe('search handler', () => {
  function searchRequest(query: string) {
    return new Request('http://localhost/api/drive/search', { method: 'POST', body: JSON.stringify({ query }) })
  }
  it('returns empty array for blank query', async () => {
    const ctx = makeContext({ request: searchRequest('') })
    const res = await onSearch(ctx as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ files: [] })
  })

  it('returns empty array when query exceeds 500 characters', async () => {
    const q = 'a'.repeat(501)
    const ctx = makeContext({ request: searchRequest(q) })
    const res = await onSearch(ctx as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ files: [] })
  })

  it('accepts a query of exactly 500 characters', async () => {
    const q = 'a'.repeat(500)
    const ctx = makeContext({ request: searchRequest(q) })
    const res = await onSearch(ctx as any)
    expect(res.status).toBe(200)
    const body = await res.json() as { files: unknown[] }
    expect(body.files).toHaveLength(1)
  })
})

describe('milestones handler', () => {
  it('returns the stored list from milestones.json', async () => {
    vi.mocked(drive.findJsonFiles).mockResolvedValueOnce({ 'milestones.json': 'milestones-file' })
    vi.mocked(drive.readJsonFile).mockResolvedValueOnce([
      { id: 'birthday', label: 'Birthday', date: '2020-05-10' },
    ])

    const res = await onGetMilestones(makeContext() as any)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([
      { id: 'birthday', label: 'Birthday', date: '2020-05-10' },
    ])
    expect(drive.readJsonFile).toHaveBeenCalledWith('tok', 'milestones-file')
  })

  it('reuses cached milestones_file_id without listing Drive and falls back on 404', async () => {
    vi.mocked(drive.readJsonFile).mockResolvedValueOnce([{ id: 'b', label: 'B', date: '2020-05-10' }])
    const res = await onGetMilestones(makeContext({ data: { accessToken: 'tok', sessionId: 'sid', session: { milestones_file_id: 'cached-ms' } } }) as any)
    expect(res.status).toBe(200)
    expect(drive.findJsonFiles).not.toHaveBeenCalled()
    expect(drive.readJsonFile).toHaveBeenCalledWith('tok', 'cached-ms')

    vi.mocked(drive.readJsonFile)
      .mockRejectedValueOnce(new drive.DriveError(404, 'not_found'))
      .mockResolvedValueOnce([{ id: 'c', label: 'C', date: '2021-06-01' }])
    vi.mocked(drive.findJsonFiles).mockResolvedValueOnce({ 'milestones.json': 'fresh-ms' })
    const res2 = await onGetMilestones(makeContext({ data: { accessToken: 'tok', sessionId: 'sid', session: { milestones_file_id: 'stale-ms' } } }) as any)
    expect(res2.status).toBe(200)
    expect(drive.findJsonFiles).toHaveBeenCalledOnce()
    expect(drive.readJsonFile).toHaveBeenLastCalledWith('tok', 'fresh-ms')
  })

  it('falls back to anniversaries.json when milestones.json does not exist', async () => {
    vi.mocked(drive.findJsonFiles).mockResolvedValueOnce({ 'anniversaries.json': 'legacy-file' })
    vi.mocked(drive.readJsonFile).mockResolvedValueOnce([
      { id: 'birthday', label: 'Birthday', date: '2020-05-10' },
    ])

    const res = await onGetMilestones(makeContext() as any)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([
      { id: 'birthday', label: 'Birthday', date: '2020-05-10' },
    ])
    expect(drive.readJsonFile).toHaveBeenCalledWith('tok', 'legacy-file')
  })

  it('rejects impossible calendar dates', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'PUT',
        body: JSON.stringify([{ id: 'bad', label: 'Bad', date: '2026-02-30' }]),
      }),
    })

    const res = await onPutMilestones(ctx as any)

    expect(res.status).toBe(400)
    expect(drive.writeJsonFile).not.toHaveBeenCalled()
  })

  it('rejects more than fifty milestones', async () => {
    const body = Array.from({ length: 51 }, (_, i) => ({
      id: `milestone-${i}`,
      label: `Milestone ${i}`,
      date: '2020-05-10',
      showBadge: false,
    }))
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    })

    const res = await onPutMilestones(ctx as any)

    expect(res.status).toBe(400)
    expect(drive.writeJsonFile).not.toHaveBeenCalled()
  })

  it('rejects more than five enabled badges', async () => {
    const body = Array.from({ length: 6 }, (_, i) => ({
      id: `milestone-${i}`,
      label: `Milestone ${i}`,
      date: '2020-05-10',
    }))
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    })

    const res = await onPutMilestones(ctx as any)

    expect(res.status).toBe(400)
    expect(drive.writeJsonFile).not.toHaveBeenCalled()
  })

  it('updates the existing Drive file with sanitized body', async () => {
    vi.mocked(drive.findJsonFiles).mockResolvedValueOnce({ 'milestones.json': 'milestones-file' })
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'PUT',
        body: JSON.stringify([{ id: 'birthday', label: 'Birthday', date: '2020-05-10' }]),
      }),
    })

    const res = await onPutMilestones(ctx as any)

    expect(res.status).toBe(200)
    expect(drive.writeJsonFile).toHaveBeenCalledWith(
      'tok',
      'folder-1',
      'milestones.json',
      [{ id: 'birthday', label: 'Birthday', date: '2020-05-10' }],
      'milestones-file',
    )
  })

  it('trashes legacy anniversaries.json only after writing milestones.json', async () => {
    vi.mocked(drive.findJsonFiles).mockResolvedValueOnce({ 'anniversaries.json': 'legacy-file' })
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'PUT',
        body: JSON.stringify([{ id: 'birthday', label: 'Birthday', date: '2020-05-10' }]),
      }),
    })

    await onPutMilestones(ctx as any)

    expect(drive.trashEntry).toHaveBeenCalledExactlyOnceWith('tok', 'legacy-file')
    expect(vi.mocked(drive.writeJsonFile).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(drive.trashEntry).mock.invocationCallOrder[0])
  })

  it('does not trash the legacy settings when writing the replacement fails', async () => {
    vi.mocked(drive.findJsonFiles).mockResolvedValueOnce({ 'anniversaries.json': 'legacy-file' })
    vi.mocked(drive.writeJsonFile).mockRejectedValueOnce(new drive.DriveError(403, 'Forbidden'))
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', { method: 'PUT', body: '[]' }),
    })
    expect((await onPutMilestones(ctx as any)).status).toBe(500)
    expect(drive.trashEntry).not.toHaveBeenCalled()
  })

  it('rejects an empty label', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'PUT',
        body: JSON.stringify([{ id: 'a', label: '   ', date: '2020-05-10' }]),
      }),
    })
    const res = await onPutMilestones(ctx as any)
    expect(res.status).toBe(400)
    expect(drive.writeJsonFile).not.toHaveBeenCalled()
  })

  it('rejects a label exceeding 100 characters', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'PUT',
        body: JSON.stringify([{ id: 'a', label: 'x'.repeat(101), date: '2020-05-10' }]),
      }),
    })
    const res = await onPutMilestones(ctx as any)
    expect(res.status).toBe(400)
    expect(drive.writeJsonFile).not.toHaveBeenCalled()
  })

  it('rejects an empty id', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'PUT',
        body: JSON.stringify([{ id: '  ', label: 'Birthday', date: '2020-05-10' }]),
      }),
    })
    const res = await onPutMilestones(ctx as any)
    expect(res.status).toBe(400)
    expect(drive.writeJsonFile).not.toHaveBeenCalled()
  })

  it('returns [] when the stored file contains corrupted JSON', async () => {
    vi.mocked(drive.findJsonFiles).mockResolvedValueOnce({ 'milestones.json': 'milestones-file' })
    vi.mocked(drive.readJsonFile).mockRejectedValueOnce(new SyntaxError('Unexpected token'))

    const res = await onGetMilestones(makeContext() as any)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
  })

  it('returns [] when the stored file contains valid JSON that is not an array', async () => {
    vi.mocked(drive.findJsonFiles).mockResolvedValueOnce({ 'milestones.json': 'milestones-file' })
    vi.mocked(drive.readJsonFile).mockResolvedValueOnce({ unexpected: true })

    const res = await onGetMilestones(makeContext() as any)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
  })

  it('returns only folderId and fileId when metadata=1 is requested', async () => {
    vi.mocked(drive.findJsonFiles).mockResolvedValueOnce({ 'milestones.json': 'milestones-file-123' })
    const res = await onGetMilestones(makeContext({
      request: new Request('http://localhost/api/drive/milestones?metadata=1'),
    }) as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ folderId: 'folder-1', fileId: 'milestones-file-123', isLegacy: false })
    expect(drive.readJsonFile).not.toHaveBeenCalled()
  })

  it('clears stale milestones_file_id when metadata=1&refresh=1 finds no milestones.json', async () => {
    vi.mocked(drive.findJsonFiles).mockResolvedValueOnce({})
    const session: { folder_id: string; milestones_file_id?: string } = {
      folder_id: 'folder-1',
      milestones_file_id: 'deleted-ms',
    }
    const res = await onGetMilestones(makeContext({
      request: new Request('http://localhost/api/drive/milestones?metadata=1&refresh=1'),
      data: { accessToken: 'tok', sessionId: 'sid', session },
    }) as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ folderId: 'folder-1', fileId: null, isLegacy: false })
    expect(session.milestones_file_id).toBeUndefined()
    expect(sessionStore.saveSession).toHaveBeenCalledWith('sid', expect.objectContaining({ folder_id: 'folder-1', milestones_file_id: undefined }), expect.any(Object))
  })

  it('validates and persists milestones_file_id and notifies sync on POST /api/drive/milestones', async () => {
    const notifySyncEvent = vi.fn().mockResolvedValue(undefined)
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'POST',
        body: JSON.stringify({ fileId: 'milestonesFileId123' }),
      }),
      data: { accessToken: 'tok', sessionId: 'sid', session: { user_id: 'u1' } },
      env: { S3_WORKFLOW_SERVICE: { notifySyncEvent } },
    })
    const res = await onPostMilestones(ctx as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(drive.getJsonFileMeta).toHaveBeenCalledWith('tok', 'sid', expect.any(Object), expect.any(Object), 'milestonesFileId123', 'milestones.json')
    expect(sessionStore.saveSession).toHaveBeenCalledOnce()
    expect(notifySyncEvent).toHaveBeenCalledWith(expect.objectContaining({ event: { type: 'MILESTONES_UPDATED' } }))
  })

  it('rejects unauthorized or non-matching fileId on POST /api/drive/milestones without saving', async () => {
    vi.mocked(drive.getJsonFileMeta).mockRejectedValueOnce(new drive.DriveError(404, 'not_found'))
    const notifySyncEvent = vi.fn().mockResolvedValue(undefined)
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'POST',
        body: JSON.stringify({ fileId: 'outsideDiaryFile123' }),
      }),
      data: { accessToken: 'tok', sessionId: 'sid', session: { user_id: 'u1' } },
      env: { S3_WORKFLOW_SERVICE: { notifySyncEvent } },
    })
    const res = await onPostMilestones(ctx as any)
    expect(res.status).toBe(404)
    expect(sessionStore.saveSession).not.toHaveBeenCalled()
    expect(notifySyncEvent).not.toHaveBeenCalled()
  })

  it('skips getJsonFileMeta on POST /api/drive/milestones when session already holds fileId', async () => {
    const notifySyncEvent = vi.fn().mockResolvedValue(undefined)
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'POST',
        body: JSON.stringify({ fileId: 'milestonesFileId123' }),
      }),
      data: { accessToken: 'tok', sessionId: 'sid', session: { user_id: 'u1', milestones_file_id: 'milestonesFileId123' } },
      env: { S3_WORKFLOW_SERVICE: { notifySyncEvent } },
    })
    const res = await onPostMilestones(ctx as any)
    expect(res.status).toBe(200)
    expect(drive.getJsonFileMeta).not.toHaveBeenCalled()
    expect(sessionStore.saveSession).not.toHaveBeenCalled()
    expect(notifySyncEvent).toHaveBeenCalledOnce()
  })

  it('rejects oversized search and milestones PUT bodies with 413', async () => {
    const bigSearch = await onSearch(makeContext({
      request: new Request('http://localhost/api/drive/search', {
        method: 'POST',
        body: JSON.stringify({ query: 'x'.repeat(5000) }),
      }),
    }) as any)
    expect(bigSearch.status).toBe(413)

    const bigMilestones = await onPutMilestones(makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'PUT',
        body: JSON.stringify([{ id: '1', label: 'x'.repeat(65 * 1024), date: '2026-01-01' }]),
      }),
    }) as any)
    expect(bigMilestones.status).toBe(413)
  })
})

describe('get entry handler', () => {
  it('returns the meta from the date lookup without an extra Drive metadata fetch', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'metadata', date: '2026-05-01' }),
      }),
    })
    const res = await onGetEntry(ctx as any)

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      meta: { id: 'entry-1', version: '7' },
    })
    expect(drive.findEntryMeta).toHaveBeenCalledOnce()
    expect(drive.getEntryContent).not.toHaveBeenCalled()
    expect(drive.getEntryMeta).not.toHaveBeenCalled()
  })

  it('rejects entry requests without a valid date', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'metadata' }),
      }),
    })
    const res = await onGetEntry(ctx as any)
    expect(res.status).toBe(400)
    expect(drive.getEntryContent).not.toHaveBeenCalled()
  })

  it('sanitizes raw DriveError upstream response bodies before returning to clients', async () => {
    vi.mocked(drive.findEntryMeta).mockRejectedValueOnce(new drive.DriveError(403, '{"error":"raw-upstream-secret"}'))
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'metadata', date: '2026-05-01' }),
      }),
    })
    const res = await onGetEntry(ctx as any)
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(JSON.stringify(body)).not.toContain('raw-upstream-secret')
    expect(body).toEqual({ error: 'Google Drive access denied' })
  })

  it('validates a provided fileId against the diary folder and date before reading', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'metadata', date: '2026-05-01', fileId: 'validFileId1234567890' }),
      }),
    })
    const res = await onGetEntry(ctx as any)

    expect(res.status).toBe(200)
    expect(drive.getDiaryFileMeta).toHaveBeenCalledWith(
      'tok',
      'sid',
      {},
      {},
      'validFileId1234567890',
      '2026-05-01',
    )
    expect(drive.getEntryContent).not.toHaveBeenCalled()
  })
})

describe('post entry handler', () => {
  it.each([
    { force: true, baseVersion: '8' },
    { force: true, baseVersion: null },
    {},
  ])('rejects an unauthorized file without saving or mirroring with options %j', async (options) => {
    vi.mocked(drive.getDiaryFileMeta).mockRejectedValueOnce(new drive.DriveError(404, 'not_found'))
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry/2026-05-01', {
        method: 'POST',
        body: JSON.stringify({ content: 'overwrite', fileId: 'outsideDiaryFile123', ...options }),
      }),
      params: { date: '2026-05-01' },
    })

    const res = await onPostEntry(ctx as any)

    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ conflict: null })
    expect(drive.saveEntry).not.toHaveBeenCalled()
    expect(s3Settings.mirrorEntrySave).not.toHaveBeenCalled()
    expect(drive.getEntryContent).not.toHaveBeenCalled()
  })

  it('allows force to bypass version conflicts only after authorizing the diary file', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry/2026-05-01', {
        method: 'POST',
        body: JSON.stringify({ content: 'overwrite', fileId: 'validFileId1234567890', force: true, baseVersion: 'old' }),
      }),
      params: { date: '2026-05-01' },
    })

    const res = await onPostEntry(ctx as any)

    expect(res.status).toBe(200)
    expect(drive.getDiaryFileMeta).toHaveBeenCalledWith('tok', 'sid', {}, {}, 'validFileId1234567890', '2026-05-01', { withinCoordinator: true })
    expect(drive.saveEntry).toHaveBeenCalledWith('tok', { date: '2026-05-01', content: 'overwrite' }, 'folder-1', 'entry-1')
    expect(drive.getEntryContent).not.toHaveBeenCalled()
  })

  it('rejects oversized entries', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry/2026-05-01', {
        method: 'POST',
        body: JSON.stringify({ content: 'a'.repeat(500_001) }),
      }),
      params: { date: '2026-05-01' },
    })

    const res = await onPostEntry(ctx as any)

    expect(res.status).toBe(413)
  })

  it('validates the current Drive file before saving when fileId is known and baseVersion is provided', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry/2026-05-01', {
        method: 'POST',
        body: JSON.stringify({ content: 'updated', fileId: 'validFileId1234567890', baseVersion: '8' }),
      }),
      params: { date: '2026-05-01' },
    })

    const res = await onPostEntry(ctx as any)

    expect(res.status).toBe(200)
    expect(drive.getDiaryFileMeta).toHaveBeenCalledWith(
      'tok',
      'sid',
      {},
      {},
      'validFileId1234567890',
      '2026-05-01',
      { withinCoordinator: true },
    )
    expect(drive.saveEntry).toHaveBeenCalledWith(
      'tok',
      expect.objectContaining({ date: '2026-05-01', content: 'updated' }),
      'folder-1',
      'entry-1',
    )
    expect(drive.getEntryContent).not.toHaveBeenCalled()
  })

  it('skips conflict fetch when current Drive version still matches baseVersion', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry/2026-05-01', {
        method: 'POST',
        body: JSON.stringify({ content: 'updated', fileId: 'validFileId1234567890', baseVersion: '8' }),
      }),
      params: { date: '2026-05-01' },
    })

    const res = await onPostEntry(ctx as any)

    expect(res.status).toBe(200)
    expect(drive.getDiaryFileMeta).toHaveBeenCalledOnce()
    expect(drive.getEntryContent).not.toHaveBeenCalled()
    expect(drive.saveEntry).toHaveBeenCalledWith(
      'tok',
      expect.any(Object),
      'folder-1',
      'entry-1',
    )
  })

  it('returns a conflict without saving when current Drive content differs from baseContent', async () => {
    vi.mocked(drive.getDiaryFileMeta).mockResolvedValueOnce({ id: 'entry-1', name: 'diary-2026-05-01.json', version: '9' })
    vi.mocked(drive.getEntryContent).mockResolvedValueOnce({ date: '2026-05-01', content: 'remote edit' })
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry/2026-05-01', {
        method: 'POST',
        body: JSON.stringify({
          content: 'updated',
          fileId: 'validFileId1234567890',
          baseVersion: '8',
          baseContent: 'local base',
        }),
      }),
      params: { date: '2026-05-01' },
    })

    const res = await onPostEntry(ctx as any)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({
      conflict: {
        entry: { content: 'remote edit' },
        meta: { version: '9' },
      },
    })
    expect(drive.saveEntry).not.toHaveBeenCalled()
  })

  it('falls through to legacy path when fileId is provided but baseVersion is null', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry/2026-05-01', {
        method: 'POST',
        body: JSON.stringify({ content: 'updated', fileId: 'validFileId1234567890', baseVersion: null }),
      }),
      params: { date: '2026-05-01' },
    })
    const res = await onPostEntry(ctx as any)
    // Legacy path: remote file exists (version '7') but client has no version → 409 conflict.
    // Before the fix this silently PATCHed via the optimistic path with no If-Match.
    expect(res.status).toBe(409)
    expect(drive.findEntryMeta).toHaveBeenCalledOnce()
    expect(drive.getDiaryFileMeta).not.toHaveBeenCalled()
    expect(drive.saveEntry).not.toHaveBeenCalled()
  })

  it('saves when current Drive version changed but remote content still matches baseContent', async () => {
    vi.mocked(drive.getDiaryFileMeta).mockResolvedValueOnce({ id: 'entry-1', name: 'diary-2026-05-01.json', version: '9' })
    vi.mocked(drive.getEntryContent).mockResolvedValueOnce({ date: '2026-05-01', content: 'local base' })
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry/2026-05-01', {
        method: 'POST',
        body: JSON.stringify({
          content: 'updated',
          fileId: 'validFileId1234567890',
          baseVersion: '8',
          baseContent: 'local base',
        }),
      }),
      params: { date: '2026-05-01' },
    })

    const res = await onPostEntry(ctx as any)

    expect(res.status).toBe(200)
    expect(drive.getEntryContent).toHaveBeenCalledWith('tok', 'entry-1', '2026-05-01')
    expect(drive.saveEntry).toHaveBeenCalledOnce()
    expect(drive.saveEntry).toHaveBeenCalledWith(
      'tok',
      expect.objectContaining({ date: '2026-05-01', content: 'updated' }),
      'folder-1',
      'entry-1',
    )
  })

  it('passes the saved Drive version through to mirrorEntrySave for S3 ordering', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry/2026-05-01', {
        method: 'POST',
        body: JSON.stringify({ content: 'updated', fileId: 'validFileId1234567890', baseVersion: '8' }),
      }),
      params: { date: '2026-05-01' },
    })

    await onPostEntry(ctx as any)

    expect(s3Settings.mirrorEntrySave).toHaveBeenCalledWith('tok', 'sid', {}, {}, '2026-05-01', 'updated', 'entry-1', '9')
  })
})

describe('delete entry handler', () => {
  it.each<Record<string, string>>([
    {}, { 'If-Match': '7' }, { 'X-Linger-File-Id': 'entry-1' },
    { 'X-Linger-File-Id': 'entry-1', 'If-Match': '6' },
    { 'X-Linger-File-Id': 'old-file', 'If-Match': '7' },
  ])('calls neither trash nor save for incomplete/stale delete preconditions %j', async headers => {
    const ctx = makeContext({
      request: new Request('http://localhost/', { method: 'DELETE', headers }), params: { date: '2026-05-01' },
    })
    expect([409, 428]).toContain((await onDeleteEntry(ctx as any)).status)
    expect(drive.trashEntry).toHaveBeenCalledTimes(0)
    expect(drive.saveEntry).toHaveBeenCalledTimes(0)
    expect(s3Settings.mirrorEntryDelete).toHaveBeenCalledTimes(0)
  })

  it('does not call trash when the Drive lookup fails', async () => {
    vi.mocked(drive.findEntryMeta).mockRejectedValueOnce(new drive.DriveError(403, 'Forbidden'))
    const ctx = makeContext({
      request: new Request('http://localhost/', { method: 'DELETE', headers: { 'X-Linger-File-Id': 'entry-1', 'If-Match': '7' } }),
      params: { date: '2026-05-01' },
    })
    expect((await onDeleteEntry(ctx as any)).status).toBe(403)
    expect(drive.trashEntry).toHaveBeenCalledTimes(0)
    expect(drive.saveEntry).toHaveBeenCalledTimes(0)
    expect(s3Settings.mirrorEntryDelete).toHaveBeenCalledTimes(0)
  })

  it('mirrors the delete to S3 after removing the Drive file', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry/2026-05-01', { method: 'DELETE', headers: { 'X-Linger-File-Id': 'entry-1', 'If-Match': '7' } }),
      params: { date: '2026-05-01' },
    })

    const res = await onDeleteEntry(ctx as any)

    expect(res.status).toBe(204)
    expect(drive.trashEntry).toHaveBeenCalledExactlyOnceWith('tok', 'entry-1')
    expect(s3Settings.mirrorEntryDelete).toHaveBeenCalledWith('tok', 'sid', {}, {}, '2026-05-01')
  })
})

describe('list revisions handler', () => {
  it('rejects fileId shorter than 10 characters', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/revisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: 'short' }),
      }),
    })
    const res = await onRevisions(ctx as any)
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'Invalid file ID' })
  })

  it('rejects fileId with invalid characters', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/revisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: 'invalid/file/id!!' }),
      }),
    })
    const res = await onRevisions(ctx as any)
    expect(res.status).toBe(400)
  })

  it('accepts a valid fileId and checks metadata in parallel with listing revisions', async () => {
    const metaStarted = vi.fn()
    const revStarted = vi.fn()
    let resolveMeta!: () => void
    let resolveRev!: () => void
    vi.mocked(drive.getDiaryFileMeta).mockImplementationOnce(() => {
      metaStarted()
      return new Promise(resolve => { resolveMeta = () => resolve({ id: 'validFileId1234567890', name: 'diary-2026-05-01.txt' }) })
    })
    vi.mocked(drive.listRevisions).mockImplementationOnce(() => {
      revStarted()
      return new Promise(resolve => { resolveRev = () => resolve([{ id: 'rev-1', modifiedTime: '2026-05-01T00:00:00Z' }]) })
    })

    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/revisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: 'validFileId1234567890' }),
      }),
    })
    const resPromise = onRevisions(ctx as any)

    await vi.waitFor(() => {
      expect(metaStarted).toHaveBeenCalledOnce()
      expect(revStarted).toHaveBeenCalledOnce()
    })
    resolveMeta()
    resolveRev()

    const res = await resPromise
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([{ id: 'rev-1', modifiedTime: '2026-05-01T00:00:00Z' }])
  })
})

describe('changes handler', () => {
  function changesContext(session: Record<string, unknown>) {
    const put = vi.fn()
    const ctx = {
      request: new Request('http://localhost/api/drive/changes'),
      data: { accessToken: 'tok', sessionId: 'sid', session },
      env: { SESSIONS: { get: vi.fn().mockResolvedValue(null), put } },
    }
    return { ctx, put }
  }

  it('initialises the start page token and returns empty changes when none is stored', async () => {
    const session: Record<string, unknown> = {}
    const { ctx } = changesContext(session)

    const res = await onChanges(ctx as any)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ changes: [], newStartPageToken: 'tok-init' })
    expect(drive.getStartPageToken).toHaveBeenCalledOnce()
    expect(drive.getChanges).not.toHaveBeenCalled()
    expect(sessionStore.saveSession).toHaveBeenCalledOnce()
  })

  it('returns changes and persists newStartPageToken when a token is stored', async () => {
    const session: Record<string, unknown> = { changes_start_page_token: 'tok-old' }
    const { ctx } = changesContext(session)

    const res = await onChanges(ctx as any)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ changes: [{ fileId: 'f1', removed: false }], newStartPageToken: 'tok-next' })
    expect(drive.getChanges).toHaveBeenCalledWith('tok', 'tok-old')
    expect(sessionStore.saveSession).toHaveBeenCalledOnce()
  })

  it('skips saving the session when newStartPageToken has not changed', async () => {
    vi.mocked(drive.getChanges).mockResolvedValueOnce({ changes: [], newStartPageToken: 'tok-same' })
    const session: Record<string, unknown> = { changes_start_page_token: 'tok-same' }
    const { ctx } = changesContext(session)

    const res = await onChanges(ctx as any)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ changes: [], newStartPageToken: 'tok-same' })
    expect(sessionStore.saveSession).not.toHaveBeenCalled()
  })

  it('resets the token and returns empty changes when the stored token is stale (400)', async () => {
    vi.mocked(drive.getChanges).mockRejectedValueOnce(new drive.DriveError(400, 'Invalid pageToken'))
    const session: Record<string, unknown> = { changes_start_page_token: 'tok-stale' }
    const { ctx } = changesContext(session)

    const res = await onChanges(ctx as any)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ changes: [], newStartPageToken: 'tok-init' })
    expect(drive.getStartPageToken).toHaveBeenCalledOnce()
  })
})

describe('get revision content handler', () => {
  it('rejects fileId shorter than 10 characters', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/revisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: 'short', revisionId: 'rev1' }),
      }),
    })
    const res = await onRevisions(ctx as any)
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'Invalid file ID' })
  })

  it('rejects revisionId with invalid characters', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/revisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: 'validFileId1234567890', revisionId: 'bad/rev' }),
      }),
    })
    const res = await onRevisions(ctx as any)
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'Invalid revision ID' })
  })

  it('accepts valid fileId and revisionId', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/revisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: 'validFileId1234567890', revisionId: 'rev-1' }),
      }),
    })
    const res = await onRevisions(ctx as any)
    expect(res.status).toBe(200)
  })
})
