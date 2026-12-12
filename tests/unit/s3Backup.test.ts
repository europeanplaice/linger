import { beforeEach, describe, expect, it, vi } from 'vitest'
import { executeS3Backup, type BrowserTransfer } from '../../functions/_shared/s3Backup'
import type { S3BackupOperation } from '../../functions/_shared/s3Workflow'
import type { S3SyncStatus } from '../../functions/_shared/s3Settings'
import * as drive from '../../functions/_shared/drive'
let lease: BrowserTransfer | null
const store = {
  read: async () => lease,
  write: async (value: BrowserTransfer | null) => { lease = value },
}

vi.mock('../../functions/_shared/drive', async original => ({
  ...await original<typeof import('../../functions/_shared/drive')>(),
  ensureFolder: vi.fn(async () => 'folder'), findJsonFile: vi.fn(), readJsonFile: vi.fn(),
  writeJsonFile: vi.fn(), listEntries: vi.fn(), findCurrentEntryMeta: vi.fn(), getEntryContent: vi.fn(),
  getEntryMeta: vi.fn(async () => ({ id: 'settings', name: 'settings', trashed: false })),
}))
vi.mock('../../functions/_shared/session', async original => ({
  ...await original<typeof import('../../functions/_shared/session')>(),
  saveSession: vi.fn(), getValidIdToken: vi.fn(async () => 'id-token'),
}))
const config = { enabled: true, roleArn: 'arn:aws:iam::123456789012:role/linger', bucket: 'my-bucket', region: 'us-east-1' }
let files: Map<string, unknown>
const dates = ['2026-01-01', '2026-01-02', '2026-01-03']
beforeEach(() => {
  vi.clearAllMocks()
  files = new Map([['s3_settings.json', config]])
  vi.mocked(drive.findJsonFile).mockImplementation(async (_t, _f, name) => files.has(name) ? name : null)
  vi.mocked(drive.readJsonFile).mockImplementation(async (_t, id) => structuredClone(files.get(id)))
  vi.mocked(drive.writeJsonFile).mockImplementation(async (_t, _f, name, value) => {
    files.set(name, structuredClone(value))
    return { id: name, name }
  })
  vi.mocked(drive.listEntries).mockResolvedValue(dates.map(date => ({ id: date, name: `diary-${date}.txt`, version: '1' })))
  vi.mocked(drive.findCurrentEntryMeta).mockImplementation(async (_t, _sid, _s, _e, date) => ({ id: date, name: `diary-${date}.txt`, version: '1' }))
  vi.mocked(drive.getEntryContent).mockResolvedValue({ date: '', content: 'text' })
  lease = null
})
const run = (operation: S3BackupOperation) => executeS3Backup('token', 'session', { user_id: 'account' }, {} as never, operation, store)
const status = () => files.get('s3_sync_status.json') as S3SyncStatus

describe('coordinated backup operations', () => {
  it('checkpoints a new run before returning, leaving all entries for browser continuation', async () => {
    expect((await run({ kind: 'start' })).status).toBe(200)
    expect(status().backfillProgress).toMatchObject({ total: 3, done: 0, remaining: dates })
    expect(drive.getEntryContent).not.toHaveBeenCalled()
    expect((await run({ kind: 'start' })).status).toBe(409)
  })
  it('finishes a continued run and clears its progress', async () => {
    await run({ kind: 'start' })
    expect((await run({ kind: 'continue' })).status).toBe(200)
    expect(lease?.dates).toEqual(dates)
    expect(status().backfillProgress?.done).toBe(0)
    expect((await run({ kind: 'finish', id: lease!.id, outcomes: [true, true, true] })).ok).toBe(true)
    expect(drive.getEntryContent).not.toHaveBeenCalled()
    expect(status().backfillProgress).toBeUndefined()
    expect(await (await run({ kind: 'continue' })).json()).toEqual({ ok: true, done: true })
  })
  it('skips a continuation from an earlier checkpoint', async () => {
    await run({ kind: 'start' })
    const progress = status().backfillProgress!
    const checkpoint = { done: progress.done, updatedAt: progress.updatedAt! }
    expect((await run({ kind: 'continue', checkpoint: { ...checkpoint, done: 1 } })).ok).toBe(true)
    expect(drive.getEntryContent).not.toHaveBeenCalled()
    await run({ kind: 'continue', checkpoint })
    expect(lease?.dates).toEqual(dates)
    expect(status().backfillProgress?.done).toBe(0)
    expect((await run({ kind: 'finish', id: lease!.id, outcomes: [true, true, true] })).ok).toBe(true)
    expect(drive.getEntryContent).not.toHaveBeenCalled()
  })
  it('preserves the exact scope of a migration across continuations', async () => {
    await run({ kind: 'start', dates: [dates[2]] })
    await run({ kind: 'continue' })
    expect(lease?.dates).toEqual([dates[2]])
    expect((await run({ kind: 'finish', id: lease!.id, outcomes: [false] })).ok).toBe(true)
    expect(status().backfillProgress?.failed).toEqual([dates[2]])
  })
  it('rejects stale or malformed acknowledgements without advancing the checkpoint', async () => {
    await run({ kind: 'start' })
    await run({ kind: 'continue' })
    const stale = lease!.id
    expect((await run({ kind: 'finish', id: stale, outcomes: [true] })).status).toBe(409)
    lease!.expiresAt = Date.now() - 1
    await run({ kind: 'continue' })
    expect((await run({ kind: 'finish', id: stale, outcomes: dates.map(() => true) })).status).toBe(409)
    expect(status().backfillProgress?.done).toBe(0)
  })
  it('retries only failed dates with a fresh total and counter', async () => {
    files.set('s3_sync_status.json', { backfillProgress: { total: 100, done: 100, failed: [dates[1]], finishedAt: new Date().toISOString() } })
    expect(await (await run({ kind: 'retry' })).json()).toEqual({ ok: true, retrying: 1 })
    expect(status().backfillProgress).toMatchObject({ total: 1, done: 0, remaining: [dates[1]] })
  })
  it('requires failed dates for a retry and enabled configuration for a start', async () => {
    expect((await run({ kind: 'retry' })).status).toBe(400)
    files.set('s3_settings.json', { ...config, enabled: false })
    expect((await run({ kind: 'start' })).status).toBe(400)
    files.delete('s3_settings.json')
    expect((await run({ kind: 'start' })).status).toBe(400)
  })
  it('preserves unfinished progress and errors on an unchanged settings save', async () => {
    await run({ kind: 'start' })
    const before = { ...status(), lastSyncError: 'AccessDenied', lastSyncErrorDate: dates[0] }
    files.set('s3_sync_status.json', before)
    expect((await run({ kind: 'settings', config })).status).toBe(200)
    expect(status()).toEqual(before)
  })
  it('blocks target changes and disabling while a run is active', async () => {
    await run({ kind: 'start' })
    for (const changed of [{ ...config, bucket: 'other-bucket' }, { ...config, enabled: false }]) {
      expect((await run({ kind: 'settings', config: changed })).status).toBe(409)
    }
    expect(files.get('s3_settings.json')).toEqual(config)
  })
  it('prepares an initial run before enabling backup', async () => {
    files.delete('s3_settings.json')
    expect((await run({ kind: 'settings', config })).status).toBe(200)
    expect(status().backfillProgress?.remaining).toEqual(dates)
    expect(vi.mocked(drive.writeJsonFile).mock.calls.map(call => call[2])).toEqual(['s3_sync_status.json', 's3_settings.json'])
  })
  it('does not enable backup when reserving progress fails', async () => {
    files.delete('s3_settings.json')
    vi.mocked(drive.writeJsonFile).mockRejectedValueOnce(new Error('checkpoint failed'))
    await expect(run({ kind: 'settings', config })).rejects.toThrow('checkpoint failed')
    expect(files.has('s3_settings.json')).toBe(false)
  })
  it('rebuilds legacy progress with no resumable scope instead of claiming completion', async () => {
    files.set('s3_sync_status.json', { backfillProgress: { total: 3, done: 1, failed: [] } })
    await run({ kind: 'continue' })
    expect(status().backfillProgress).toMatchObject({ done: 0, remaining: dates })
  })
  it('takes a fresh view despite session negative caches from a different device', async () => {
    const session = { user_id: 'account', s3_settings_negative_cache_at: Date.now(), s3_status_negative_cache_at: Date.now() }
    const response = await executeS3Backup('token', 'session', session, {} as never, { kind: 'start' }, store)
    expect(response.status).toBe(200)
  })
})

describe('browser transfer results', () => {
  it('advances only the reserved chunk and remembers failed dates across batches', async () => {
    const scope = Array.from({ length: 8 }, (_, i) => `2026-01-0${i + 1}`)
    await run({ kind: 'start', dates: scope })
    await run({ kind: 'continue' })
    expect(lease?.dates).toEqual(scope.slice(0, 6))
    await run({ kind: 'finish', id: lease!.id, outcomes: [true, false, true, true, true, true] })
    expect(status().backfillProgress).toMatchObject({ total: 8, done: 6, failed: [scope[1]], remaining: scope.slice(6) })
    await run({ kind: 'continue' })
    await run({ kind: 'finish', id: lease!.id, outcomes: [true, true] })
    expect(status().backfillProgress).toMatchObject({ total: 8, done: 8, failed: [scope[1]], finishedAt: expect.any(String) })
    await run({ kind: 'reconcile', date: scope[1] })
    await run({ kind: 'finish', id: lease!.id, outcomes: [true] })
    expect(status().backfillProgress).toBeUndefined()
    expect(drive.getEntryContent).not.toHaveBeenCalled()
  })
  it('never applies results to a target changed outside the app', async () => {
    await run({ kind: 'start' })
    await run({ kind: 'continue' })
    files.set('s3_settings.json', { ...config, bucket: 'new-bucket' })
    expect((await run({ kind: 'finish', id: lease!.id, outcomes: dates.map(() => true) })).status).toBe(409)
    expect(status().backfillProgress?.done).toBe(0)
  })
})

it('includes legacy Drive dates once even during extension migration', async () => {
  vi.mocked(drive.listEntries).mockResolvedValue(['01.md', '02.txt', '02.md'].map(name => ({
    name: `diary-2026-01-${name}`, id: name, version: '1',
  })))
  await run({ kind: 'start' })
  expect(status().backfillProgress?.remaining).toEqual(dates.slice(0, 2))
})

it('binds repairs to the checked destination and preserves unrelated failures', async () => {
  const expected = { ...config, folderId: 'folder' }
  files.set('s3_sync_status.json', {
    backfillProgress: { total: 1, done: 1, failed: [dates[0]], reasons: { [dates[0]]: 'denied' }, finishedAt: new Date().toISOString() },
  })
  const start: S3BackupOperation = { kind: 'start', dates: [dates[1]], expected }
  expect((await run({ ...start, expected: { ...expected, folderId: 'elsewhere' } })).status).toBe(409)
  expect((await run(start)).ok).toBe(true)
  files.set('s3_settings.json', { ...config, bucket: 'another-target' })
  expect((await run({ kind: 'continue' })).status).toBe(409)
  files.set('s3_settings.json', config)
  expect(await (await run({ kind: 'continue' })).json()).toMatchObject({ repairOnly: true, dates: [dates[1]] })
  await run({ kind: 'finish', id: lease!.id, outcomes: [true] })
  expect(status().backfillProgress).toMatchObject({ failed: [dates[0]], reasons: { [dates[0]]: 'denied' } })
})
