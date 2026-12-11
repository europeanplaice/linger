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
  findEntryMeta: vi.fn().mockResolvedValue({ id: 'entry-1', name: 'diary-2026-05-01.json', version: '7' }),
  getEntryContent: vi.fn().mockResolvedValue({ date: '2026-05-01', content: 'hi', updated_at: '' }),
  getEntryMeta: vi.fn().mockResolvedValue({ id: 'entry-1', name: 'diary-2026-05-01.json', version: '8' }),
  getDiaryFileMeta: vi.fn().mockResolvedValue({ id: 'entry-1', name: 'diary-2026-05-01.json', version: '8' }),
  getJsonFileMeta: vi.fn().mockResolvedValue({ id: 'milestonesFileId123', name: 'milestones.json', mimeType: 'application/json' }),
  ensureFolder: vi.fn().mockResolvedValue('folder-1'),
  saveEntry: vi.fn().mockResolvedValue({ id: 'entry-1', name: 'diary-2026-05-01.json', version: '9' }),
  listRevisions: vi.fn().mockResolvedValue([]),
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
  it('returns 410 Gone for server-side entry listing without touching Drive or session storage', async () => {
    const put = vi.fn()
    const ctx = makeContext({ env: { SESSIONS: { get: vi.fn().mockResolvedValue(null), put } } })
    const res = await onListEntries(ctx as any)

    expect(res.status).toBe(410)
    expect(drive.listEntries).not.toHaveBeenCalled()
    expect(drive.getStartPageToken).not.toHaveBeenCalled()
    expect(sessionStore.saveSession).not.toHaveBeenCalled()
  })
})

describe('search handler', () => {
  function searchRequest(query: string) {
    return new Request('http://localhost/api/drive/search', { method: 'POST', body: JSON.stringify({ query }) })
  }
  it('returns 410 Gone for legacy server-side search requests', async () => {
    const res = await onSearch(makeContext({ request: searchRequest('coffee') }) as any)
    expect(res.status).toBe(410)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(drive.listEntries).not.toHaveBeenCalled()
  })

  it('returns 410 Gone even for blank or oversized queries without touching Drive', async () => {
    const blank = await onSearch(makeContext({ request: searchRequest('') }) as any)
    expect(blank.status).toBe(410)
    const big = await onSearch(makeContext({ request: searchRequest('x'.repeat(5000)) }) as any)
    expect(big.status).toBe(410)
  })
})

describe('milestones handler', () => {
  it('returns 410 Gone for GET /api/drive/milestones (both with and without metadata=1)', async () => {
    for (const url of ['http://localhost/api/drive/milestones', 'http://localhost/api/drive/milestones?metadata=1&refresh=1']) {
      const res = await onGetMilestones(makeContext({
        request: new Request(url),
      }) as any)
      expect(res.status).toBe(410)
    }
    expect(drive.readJsonFile).not.toHaveBeenCalled()
    expect(drive.findJsonFiles).not.toHaveBeenCalled()
    expect(sessionStore.saveSession).not.toHaveBeenCalled()
  })

  it('returns 410 Gone for legacy PUT /api/drive/milestones without writing to Drive', async () => {
    const res = await onPutMilestones(makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'PUT',
        body: JSON.stringify([{ id: 'birthday', label: 'Birthday', date: '2020-05-10' }]),
      }),
    }) as any)
    expect(res.status).toBe(410)
    expect(drive.writeJsonFile).not.toHaveBeenCalled()
    expect(drive.trashEntry).not.toHaveBeenCalled()
  })

  it('notifies sync on token-free POST /api/drive/milestones without touching Drive', async () => {
    const notifySyncEvent = vi.fn().mockResolvedValue(undefined)
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/milestones', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
      data: { sessionId: 'sid', session: { user_id: 'u1' } },
      env: { S3_WORKFLOW_SERVICE: { notifySyncEvent } },
    })
    const res = await onPostMilestones(ctx as any)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(drive.getJsonFileMeta).not.toHaveBeenCalled()
    expect(sessionStore.saveSession).not.toHaveBeenCalled()
    expect(notifySyncEvent).toHaveBeenCalledWith(expect.objectContaining({ event: { type: 'MILESTONES_UPDATED' } }))
  })
})

describe('get entry handler', () => {
  it('returns 410 Gone for server-side metadata and delete requests without touching Drive', async () => {
    for (const action of ['metadata', 'delete'] as const) {
      const ctx = makeContext({
        request: new Request('http://localhost/api/drive/entry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, date: '2026-05-01' }),
        }),
      })
      const res = await onGetEntry(ctx as any)
      expect(res.status).toBe(410)
    }
    expect(drive.findEntryMeta).not.toHaveBeenCalled()
    expect(drive.getEntryContent).not.toHaveBeenCalled()
    expect(drive.getDiaryFileMeta).not.toHaveBeenCalled()
  })

  it('rejects entry requests without a valid date', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/entry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'deleted' }),
      }),
    })
    const res = await onGetEntry(ctx as any)
    expect(res.status).toBe(400)
    expect(drive.getEntryContent).not.toHaveBeenCalled()
  })

  it('returns cached file-hint and processes token-free deleted notifications via coordinator', async () => {
    const markEntryDeleted = vi.fn().mockResolvedValue(undefined)
    const getEntryFileIdHint = vi.fn().mockResolvedValue('entry-1')
    const hintRes = await onGetEntry(makeContext({
      request: new Request('http://localhost/api/drive/entry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'file-hint', date: '2026-05-01' }),
      }),
      data: { sessionId: 'sid', session: { user_id: 'u1' } },
      env: { S3_WORKFLOW_SERVICE: { markEntryDeleted, getEntryFileIdHint } },
    }) as any)
    expect(hintRes.status).toBe(200)
    expect(await hintRes.json()).toEqual({ fileId: 'entry-1' })

    const delRes = await onGetEntry(makeContext({
      request: new Request('http://localhost/api/drive/entry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'deleted', date: '2026-05-01' }),
      }),
      data: { sessionId: 'sid', session: { user_id: 'u1' } },
      env: { S3_WORKFLOW_SERVICE: { markEntryDeleted, getEntryFileIdHint } },
    }) as any)
    expect(delRes.status).toBe(204)
    expect(markEntryDeleted).toHaveBeenCalledWith(expect.objectContaining({ date: '2026-05-01' }))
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
  it('returns 410 Gone for server-side revision requests without touching Drive', async () => {
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/revisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: 'validFileId1234567890' }),
      }),
    })
    const res = await onRevisions(ctx as any)
    expect(res.status).toBe(410)
    expect(drive.getDiaryFileMeta).not.toHaveBeenCalled()
    expect(drive.listRevisions).not.toHaveBeenCalled()
  })
})

describe('changes handler', () => {
  it('returns 410 Gone for server-side changes sync without touching Drive or session storage', async () => {
    const put = vi.fn()
    const ctx = makeContext({
      request: new Request('http://localhost/api/drive/changes?pageToken=tok-tab'),
      env: { SESSIONS: { get: vi.fn().mockResolvedValue(null), put } },
    })

    const res = await onChanges(ctx as any)

    expect(res.status).toBe(410)
    expect(drive.getStartPageToken).not.toHaveBeenCalled()
    expect(drive.getChanges).not.toHaveBeenCalled()
    expect(sessionStore.saveSession).not.toHaveBeenCalled()
  })
})

describe('get revision content handler', () => {
  it('returns 410 Gone for both legacy and metadata revision requests without touching Drive', async () => {
    for (const payload of [
      { fileId: 'validFileId1234567890', revisionId: 'rev-1' },
      { fileId: 'validFileId1234567890', revisionId: 'rev-1', metadata: true },
    ]) {
      const ctx = makeContext({
        request: new Request('http://localhost/api/drive/revisions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      })
      const res = await onRevisions(ctx as any)
      expect(res.status).toBe(410)
    }
    expect(drive.getDiaryFileMeta).not.toHaveBeenCalled()
  })
})
