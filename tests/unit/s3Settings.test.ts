import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  S3_BUCKET_RE, S3_SETTINGS_NEGATIVE_CACHE_MS, S3_SETTINGS_FILE_NAME, S3_SYNC_STATUS_FILE_NAME,
  isValidS3Settings, getS3Settings, loadS3SettingsRecord, recordBrowserResult,
  writeBackfillProgress, finishBackfill, isBackfillRunActive,
} from '../../functions/_shared/s3Settings'
import type { S3SettingsRecord, S3Config, S3SyncStatus } from '../../functions/_shared/s3Settings'
import * as drive from '../../functions/_shared/drive'
import { DriveError } from '../../functions/_shared/drive'
import * as session from '../../functions/_shared/session'
import type { SessionData } from '../../functions/_shared/session'

vi.mock('../../functions/_shared/drive', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../functions/_shared/drive')>()),
  ensureFolder: vi.fn().mockResolvedValue('folder-1'),
  findJsonFile: vi.fn().mockResolvedValue(null),
  readJsonFile: vi.fn(),
  writeJsonFile: vi.fn(),
  listEntries: vi.fn().mockResolvedValue([]),
  getEntryContent: vi.fn(),
  getDiaryFileMeta: vi.fn(),
  getEntryMeta: vi.fn(),
  findCurrentEntryMeta: vi.fn(),
}))

vi.mock('../../functions/_shared/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../functions/_shared/session')>()),
  getValidIdToken: vi.fn().mockResolvedValue('id-token'),
  saveSession: vi.fn().mockResolvedValue(undefined),
}))

const baseSettings = { enabled: true, roleArn: 'arn:aws:iam::123456789012:role/linger-s3', bucket: 'my-bucket', region: 'us-east-1' }

const CONFIG_FILE_ID = 'settings-file'
const STATUS_FILE_ID = 'status-file'
let persistedStatus: S3SyncStatus = {}

function makeSession(overrides: Partial<SessionData> = {}): SessionData {
  return { access_token: 'at', expires_at: Date.now() + 100_000, ...overrides }
}

// Config (s3_settings.json) and status (s3_sync_status.json) are two separate Drive
// files (see s3Settings.ts's S3SettingsRecord) — findJsonFile is keyed by filename and
// readJsonFile by fileId, same as the real Drive API, so resolving one can never bleed
// into the other the way a single blanket mock would. Pass `null` for either to
// simulate that file not existing yet.
function mockS3Files(config: unknown | null, status: unknown | null = null): void {
  vi.mocked(drive.findJsonFile).mockImplementation(async (_t, _f, fileName) => {
    if (fileName === S3_SETTINGS_FILE_NAME) return config === null ? null : CONFIG_FILE_ID
    if (fileName === S3_SYNC_STATUS_FILE_NAME) return status === null ? null : STATUS_FILE_ID
    return null
  })
  vi.mocked(drive.readJsonFile).mockImplementation(async (_t, fileId) => {
    if (fileId === CONFIG_FILE_ID && config !== null) return config
    if (fileId === STATUS_FILE_ID && status !== null) return status
    throw new DriveError(404, 'not_found')
  })
}

// Builds an S3SettingsRecord the way loadS3SettingsRecord would, for tests that call
// backfillAllEntries/resyncSingleEntry/writeBackfillProgress/finishBackfill directly
// rather than through a route handler.
function makeRecord(config: Partial<S3Config> = {}, status: S3SyncStatus = {}, opts: { statusFileId?: string | null } = {}): S3SettingsRecord {
  persistedStatus = status
  return {
    config: { ...baseSettings, ...config },
    status,
    folderId: 'folder-1',
    configFileId: CONFIG_FILE_ID,
    statusFileId: opts.statusFileId === undefined ? STATUS_FILE_ID : opts.statusFileId,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(drive.ensureFolder).mockResolvedValue('folder-1')
  vi.mocked(drive.findJsonFile).mockResolvedValue(null)
  persistedStatus = {}
  vi.mocked(drive.listEntries).mockResolvedValue([])
  vi.mocked(drive.readJsonFile).mockImplementation(async () => persistedStatus)
  // Echoes back a fresh id per file (create) or the existing one (update) — no
  // `version` field by default, which keeps withFreshS3Status's optimistic-concurrency
  // check out of the way for tests that aren't specifically exercising it (see the
  // dedicated 'withFreshS3Status concurrency' describe block below).
  vi.mocked(drive.writeJsonFile).mockImplementation(async (_t, _f, fileName, body, existingFileId) => {
    if (fileName === S3_SYNC_STATUS_FILE_NAME) persistedStatus = body as S3SyncStatus
    return { id: existingFileId ?? (fileName === S3_SETTINGS_FILE_NAME ? CONFIG_FILE_ID : STATUS_FILE_ID), name: fileName }
  })
  vi.mocked(session.getValidIdToken).mockResolvedValue('id-token')
  // Default: the entry still exists in Drive post-save (the common case) — no compensating delete.
  vi.mocked(drive.getDiaryFileMeta).mockResolvedValue({ id: 'file-1', name: 'diary-2026-01-01.txt' } as any)
  // Default: a cached fileId still points to a live (non-trashed) file, with no `version`
  // (see writeJsonFile's mock above for why).
  vi.mocked(drive.getEntryMeta).mockResolvedValue({ id: CONFIG_FILE_ID, name: S3_SETTINGS_FILE_NAME, trashed: false } as any)
  vi.mocked(drive.findCurrentEntryMeta).mockResolvedValue({ id: 'file-1', name: 'diary-2026-01-01.txt', version: '5' } as any)
  vi.mocked(drive.getEntryContent).mockResolvedValue({ date: '2026-01-01', content: 'hello' })
})

describe('S3_BUCKET_RE', () => {
  it('accepts a plain lowercase bucket name', () => {
    expect(S3_BUCKET_RE.test('my-linger-diary')).toBe(true)
  })

  it('rejects dotted bucket names', () => {
    expect(S3_BUCKET_RE.test('my.linger.diary')).toBe(false)
  })
})

describe('isValidS3Settings', () => {
  it('accepts a well-formed settings object', () => {
    expect(isValidS3Settings(baseSettings)).toBe(true)
  })

  it('accepts extra sync-status fields alongside the required ones', () => {
    expect(isValidS3Settings({ ...baseSettings, lastSyncError: 'boom', lastSyncErrorAt: '2026-01-01T00:00:00.000Z' })).toBe(true)
  })
})

describe('getS3Settings negative caching', () => {
  it('reconciles folder-scoped IDs and negative caches before loading settings', async () => {
    mockS3Files(baseSettings, null)
    const sess = makeSession({
      folder_id: 'old-folder',
      s3_settings_file_id: 'old-settings-file',
      s3_status_file_id: 'old-status-file',
      s3_settings_negative_cache_at: Date.now(),
      s3_status_negative_cache_at: Date.now(),
    })
    vi.mocked(drive.ensureFolder).mockImplementation(async (_token, _sessionId, current) => {
      session.invalidateFolderScopedS3Cache(current)
      current.folder_id = 'canonical-folder'
      return 'canonical-folder'
    })

    const result = await loadS3SettingsRecord('tok', 'sid', sess, {} as any)

    expect(result?.folderId).toBe('canonical-folder')
    expect(result?.configFileId).toBe(CONFIG_FILE_ID)
    expect(drive.findJsonFile).toHaveBeenCalledWith('tok', 'canonical-folder', S3_SETTINGS_FILE_NAME)
    expect(drive.readJsonFile).toHaveBeenCalledWith('tok', CONFIG_FILE_ID)
    expect(sess.s3_settings_file_id).toBe(CONFIG_FILE_ID)
    expect(sess.s3_settings_negative_cache_at).toBeUndefined()
  })

  it('caches the "no settings file" result on the session so the next call skips the Drive lookup', async () => {
    mockS3Files(null, null)
    const sess = makeSession()

    const first = await getS3Settings('tok', 'sid', sess, {} as any)
    expect(first).toBeNull()
    // Config and status are resolved concurrently (see loadS3SettingsRecord) rather
    // than status only being looked up once config is known to exist — so both
    // findJsonFile calls happen even though config turns out to be missing.
    expect(drive.findJsonFile).toHaveBeenCalledTimes(2)
    expect(sess).toHaveProperty('s3_settings_negative_cache_at')

    const second = await getS3Settings('tok', 'sid', sess, {} as any)
    expect(second).toBeNull()
    expect(drive.findJsonFile).toHaveBeenCalledTimes(2) // not called again — short-circuited by the negative cache
  })

  it('re-checks Drive once the negative cache has expired', async () => {
    mockS3Files(null, null)
    const sess = makeSession({ s3_settings_negative_cache_at: Date.now() - S3_SETTINGS_NEGATIVE_CACHE_MS - 1 })

    await getS3Settings('tok', 'sid', sess, {} as any)

    expect(drive.findJsonFile).toHaveBeenCalledTimes(2)
  })

  it('does not cache negatively when a settings file is found', async () => {
    mockS3Files(baseSettings, null)
    const sess = makeSession()

    const result = await getS3Settings('tok', 'sid', sess, {} as any)

    expect(result).toEqual(baseSettings) // status is {} (no status file yet), so the merge equals baseSettings exactly
    expect(sess).not.toHaveProperty('s3_settings_negative_cache_at')
  })

  it('negatively caches a missing status file separately, and does not re-check it once cached', async () => {
    mockS3Files(baseSettings, null)
    const sess = makeSession()

    await getS3Settings('tok', 'sid', sess, {} as any)
    expect(sess).toHaveProperty('s3_status_negative_cache_at')
    expect(drive.findJsonFile).toHaveBeenCalledTimes(2) // config + status, both looked up once

    await getS3Settings('tok', 'sid', sess, {} as any)
    // Config uses its cached fileId (still just a liveness check, no files.list); status
    // is negatively cached too, so neither lookup repeats.
    expect(drive.findJsonFile).toHaveBeenCalledTimes(2)
  })
})

describe('getS3Settings fileId caching', () => {
  it('caches the settings fileId on the session so a second call skips the files.list lookup', async () => {
    mockS3Files(baseSettings, { lastSyncError: 'boom' })
    const sess = makeSession()

    await getS3Settings('tok', 'sid', sess, {} as any)
    expect(drive.findJsonFile).toHaveBeenCalledTimes(2) // config + status, neither cached yet
    expect(sess).toHaveProperty('s3_settings_file_id', CONFIG_FILE_ID)
    expect(sess).toHaveProperty('s3_status_file_id', STATUS_FILE_ID)

    await getS3Settings('tok', 'sid', sess, {} as any)
    expect(drive.findJsonFile).toHaveBeenCalledTimes(2) // not called again — both fileIds now cached
    expect(drive.readJsonFile).toHaveBeenCalledTimes(4) // content itself is always re-read fresh, never cached: 2 files x 2 calls
  })

  it('re-looks-up the fileId once if the cached one 404s, instead of failing outright', async () => {
    // Simulates the user deleting s3_settings.json in Drive directly (or it
    // being recreated under a new id) — the cached fileId this session holds
    // is now stale.
    vi.mocked(drive.findJsonFile).mockImplementation(async (_t, _f, fileName) =>
      fileName === S3_SETTINGS_FILE_NAME ? 'fresh-file' : null)
    vi.mocked(drive.readJsonFile)
      .mockRejectedValueOnce(new DriveError(404, 'not_found'))
      .mockResolvedValueOnce(baseSettings)
    const sess = makeSession({ s3_settings_file_id: 'stale-file' })

    const result = await getS3Settings('tok', 'sid', sess, {} as any)

    expect(result).toEqual(baseSettings)
    expect(drive.findJsonFile).toHaveBeenCalledWith('tok', 'folder-1', S3_SETTINGS_FILE_NAME)
    expect(sess.s3_settings_file_id).toBe('fresh-file')
  })

  it('re-looks-up the fileId when the cached one now points to a trashed file, instead of trusting its content', async () => {
    // Trashing s3_settings.json via Drive's own UI (the ordinary way to delete a file
    // there) is a soft delete — unlike a hard delete, reading a trashed file's content
    // via alt=media still succeeds instead of 404ing, so a cached fileId must be
    // checked against `trashed` explicitly or it would keep resolving to the old,
    // supposedly-disabled config indefinitely.
    vi.mocked(drive.getEntryMeta).mockResolvedValue({ id: 'stale-file', name: S3_SETTINGS_FILE_NAME, trashed: true } as any)
    vi.mocked(drive.findJsonFile).mockResolvedValue(null) // no other (non-trashed) settings file exists
    const sess = makeSession({ s3_settings_file_id: 'stale-file' })

    const result = await getS3Settings('tok', 'sid', sess, {} as any)

    expect(result).toBeNull()
    expect(drive.readJsonFile).not.toHaveBeenCalled()
    expect(sess.s3_settings_file_id).toBeUndefined()
  })
})

describe('withFreshS3Status re-reads fresh before merging', () => {
  // writeBackfillProgress/finishBackfill/recordMirrorFailure/recordMirrorSuccess run
  // concurrently with other status writers (another device's mirror, a different
  // chunk of the same backfill), which can change the status file's content while a
  // caller is still holding an older in-memory snapshot. Blindly spreading that stale
  // snapshot as the write's base would silently lose the other writer's update. These
  // writers re-read the status file immediately before writing and merge only their
  // own field(s) onto that fresh read instead.
  it('writeBackfillProgress merges onto a freshly re-read file, not the stale in-memory snapshot', async () => {
    const staleRecord = makeRecord({}, { lastSyncError: 'stale in-memory error' })
    // Another writer already cleared the error while this chunk was in flight.
    vi.mocked(drive.readJsonFile).mockResolvedValue({})

    await writeBackfillProgress('tok', staleRecord, { total: 5, done: 3, failed: [], remaining: ['x'] })

    const [, , , written] = vi.mocked(drive.writeJsonFile).mock.calls.at(-1)!
    expect((written as any).lastSyncError).toBeUndefined()
    expect((written as any).backfillProgress).toEqual({ total: 5, done: 3, failed: [], remaining: ['x'], updatedAt: expect.any(String) })
  })

  it('finishBackfill merges onto a freshly re-read file, not the stale in-memory snapshot', async () => {
    const staleRecord = makeRecord({}, { lastSyncErrorDate: 'old-date-should-be-overwritten' })
    // Another writer recorded a different dated error while this chunk was in flight.
    vi.mocked(drive.readJsonFile).mockResolvedValue({ lastSyncErrorDate: '2026-03-03' })

    await finishBackfill('tok', staleRecord, 5, [], 'Resync')

    const [, , , written] = vi.mocked(drive.writeJsonFile).mock.calls.at(-1)!
    // finishBackfill always drops lastSyncErrorDate regardless of what it re-read
    // (a run-level summary error isn't scoped to any one date) — the fresh re-read is
    // what it's dropping it *from*.
    expect((written as any).lastSyncErrorDate).toBeUndefined()
  })

  it('does not overwrite progress with a stale snapshot when its fresh read fails', async () => {
    const record = makeRecord({}, { lastSyncError: 'old' })
    vi.mocked(drive.readJsonFile).mockRejectedValue(new Error('Drive is down'))
    await expect(writeBackfillProgress('tok', record, { total: 1, done: 1, failed: [], remaining: [] })).rejects.toThrow('Drive is down')
    expect(drive.writeJsonFile).not.toHaveBeenCalled()
  })
  it('browser transfer failure recording also merges onto a freshly re-read status file', async () => {
    // First status read (loadS3SettingsRecord, at the start of browser transfer) sees no
    // error; a second, later read (the fresh re-read inside recordMirrorFailure) sees
    // what another writer just recorded concurrently.
    vi.mocked(drive.findJsonFile).mockImplementation(async (_t, _f, fileName) =>
      fileName === S3_SETTINGS_FILE_NAME ? CONFIG_FILE_ID : STATUS_FILE_ID)
    vi.mocked(drive.readJsonFile).mockImplementation((() => {
      let statusReads = 0
      return async (_t: string, fileId: string) => {
        if (fileId === CONFIG_FILE_ID) return baseSettings
        statusReads += 1
        return statusReads === 1 ? {} : { lastSyncErrorDate: '2026-02-02', lastSyncError: 'other date failure' }
      }
    })())
      const sess = makeSession()

    await recordBrowserResult('tok', (await loadS3SettingsRecord('tok', 'sid', sess, {} as any))!, '2026-01-01', false)

    const [, , , written] = vi.mocked(drive.writeJsonFile).mock.calls.at(-1)!
    // This write's own date (2026-01-01) wins for lastSyncErrorDate/lastSyncError, but
    // it was merged onto the freshly re-read object, not the stale empty snapshot.
    expect((written as any).lastSyncErrorDate).toBe('2026-01-01')
    expect((written as any).lastSyncError).toEqual('S3 backup failed')
  })
})

describe('checkpoint durability', () => {
  it('keeps the last checkpoint if persisting a new one fails', async () => {
    const record = makeRecord({}, { backfillProgress: { total: 2, done: 0, failed: [], remaining: ['a', 'b'] } })
    vi.mocked(drive.writeJsonFile).mockRejectedValueOnce(new Error('write failed'))
    await expect(writeBackfillProgress('tok', record, { total: 2, done: 1, failed: [], remaining: ['b'] })).rejects.toThrow('write failed')
    expect(record.status.backfillProgress?.remaining).toEqual(['a', 'b'])
  })
  it('creates a missing progress file and remembers its id', async () => {
    const record = makeRecord({}, {}, { statusFileId: null })
    await writeBackfillProgress('tok', record, { total: 1, done: 0, failed: [], remaining: ['a'] })
    expect(record.statusFileId).toBe(STATUS_FILE_ID)
    expect(drive.readJsonFile).not.toHaveBeenCalled()
  })
})

describe('isBackfillRunActive', () => {
  it('is false when there is no progress at all', () => {
    expect(isBackfillRunActive(undefined)).toBe(false)
  })

  it('is false once finishedAt is set, regardless of updatedAt', () => {
    expect(isBackfillRunActive({
      total: 5, done: 5, failed: [], finishedAt: '2026-01-01T00:00:00.000Z', updatedAt: new Date().toISOString(),
    })).toBe(false)
  })

  it('is false when updatedAt was never stamped (a record from before this field existed)', () => {
    expect(isBackfillRunActive({ total: 5, done: 2, failed: [], remaining: ['x'] })).toBe(false)
  })

  it('is true for a run with a recent update and no finishedAt', () => {
    expect(isBackfillRunActive({
      total: 5, done: 2, failed: [], remaining: ['x'], updatedAt: new Date().toISOString(),
    })).toBe(true)
  })

  it('is false for a run whose last update is older than the staleness window — an orphaned run', () => {
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60 * 1000).toISOString()
    expect(isBackfillRunActive({
      total: 5, done: 2, failed: [], remaining: ['x'], updatedAt: elevenMinutesAgo,
    })).toBe(false)
  })
})
