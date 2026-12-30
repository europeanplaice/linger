import * as fc from 'fast-check'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { S3Error } from '../../functions/_shared/s3'
import { pbtParams, validYmdArb } from './_helpers/pbt'

const mockState = vi.hoisted(() => ({
  account: {},
  settings: null as Record<string, unknown> | null,
  driveMeta: null as { id: string; name: string; version?: string } | null,
  driveError: null as unknown,
  headResult: null as { etag: string; version: string | null; fileId: string | null } | null,
  headError: null as unknown,
  stsError: null as unknown,
}))

vi.mock('../../src/lib/accountSession', () => ({
  accountRequest: () => ({ assertCurrent: () => {} }),
  getAccountSnapshot: () => mockState.account,
}))

vi.mock('../../src/lib/oauthCredentials', () => ({
  getIdToken: () => 'mock-id-token',
}))

vi.mock('../../src/api/driveEntries', () => {
  class DriveHttpError extends Error {
    constructor(readonly status: number, message = `Drive HTTP ${status}`, readonly busy = false) {
      super(message)
      this.name = 'DriveHttpError'
    }
  }
  class SaveConflictError extends Error {}
  class TokenExpiredError extends Error {}
  return {
    DriveHttpError,
    SaveConflictError,
    TokenExpiredError,
    apiFetch: vi.fn(async () => ({ status: 200, data: mockState.settings })),
    checkEntryMetadata: vi.fn(async () => {
      if (mockState.driveError) throw mockState.driveError
      return mockState.driveMeta
    }),
    getEntryByDate: vi.fn(),
    listEntries: vi.fn(),
    resolveCurrentFolderId: vi.fn(),
    saveEntry: vi.fn(),
  }
})

vi.mock('../../src/api/s3Client', () => ({
  assumeRoleWithWebIdentity: vi.fn(async () => {
    if (mockState.stsError) throw mockState.stsError
    return { accessKeyId: 'ak', secretAccessKey: 'sk', sessionToken: 'st', expiresAt: Date.now() + 60_000 }
  }),
  deleteObject: vi.fn(),
  getObjectContent: vi.fn(),
  headObject: vi.fn(async () => {
    if (mockState.headError) throw mockState.headError
    return mockState.headResult
  }),
  isAtLeast: (existing: string, incoming: string) => {
    try {
      return BigInt(existing) >= BigInt(incoming)
    } catch {
      return false
    }
  },
  listObjectKeys: vi.fn(),
  listObjectVersions: vi.fn(),
  putObject: vi.fn(),
  putObjectIfNewer: vi.fn(),
}))

import { apiFetch, checkEntryMetadata, resolveCurrentFolderId, DriveHttpError } from '../../src/api/driveEntries'
import { assumeRoleWithWebIdentity, deleteObject, headObject, putObject, putObjectIfNewer } from '../../src/api/s3Client'
import { getS3EntryStatus, hasSyncedS3EntryStatus, prefetchS3EntryStatuses, retryS3EntrySync, saveS3Settings } from '../../src/api/s3Settings'

const fileIdArb = fc.stringMatching(/^[a-zA-Z0-9_-]{10,20}$/)
const versionArb = fc.integer({ min: 1, max: 500 }).map(String)

const transientS3ErrorArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constant(new TypeError('Failed to fetch')),
  fc.constant(new DOMException('The operation timed out', 'TimeoutError')),
  fc.constant(new S3Error(503, 'SlowDown')),
  fc.constant(new S3Error(429, 'Throttling')),
  fc.constant(new S3Error(500, 'InternalError')),
  fc.constant(new S3Error(502, 'Bad Gateway')),
)

const definitiveS3ErrorArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constant(new S3Error(403, 'AccessDenied')),
  fc.constant(new S3Error(404, 'NoSuchBucket')),
  fc.constant(new S3Error(400, 'InvalidIdentityToken')),
)

const transientDriveErrorArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constant(new DriveHttpError(500, 'Drive 500')),
  fc.constant(new DriveHttpError(503, 'Drive 503')),
  fc.constant(new DriveHttpError(429, 'Drive 429')),
  fc.constant(new TypeError('NetworkError')),
  fc.constant(new DOMException('Timeout', 'TimeoutError')),
)

const recordedFailureArb = fc.constantFrom('none', 'backfillFailed', 'lastSyncError', 'backfilling')

function buildSettings(date: string, recorded: string): Record<string, unknown> {
  return {
    enabled: true,
    roleArn: 'arn:aws:iam::123456789012:role/linger',
    bucket: 'linger-test-bucket',
    region: 'us-east-1',
    ...(recorded === 'backfillFailed' ? { backfillProgress: { total: 1, done: 1, failed: [date], reasons: { [date]: 'network' } } } : {}),
    ...(recorded === 'backfilling' ? { backfillProgress: { total: 2, done: 1, failed: [], remaining: [date] } } : {}),
    ...(recorded === 'lastSyncError' ? { lastSyncError: 'network', lastSyncErrorDate: date, lastSyncErrorAt: '2026-01-01T00:00:00.000Z' } : {}),
  }
}

beforeEach(() => {
  mockState.settings = null
  mockState.driveMeta = null
  mockState.driveError = null
  mockState.headResult = null
  mockState.headError = null
  mockState.stsError = null
})

describe('S3 entry status lookup formal model invariants (Lean 4 + Z3)', () => {
  it('never returns failed on transient STS or S3 lookup errors (throws so polling retries / becomes unverified)', async () => {
    await fc.assert(
      fc.asyncProperty(
        validYmdArb,
        fileIdArb,
        versionArb,
        fc.boolean(),
        transientS3ErrorArb,
        recordedFailureArb,
        async (date, fileId, version, failAtSts, err, recorded) => {
          mockState.settings = buildSettings(date, recorded)
          mockState.driveMeta = { id: fileId, name: `diary-${date}.txt`, version }
          mockState.driveError = null
          mockState.headResult = { etag: '"e1"', version, fileId }
          mockState.stsError = failAtSts ? err : null
          mockState.headError = failAtSts ? null : err

          await expect(getS3EntryStatus(date, version, '', fileId)).rejects.toBe(err)
        },
      ),
      pbtParams(100),
    )
  })

  it('protects foreign, newer and malformed objects during resync', async () => {
    const date = '2026-05-01'
    mockState.driveMeta = { id: 'B', version: '2', name: 'diary-' + date + '.txt' }
    vi.mocked(resolveCurrentFolderId).mockResolvedValue('folder')
    for (const [fileId, version] of [['A', '1'], ['B', '3'], ['B', '?']]) {
      mockState.headResult = { fileId, version, etag: 'tag' }
      vi.mocked(apiFetch).mockResolvedValueOnce({ accessToken: null, status: 200, data: {
        id: 'job', config: buildSettings(date, 'none'), folderId: 'folder', dates: [date],
      } }).mockResolvedValueOnce({ accessToken: null, status: 200, data: { ok: true } })
      await expect(retryS3EntrySync(date)).rejects.toThrow('conflict')
    }
    expect(putObjectIfNewer).not.toHaveBeenCalled()
  })

  it('joins simultaneous checks and stops polling stale backfills', async () => {
    const date = '2026-05-01'
    mockState.driveMeta = { id: 'B', version: '2', name: 'entry' }
    mockState.settings = buildSettings(date, 'backfilling')
    vi.mocked(headObject).mockClear()
    const check = () => getS3EntryStatus(date, '2', '', 'B')
    expect(await Promise.all([check(), check()])).toEqual([{ status: 'unverified' }, { status: 'unverified' }])
    expect(headObject).toHaveBeenCalledTimes(1)
    const progress = { remaining: [date], failed: [], updatedAt: new Date(Date.now() - 600000).toISOString() }
    mockState.settings.backfillProgress = progress
    expect(await check()).toEqual({ status: 'unverified' })
    progress.updatedAt = new Date().toISOString()
    expect(await check()).toEqual({ status: 'backfilling' })
    mockState.headResult = { fileId: 'B', version: '2', etag: 'tag' }
    expect(await getS3EntryStatus(date, '2', '', 'A')).toEqual({ status: 'unverified' })
    expect(await getS3EntryStatus(date, '1', '', 'B')).toEqual({ status: 'unverified', staleVersion: true })
    expect(await check()).toEqual({ status: 'synced' })
  })

  it('starts a fresh check instead of reusing an aborted activeChecks entry on fast A->B->A', async () => {
    const date = '2026-05-03'
    mockState.account = {}
    mockState.settings = buildSettings(date, 'none')
    mockState.stsError = null
    mockState.headError = null
    mockState.driveError = null
    mockState.driveMeta = { id: 'file-aba', version: '4', name: `diary-${date}.txt` }
    mockState.headResult = { fileId: 'file-aba', version: '4', etag: '"e4"' }
    vi.mocked(headObject).mockClear()

    const defaultHeadImpl = vi.mocked(headObject).getMockImplementation()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    let calls = 0
    vi.mocked(headObject).mockImplementation(async (_creds, _bucket, _region, _key, signal) => {
      calls++
      if (calls === 1) {
        await firstGate
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      }
      return { fileId: 'file-aba', version: '4', etag: '"e4"' }
    })

    try {
      const c1 = new AbortController()
      const p1 = getS3EntryStatus(date, '4', '', 'file-aba', { signal: c1.signal })
      await Promise.resolve()
      // Leave A (aborts c1 synchronously before p1's finally runs) and re-enter A immediately.
      c1.abort()
      const c2 = new AbortController()
      const p2 = getS3EntryStatus(date, '4', '', 'file-aba', { signal: c2.signal })
      releaseFirst()

      await expect(p1).rejects.toThrow()
      await expect(p2).resolves.toEqual({ status: 'synced' })
    } finally {
      releaseFirst()
      if (defaultHeadImpl) vi.mocked(headObject).mockImplementation(defaultHeadImpl)
    }
  })

  it('requires matching Drive and S3 versions even with recorded errors', async () => {
    await fc.assert(
      fc.asyncProperty(
        validYmdArb,
        fileIdArb,
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 0, max: 50 }),
        fc.oneof(
          fc.constant('ok' as const),
          fc.constant('null' as const),
          transientDriveErrorArb.map(err => ({ err })),
        ),
        recordedFailureArb,
        async (date, fileId, loadedVerNum, extraVer, driveOutcome, recorded) => {
          const loadedVersion = String(loadedVerNum)
          const s3Version = String(loadedVerNum + extraVer)
          mockState.settings = buildSettings(date, recorded)
          mockState.stsError = null
          mockState.headError = null
          mockState.headResult = { etag: '"e1"', version: s3Version, fileId }
          if (driveOutcome === 'ok') {
            mockState.driveError = null
            mockState.driveMeta = { id: fileId, name: `diary-${date}.txt`, version: loadedVersion }
          } else if (driveOutcome === 'null') {
            mockState.driveError = null
            mockState.driveMeta = null
          } else {
            mockState.driveError = driveOutcome.err
            mockState.driveMeta = null
          }

          const result = getS3EntryStatus(date, loadedVersion, '', fileId)
          if (typeof driveOutcome === 'object') await expect(result).rejects.toBe(driveOutcome.err)
          else await expect(result).resolves.toMatchObject({ status: driveOutcome === 'ok' && !extraVer ? 'synced' : 'unverified' })
        },
      ),
      pbtParams(100),
    )
  })

  it('never returns failed when Drive metadata lookup fails transiently and S3 is absent or stale', async () => {
    await fc.assert(
      fc.asyncProperty(
        validYmdArb,
        fileIdArb,
        versionArb,
        transientDriveErrorArb,
        recordedFailureArb,
        async (date, fileId, version, driveErr, recorded) => {
          mockState.settings = buildSettings(date, recorded)
          mockState.stsError = null
          mockState.headError = null
          mockState.headResult = null
          mockState.driveError = driveErr
          mockState.driveMeta = null

          await expect(getS3EntryStatus(date, version, '', fileId)).rejects.toBe(driveErr)
        },
      ),
      pbtParams(80),
    )
  })

  it('still reports failed on definitive S3 permission, bucket, or identity errors', async () => {
    await fc.assert(
      fc.asyncProperty(
        validYmdArb,
        fileIdArb,
        versionArb,
        definitiveS3ErrorArb,
        async (date, fileId, version, err) => {
          mockState.settings = buildSettings(date, 'none')
          mockState.driveMeta = { id: fileId, name: `diary-${date}.txt`, version }
          mockState.driveError = null
          mockState.stsError = null
          mockState.headError = err

          const res = await getS3EntryStatus(date, version, '', fileId)
          expect(res.status).toBe('failed')
        },
      ),
      pbtParams(60),
    )
  })
})

describe('prefetchS3EntryStatuses invariants (Lean S3Prefetch / Z3 s3_prefetch_z3)', () => {
  it('only caches synced on exact fileId+version HEAD match, never writes to S3, and shares one STS exchange per batch', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(validYmdArb, { minLength: 1, maxLength: 3 }),
        fileIdArb,
        versionArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (dates, fileId, version, present, sameId, sameVer) => {
          mockState.account = {}
          mockState.settings = buildSettings(dates[0], 'none')
          mockState.stsError = null
          mockState.headError = null
          mockState.headResult = present
            ? {
                etag: '"e1"',
                fileId: sameId ? fileId : `${fileId}-other`,
                version: sameVer ? version : String(Number(version) + 1),
              }
            : null
          vi.mocked(assumeRoleWithWebIdentity).mockClear()
          vi.mocked(headObject).mockClear()
          vi.mocked(putObject).mockClear()
          vi.mocked(putObjectIfNewer).mockClear()
          vi.mocked(deleteObject).mockClear()

          const entries = dates.map(date => ({ date, fileId, version }))
          await prefetchS3EntryStatuses(entries)

          const shouldCache = present && sameId && sameVer
          expect(assumeRoleWithWebIdentity).toHaveBeenCalledTimes(1)
          expect(headObject).toHaveBeenCalledTimes(dates.length)
          expect(putObject).not.toHaveBeenCalled()
          expect(putObjectIfNewer).not.toHaveBeenCalled()
          expect(deleteObject).not.toHaveBeenCalled()

          for (const date of dates) {
            expect(hasSyncedS3EntryStatus(date, fileId, version)).toBe(shouldCache)
            // Recreated fileId or different version must never hit cache
            expect(hasSyncedS3EntryStatus(date, `${fileId}-new`, version)).toBe(false)
            expect(hasSyncedS3EntryStatus(date, fileId, String(Number(version) + 1))).toBe(false)
          }

          if (shouldCache) {
            vi.mocked(assumeRoleWithWebIdentity).mockClear()
            vi.mocked(headObject).mockClear()
            await prefetchS3EntryStatuses(entries)
            expect(assumeRoleWithWebIdentity).not.toHaveBeenCalled()
            expect(headObject).not.toHaveBeenCalled()
          }
        },
      ),
      pbtParams(60),
    )
  })

  it('rejects stale in-flight prefetch writes after date or full invalidation and isolates accounts', async () => {
    await fc.assert(
      fc.asyncProperty(
        validYmdArb,
        fileIdArb,
        versionArb,
        fc.constantFrom('date', 'all', 'account', 'abort') as fc.Arbitrary<'date' | 'all' | 'account' | 'abort'>,
        async (date, fileId, version, interruption) => {
          const initialAccount = {}
          mockState.account = initialAccount
          mockState.settings = buildSettings(date, 'none')
          mockState.stsError = null
          mockState.headError = null

          let resolveHead!: (value: { etag: string; fileId: string; version: string } | null) => void
          let markHeadStarted!: () => void
          const headStarted = new Promise<void>(resolve => { markHeadStarted = resolve })
          const pendingHead = new Promise<{ etag: string; fileId: string; version: string } | null>(resolve => {
            resolveHead = resolve
          })
          vi.mocked(headObject).mockImplementationOnce(() => {
            markHeadStarted()
            return pendingHead
          })

          const controller = new AbortController()
          const prefetch = prefetchS3EntryStatuses([{ date, fileId, version }], controller.signal)
          await headStarted

          if (interruption === 'all') {
            await saveS3Settings({
              enabled: true,
              roleArn: 'arn:aws:iam::123456789012:role/linger',
              bucket: 'linger-other-bucket',
              region: 'us-east-1',
            })
          } else if (interruption === 'date') {
            vi.mocked(apiFetch).mockResolvedValueOnce({ status: 409, data: { error: 'Backup destination changed' }, accessToken: null })
            await retryS3EntrySync(date).catch(() => {})
          } else if (interruption === 'account') {
            mockState.account = {}
          } else {
            controller.abort()
          }

          resolveHead({ etag: '"e1"', fileId, version })
          await prefetch

          expect(hasSyncedS3EntryStatus(date, fileId, version)).toBe(false)
          if (interruption === 'account') {
            mockState.account = initialAccount
            expect(hasSyncedS3EntryStatus(date, fileId, version)).toBe(false)
          }
          vi.mocked(headObject).mockClear()
        },
      ),
      pbtParams(40),
    )
  })

  it('retries stale or missing Drive metadata as pending during the post-save grace window', async () => {
    const date = '2026-05-01'
    const fileId = 'file-1234567890'
    const since = new Date().toISOString()
    mockState.settings = buildSettings(date, 'none')
    mockState.stsError = null
    mockState.headError = null
    mockState.headResult = { etag: '"e1"', version: '6', fileId }
    mockState.driveError = null
    mockState.driveMeta = { id: fileId, name: `diary-${date}.txt`, version: '5' }

    await expect(getS3EntryStatus(date, '6', since, fileId, { elapsedMs: 1_000 })).resolves.toEqual({ status: 'pending' })
    mockState.driveMeta = null
    await expect(getS3EntryStatus(date, '6', since, fileId, { elapsedMs: 1_000 })).resolves.toEqual({ status: 'pending' })

    // Once the grace window has elapsed, mismatch becomes unverified as before.
    await expect(getS3EntryStatus(date, '6', since, fileId, { elapsedMs: 20_000 })).resolves.toEqual({ status: 'unverified' })
  })

  it('uses monotonic elapsedMs instead of client-vs-server clock skew to expire the grace window', async () => {
    const date = '2026-05-01'
    const fileId = 'file-1234567890'
    // Simulate a browser clock 10 seconds behind Drive's modifiedTime.
    const futureSince = new Date(Date.now() + 10_000).toISOString()
    mockState.settings = buildSettings(date, 'none')
    mockState.stsError = null
    mockState.headError = null
    mockState.headResult = null
    mockState.driveError = null
    mockState.driveMeta = { id: fileId, name: `diary-${date}.txt`, version: '6' }

    await expect(getS3EntryStatus(date, '6', futureSince, fileId, { elapsedMs: 18_000 })).resolves.toEqual({ status: 'pending' })
    await expect(getS3EntryStatus(date, '6', futureSince, fileId, { elapsedMs: 27_000 })).resolves.toEqual({ status: 'unconfirmed' })
  })

  it('forwards caller fileId to checkEntryMetadata during current status lookup', async () => {
    const date = '2026-05-01'
    const fileId = 'created-file-123456'
    mockState.settings = buildSettings(date, 'none')
    mockState.driveMeta = { id: fileId, name: `diary-${date}.txt`, version: '1' }
    mockState.headResult = { etag: '"e1"', version: '1', fileId }
    vi.mocked(checkEntryMetadata).mockClear()

    await expect(getS3EntryStatus(date, '1', '', fileId, { bypassCache: true })).resolves.toEqual({ status: 'synced' })
    expect(checkEntryMetadata).toHaveBeenCalledWith(date, undefined, fileId, expect.any(AbortSignal), true)
  })

  it('marks same-file Drive version drift as staleVersion after the grace window', async () => {
    const date = '2026-05-01'
    const fileId = 'created-file-123456'
    mockState.settings = buildSettings(date, 'none')
    mockState.driveMeta = { id: fileId, name: `diary-${date}.txt`, version: '2' }
    mockState.headResult = { etag: '"e2"', version: '2', fileId }

    await expect(getS3EntryStatus(date, '1', new Date().toISOString(), fileId, { elapsedMs: 1_000, bypassCache: true }))
      .resolves.toEqual({ status: 'pending' })
    await expect(getS3EntryStatus(date, '1', new Date().toISOString(), fileId, { elapsedMs: 25_000, bypassCache: true }))
      .resolves.toEqual({ status: 'unverified', staleVersion: true })
    await expect(getS3EntryStatus(date, '1', '', fileId, { bypassCache: true }))
      .resolves.toEqual({ status: 'unverified', staleVersion: true })

    // A different fileId must not be flagged as staleVersion.
    mockState.driveMeta = { id: 'other-file-123456', name: `diary-${date}.txt`, version: '2' }
    await expect(getS3EntryStatus(date, '1', '', fileId, { bypassCache: true }))
      .resolves.toEqual({ status: 'unverified' })
  })
})
