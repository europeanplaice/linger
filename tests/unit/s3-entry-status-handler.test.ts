import { beforeEach, describe, expect, it, vi } from 'vitest'
import { onRequestPost, __clearEntryStatusSettingsCacheForTests, __getEntryStatusSettingsCacheKeysForTests } from '../../functions/api/s3/entry-status'
import * as s3Settings from '../../functions/_shared/s3Settings'
import * as session from '../../functions/_shared/session'
import * as s3 from '../../functions/_shared/s3'
import * as drive from '../../functions/_shared/drive'

vi.mock('../../functions/_shared/drive', async original => ({
  ...await original<typeof import('../../functions/_shared/drive')>(),
  findCurrentEntryMeta: vi.fn(async () => ({ id: 'file-1', name: 'diary-2026-05-01.txt', version: '5' })),
}))

vi.mock('../../functions/_shared/s3Settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../functions/_shared/s3Settings')>()),
  getS3Settings: vi.fn(),
}))

vi.mock('../../functions/_shared/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../functions/_shared/session')>()),
  getValidIdToken: vi.fn().mockResolvedValue('id-token'),
}))

vi.mock('../../functions/_shared/s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../functions/_shared/s3')>()),
  assumeRoleWithWebIdentity: vi.fn().mockResolvedValue({ accessKeyId: 'ak', secretAccessKey: 'sk', sessionToken: 'st', expiresAt: Date.now() + 3600 * 1000 }),
  headObject: vi.fn().mockResolvedValue(null),
}))

const enabledSettings = { enabled: true, roleArn: 'arn:aws:iam::123456789012:role/linger-s3', bucket: 'my-bucket', region: 'us-east-1' }

const SINCE = '2026-05-01T00:00:00.000Z'

function makeContext(overrides: Record<string, unknown> & { body?: Record<string, unknown> } = {}) {
  const { body, ...rest } = overrides
  return {
    request: new Request('http://localhost/api/s3/entry-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? { date: '2026-05-01', version: '5', since: SINCE }),
    }),
    params: {},
    data: { accessToken: 'tok', sessionId: 'sid', session: {} },
    env: {},
    ...rest,
  }
}

// Within the endpoint's PENDING_GRACE_MS window after `since` — a fresh save's
// mirror is still plausibly in flight.
function withinGraceWindow() {
  return vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-05-01T00:00:05.000Z').getTime())
}

// Past the grace window — nothing found an object, an error, or an active
// backfill, so nothing is actually working toward this date any more.
function pastGraceWindow() {
  return vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-05-01T00:00:25.000Z').getTime())
}

beforeEach(() => {
  vi.clearAllMocks()
  __clearEntryStatusSettingsCacheForTests()
  vi.mocked(s3Settings.getS3Settings).mockResolvedValue(enabledSettings)
  vi.mocked(session.getValidIdToken).mockResolvedValue('id-token')
  vi.mocked(s3.assumeRoleWithWebIdentity).mockResolvedValue({ accessKeyId: 'ak', secretAccessKey: 'sk', sessionToken: 'st', expiresAt: Date.now() + 3600 * 1000 })
  vi.mocked(s3.headObject).mockResolvedValue(null)
  vi.mocked(drive.findCurrentEntryMeta).mockResolvedValue({ id: 'file-1', name: 'diary-2026-05-01.txt', version: '5' })
})

describe('POST /api/s3/entry-status', () => {
  it('rejects an invalid date', async () => {
    const res = await onRequestPost(makeContext({ body: { date: 'not-a-date', version: '5' } }) as any)
    expect(res.status).toBe(400)
  })

  it('requires a version field', async () => {
    const res = await onRequestPost(makeContext({
      body: { date: '2026-05-01' },
    }) as any)
    expect(res.status).toBe(400)
  })

  it('reports disabled when no settings are configured', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue(null)

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'disabled' })
    expect(s3.assumeRoleWithWebIdentity).not.toHaveBeenCalled()
  })

  it('reports disabled when backup is configured but turned off', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({ ...enabledSettings, enabled: false })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'disabled' })
  })

  it('reports synced when the bucket object version is at least the requested one', async () => {
    vi.mocked(s3.headObject).mockResolvedValue({ fileId: 'file-1', version: '5', etag: '"etag"' })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'synced' })
  })

  it('obtains request-scoped AWS credentials without a cache key', async () => {
    const res = await onRequestPost(makeContext({ data: { accessToken: 'tok', sessionId: 'sid', session: { google_sub: '112233' } } }) as any)
    await res.json()

    expect(s3.assumeRoleWithWebIdentity).toHaveBeenCalledWith('id-token', enabledSettings.roleArn, enabledSettings.region)
  })

  it('reports pending when the object is behind and the save is still within the grace window', async () => {
    vi.mocked(s3.headObject).mockResolvedValue({ fileId: 'file-1', version: '3', etag: '"etag"' })
    const dateSpy = withinGraceWindow()

    try {
      const res = await onRequestPost(makeContext() as any)
      expect(await res.json()).toEqual({ status: 'pending' })
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('reports unconfirmed once the grace window elapses with the object still missing and nothing else working on it', async () => {
    vi.mocked(s3.headObject).mockResolvedValue(null)
  vi.mocked(drive.findCurrentEntryMeta).mockResolvedValue({ id: 'file-1', name: 'diary-2026-05-01.txt', version: '5' })
    const dateSpy = pastGraceWindow()

    try {
      const res = await onRequestPost(makeContext() as any)
      expect(await res.json()).toEqual({ status: 'unconfirmed' })
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('reports unconfirmed immediately (no grace window) when the entry is simply opened with no `since`', async () => {
    const res = await onRequestPost(makeContext({
      body: { date: '2026-05-01', version: '5' },
    }) as any)

    expect(await res.json()).toEqual({ status: 'unconfirmed' })
  })

  it('reports failed when a finished backfill explicitly failed on this date, even with no lastSyncErrorAt', async () => {
    // No lastSyncError/lastSyncErrorAt here mirrors recordMirrorSuccess clearing them
    // after some unrelated later save succeeded, without touching backfillProgress —
    // the exact gap this check exists to cover.
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      backfillProgress: { total: 10, done: 10, failed: ['2026-05-01'], finishedAt: '2026-05-01T00:00:05.000Z' },
    })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'failed', error: 'Backfill failed for this entry — retry from Settings.' })
  })

  it('reports pending (within grace window) when a finished backfillProgress lists a different date as failed', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      backfillProgress: { total: 10, done: 10, failed: ['2026-05-02'], finishedAt: '2026-05-01T00:00:05.000Z' },
    })
    const dateSpy = withinGraceWindow()

    try {
      const res = await onRequestPost(makeContext() as any)
      expect(await res.json()).toEqual({ status: 'pending' })
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('reports backfilling when backfill is still running (not finished), even if this date is currently in the failed list', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      backfillProgress: { total: 10, done: 4, failed: ['2026-05-01'] },
    })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'backfilling' })
  })

  it('keeps reporting backfilling regardless of elapsed time since the save, so the client keeps polling', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      backfillProgress: { total: 10, done: 4, failed: [] },
    })
    const dateSpy = pastGraceWindow()

    try {
      const res = await onRequestPost(makeContext() as any)
      expect(await res.json()).toEqual({ status: 'backfilling' })
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('reports backfilling — not a stale failed error — for an untouched date opened mid-backfill', async () => {
    // Regression test: a stale lastSyncError/lastSyncErrorAt from a previous run used
    // to outrank an actively-running backfill whenever the poll had no `since` (e.g.
    // simply opening an untouched entry mid-run), wrongly surfacing 'failed' with a
    // tap-to-retry affordance that — before resyncSingleEntry existed — could even
    // clobber the running backfill if tapped. The active run is a stronger, more
    // specific "still working on it" signal and must win.
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      backfillProgress: { total: 10, done: 4, failed: [] },
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-04-30T00:00:00.000Z',
    })

    const res = await onRequestPost(makeContext({
      body: { date: '2026-05-01', version: '5' },
    }) as any)

    expect(await res.json()).toEqual({ status: 'backfilling' })
  })

  it('still reports failed (not backfilling) when the STS/S3 check itself fails, even during an active backfill', async () => {
    vi.mocked(s3.assumeRoleWithWebIdentity).mockRejectedValue(new Error('network blip'))
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      backfillProgress: { total: 10, done: 4, failed: [] },
    })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'failed', error: 'Error occurred' })
  })

  it('still reports failed when this exact save is scoped after a fresh error recorded during an active backfill', async () => {
    // A save's own since-scoped check must still see its own fresh failure even if an
    // unrelated backfill happens to be running at the same time.
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      backfillProgress: { total: 10, done: 4, failed: [] },
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-05-01T00:00:05.000Z', // after SINCE
    })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'failed', error: 'AccessDenied' })
  })

  it('reports failed when a sync error was recorded after the save attempt started', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-05-01T00:00:05.000Z',
    })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'failed', error: 'AccessDenied' })
  })

  it('does not misattribute a stale sync error recorded before the save attempt started (falls through to pending within the grace window)', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-04-30T00:00:00.000Z',
    })
    const dateSpy = withinGraceWindow()

    try {
      const res = await onRequestPost(makeContext() as any)
      expect(await res.json()).toEqual({ status: 'pending' })
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('attributes a date-scoped sync error to this date unconditionally, even though it is stale and within the grace window', async () => {
    // A dated error (see recordMirrorFailure's `date` param) is the outcome of the
    // most recent mirror attempt for exactly this date — real evidence, not a
    // timing guess — so none of the since/elapsed heuristics apply to it.
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-04-30T00:00:00.000Z',
      lastSyncErrorDate: '2026-05-01', // matches makeContext's date
    })
    const dateSpy = withinGraceWindow()

    try {
      const res = await onRequestPost(makeContext() as any)
      expect(await res.json()).toEqual({ status: 'failed', error: 'AccessDenied' })
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('does not attribute a sync error recorded for a different date, even if it is fresh', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-05-01T00:00:05.000Z', // after SINCE — would otherwise qualify as "fresh"
      lastSyncErrorDate: '2026-05-02', // a different date than makeContext's
    })
    const dateSpy = pastGraceWindow()

    try {
      const res = await onRequestPost(makeContext() as any)
      expect(await res.json()).toEqual({ status: 'unconfirmed' })
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('still reports backfilling (not a different date\'s failure) when a running backfill has a fresh error recorded for another date', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      backfillProgress: { total: 10, done: 4, failed: [] },
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-05-01T00:00:05.000Z', // after SINCE
      lastSyncErrorDate: '2026-05-02', // a different date than makeContext's
    })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'backfilling' })
  })

  it('treats a dateless sync error (predating lastSyncErrorDate, or a run-level failure) the same as before', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-05-01T00:00:05.000Z', // after SINCE
    })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'failed', error: 'AccessDenied' })
  })

  it('reports failed (re-auth needed) without calling AWS when there is no valid Google ID token and no error is already recorded', async () => {
    vi.mocked(session.getValidIdToken).mockResolvedValue(null)

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({
      status: 'failed',
      error: 'No Google ID token in this session — sign out and sign in again',
    })
    expect(s3.assumeRoleWithWebIdentity).not.toHaveBeenCalled()
  })

  it('surfaces an already-recorded sync error instead of the generic no-token message when there is no valid Google ID token', async () => {
    // Regression guard: the no-ID-token case used to short-circuit to 'pending'
    // before the backfillProgress.failed / lastSyncErrorAt checks ever ran,
    // silently swallowing an already-recorded failure.
    vi.mocked(session.getValidIdToken).mockResolvedValue(null)
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-05-01T00:00:05.000Z',
    })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'failed', error: 'AccessDenied' })
    expect(s3.assumeRoleWithWebIdentity).not.toHaveBeenCalled()
  })

  it('reports failed when the STS/S3 call fails and no sync error was recorded', async () => {
    vi.mocked(s3.assumeRoleWithWebIdentity).mockRejectedValue(new Error('network blip'))

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'failed', error: 'Error occurred' })
  })

  it('reports failed when STS fails with InvalidIdentityToken and no other error is recorded', async () => {
    vi.mocked(s3.assumeRoleWithWebIdentity).mockRejectedValue(
      new Error('STS AssumeRoleWithWebIdentity failed: {"Error":{"Code":"InvalidIdentityToken","Message":"The web identity token provided could not be validated."}}')
    )

    const res = await onRequestPost(makeContext() as any)

    const body = await res.json() as { status: string; error: string }
    expect(body.status).toBe('failed')
    expect(body.error).toContain('InvalidIdentityToken')
  })

  it('reports failed when the AWS call fails unexpectedly but a sync error was recorded after the save attempt started', async () => {
    vi.mocked(s3.assumeRoleWithWebIdentity).mockRejectedValue(new Error('STS failed'))
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-05-01T00:00:05.000Z',
    })

    const res = await onRequestPost(makeContext() as any)

    expect(await res.json()).toEqual({ status: 'failed', error: 'AccessDenied' })
  })

  it('reports failed for persistent errors after the elapsed threshold even if the error timestamp is before the save started', async () => {
    // Save started at 2026-05-01T00:00:00.000Z (SINCE)
    // Error was recorded before that, at 2026-04-30T00:00:00.000Z
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue({
      ...enabledSettings,
      lastSyncError: 'AccessDenied',
      lastSyncErrorAt: '2026-04-30T00:00:00.000Z',
    })

    // Current time is 10 seconds after the save started (2026-05-01T00:00:10.000Z)
    const mockNow = new Date('2026-05-01T00:00:10.000Z').getTime()
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(mockNow)

    try {
      const res = await onRequestPost(makeContext() as any)
      expect(await res.json()).toEqual({ status: 'failed', error: 'AccessDenied' })
    } finally {
      dateSpy.mockRestore()
    }
  })
})

describe('POST /api/s3/entry-status — settings lookup caching', () => {
  // A save schedules up to 7 poll attempts (S3_POLL_DELAYS_MS in EntryEditor.tsx),
  // each of which used to call getS3Settings — and thus loadS3SettingsRecord's Drive
  // reads — independently. Caching the settings lookup briefly (module-scope, keyed
  // by session, read-only-path-only) cuts that down without affecting the actual
  // "has it landed" signal, which is always the live headObject check below.
  it('reuses a cached settings lookup across polls for the same session within the TTL', async () => {
    await (await onRequestPost(makeContext() as any)).json()
    await (await onRequestPost(makeContext() as any)).json()

    expect(s3Settings.getS3Settings).toHaveBeenCalledTimes(1)
    // The live "has it landed" check is never cached — every poll still checks S3 directly.
    expect(s3.headObject).toHaveBeenCalledTimes(2)
  })

  it('re-fetches settings once the cache entry has expired', async () => {
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-05-01T00:00:00.000Z').getTime())
    try {
      await (await onRequestPost(makeContext() as any)).json()
      dateSpy.mockReturnValue(new Date('2026-05-01T00:00:06.000Z').getTime()) // past a short TTL
      await (await onRequestPost(makeContext() as any)).json()

      expect(s3Settings.getS3Settings).toHaveBeenCalledTimes(2)
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('keys the cache per session, so one account never sees another account\'s cached settings', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValueOnce(enabledSettings)
    vi.mocked(s3Settings.getS3Settings).mockResolvedValueOnce({ ...enabledSettings, enabled: false })

    await (await onRequestPost(makeContext() as any)).json()
    const res2 = await onRequestPost(makeContext({ data: { accessToken: 'tok2', sessionId: 'sid-2', session: {} } }) as any)

    expect(await res2.json()).toEqual({ status: 'disabled' })
    expect(s3Settings.getS3Settings).toHaveBeenCalledTimes(2)
  })

  it('keys the cache by hashed session ID, evicts expired entries, and caps total cache size', async () => {
    vi.mocked(s3Settings.getS3Settings).mockResolvedValue(enabledSettings)
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-05-01T00:00:00.000Z').getTime())
    try {
      await (await onRequestPost(makeContext({ data: { accessToken: 'tok', sessionId: 'raw-secret-sid', session: {} } }) as any)).json()
      const keys = __getEntryStatusSettingsCacheKeysForTests()
      expect(keys).toHaveLength(1)
      expect(keys[0]).not.toContain('raw-secret-sid')
      expect(keys[0]).toMatch(/^sha256:/)

      dateSpy.mockReturnValue(new Date('2026-05-01T00:00:06.000Z').getTime())
      for (let i = 0; i < 105; i++) {
        await (await onRequestPost(makeContext({ data: { accessToken: 'tok', sessionId: `sid-${i}`, session: {} } }) as any)).json()
      }
      const boundedKeys = __getEntryStatusSettingsCacheKeysForTests()
      expect(boundedKeys.length).toBeLessThanOrEqual(100)
      expect(boundedKeys).not.toContain(keys[0])
    } finally {
      dateSpy.mockRestore()
    }
  })
})


describe('entry status file identity', () => {
  it('does not trust an old file version after the date was recreated', async () => {
    vi.mocked(s3.headObject).mockResolvedValue({ fileId: 'old-file', version: '100', etag: 'etag' })
    const res = await onRequestPost(makeContext() as any)
    expect(await res.json()).toEqual({ status: 'unconfirmed' })
  })
  it('requires identity metadata before declaring legacy objects synced', async () => {
    vi.mocked(s3.headObject).mockResolvedValue({ fileId: null, version: '100', etag: 'etag' })
    const res = await onRequestPost(makeContext() as any)
    expect(await res.json()).toEqual({ status: 'unconfirmed' })
  })
})
