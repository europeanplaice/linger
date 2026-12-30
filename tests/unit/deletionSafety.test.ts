import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { useDiary, EntryConflictError, QueuedDeletionError } from '../../src/hooks/useDiary'
import * as api from '../../src/api/driveEntries'
import { DeletionReviewRequired, getKnownDeletionGeneration } from '../../src/api/diaryWrites'
import { clearCache, getAllCached } from '../../src/lib/secureCache'
import { SyncQueueManager } from '../../src/lib/syncQueue'
import { setActiveAccount } from '../../src/lib/accountSession'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import { deleteDraft, getAllDrafts, getDraft, putDraft } from '../../src/lib/draftStorage'
import * as s3Settings from '../../src/api/s3Settings'

vi.mock('../../src/api/driveEntries', async original => ({
  ...await original<typeof import('../../src/api/driveEntries')>(),
  listEntries: vi.fn(), getEntryByDate: vi.fn(), deleteEntry: vi.fn(), saveEntry: vi.fn(),
  getChanges: vi.fn().mockResolvedValue({ changes: [], newStartPageToken: '' }),
}))
vi.mock('../../src/utils/tabSync', () => ({ broadcastMessage: vi.fn() }))
vi.mock('../../src/api/s3Settings', async original => ({
  ...await original<typeof import('../../src/api/s3Settings')>(),
  retryS3EntrySync: vi.fn(),
}))
vi.mock('../../src/api/diaryWrites', async original => ({
  ...await original<typeof import('../../src/api/diaryWrites')>(),
  getKnownDeletionGeneration: vi.fn(),
}))

const date = '2026-10-31'
const meta = { id: 'file-original', name: `diary-${date}.txt`, version: '7' }
const loaded = { meta, entry: { date, content: 'original' } }
const owner = 'a@example.com'

beforeEach(async () => {
  vi.clearAllMocks()
  localStorage.clear()
  localStorage.setItem('linger_session_user', owner)
  unlockVaultWithKey('deletion-test-vault', new Uint8Array(32).fill(19))
  setActiveAccount('email:a@example.com', false, owner)
  await clearCache()
  await new SyncQueueManager(owner).clear()
  vi.mocked(api.listEntries).mockResolvedValue([meta])
  vi.mocked(api.getEntryByDate).mockResolvedValue(loaded)
  vi.mocked(api.deleteEntry).mockResolvedValue(undefined)
  vi.mocked(api.saveEntry).mockResolvedValue({ ...meta, version: '8' })
  vi.mocked(s3Settings.retryS3EntrySync).mockResolvedValue(undefined)
  vi.mocked(getKnownDeletionGeneration).mockResolvedValue(undefined)
})
afterEach(async () => { cleanup(); await clearCache(); setActiveAccount(null); clearVaultKey() })

async function diary(onExpired: () => void = vi.fn(), backupEnabled?: boolean) {
  const hook = renderHook(() => useDiary('signedIn', owner, onExpired, undefined, undefined, null, undefined, backupEnabled))
  await waitFor(() => expect(hook.result.current.freshListLoaded).toBe(true))
  return hook
}

it('uses the editor deletion snapshot even when the hook has a newer cached version', async () => {
  const hook = await diary()
  const expected = { fileId: 'older-file', baseVersion: '1' }
  await act(async () => { await hook.result.current.remove(date, expected) })
  expect(api.deleteEntry).toHaveBeenCalledWith(date, expect.any(AbortSignal), expected, { onGeneration: expect.any(Function) })
})

it('persists the exact file identity and version with an offline deletion', async () => {
  const hook = await diary()
  vi.mocked(api.deleteEntry).mockRejectedValueOnce(new TypeError('offline'))
  await act(async () => { await expect(hook.result.current.remove(date)).rejects.toThrow('offline') })
  expect(await new SyncQueueManager(owner).getPending()).toMatchObject([{ type: 'REMOVE', date, fileId: meta.id, baseVersion: '7' }])
})

it('retries a transient Drive deletion while online with no drafts or S3 work', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const hook = await diary()
    const queue = new SyncQueueManager(owner)
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    await new Promise(resolve => setTimeout(resolve, 100))
    vi.mocked(api.deleteEntry).mockImplementationOnce(async (_date, _signal, _target, attempt) => {
      if (attempt && 'onGeneration' in attempt) attempt.onGeneration(3)
      throw new api.DriveHttpError(503, 'unavailable')
    })
    await act(async () => { await expect(hook.result.current.remove(date)).rejects.toBeInstanceOf(QueuedDeletionError) })
    expect(await queue.getPending()).toMatchObject([{ type: 'REMOVE', deletionGeneration: 3 }])
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    await waitFor(async () => expect(await queue.getPending()).toEqual([]))
    expect(api.deleteEntry).toHaveBeenCalledTimes(2)
    expect(api.deleteEntry).toHaveBeenLastCalledWith(
      date, expect.any(AbortSignal), { fileId: meta.id, baseVersion: '7' }, { generation: 3 },
    )
  } finally { vi.useRealTimers() }
})

it.each([true, false])('handles a queued Drive deletion failure (expired=%s)', async expired => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 'a', type: 'REMOVE', date, fileId: meta.id, baseVersion: '7', timestamp: 1 })
  await queue.enqueue({ id: 'b', type: 'S3_SAVE', date: '2026-10-29', fileId: 'other', timestamp: 2 })
  vi.mocked(api.deleteEntry).mockRejectedValueOnce(expired ? new api.TokenExpiredError() : new api.DriveHttpError(503, 'unavailable'))
  const onExpired = vi.fn()
  const hook = await diary(onExpired)
  if (expired) {
    await waitFor(() => expect(onExpired).toHaveBeenCalledTimes(1))
    expect(s3Settings.retryS3EntrySync).not.toHaveBeenCalled()
    expect(await queue.getPending()).toHaveLength(2)
  } else {
    await waitFor(async () => expect(await queue.getPending()).toMatchObject([{ id: 'a' }]))
    expect(s3Settings.retryS3EntrySync).toHaveBeenCalledExactlyOnceWith('2026-10-29', false, 'other')
    expect(onExpired).not.toHaveBeenCalled()
  }
  expect(hook.result.current.queueError).toBe(false)
})

it('requests review of a changed pending deletion without removing the updated entry', async () => {
  const queue = new SyncQueueManager(owner)
  const review = { date, fileId: meta.id, version: '7', pending: 'sealed' }
  await queue.enqueue({ id: 'old', type: 'REMOVE', date, fileId: meta.id, baseVersion: '5', timestamp: 1 })
  vi.mocked(api.deleteEntry).mockRejectedValueOnce(new DeletionReviewRequired(review))
  const onReview = vi.fn()
  const hook = renderHook(() => useDiary('signedIn', owner, vi.fn(), undefined, undefined, null, undefined, true, onReview))
  await waitFor(() => expect(onReview).toHaveBeenCalledExactlyOnceWith(review))
  await waitFor(async () => expect(await queue.getPending()).toEqual([]))
  expect(hook.result.current.dates).toContain(date)
  expect(s3Settings.retryS3EntrySync).not.toHaveBeenCalled()
})

it('cancels an old queued delete when the server reports a newer entry', async () => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 'old-delete', type: 'REMOVE', date, fileId: 'old-file', baseVersion: '1', timestamp: 1 })
  vi.mocked(api.deleteEntry).mockRejectedValueOnce(new api.SaveConflictError(loaded))
  const hook = await diary()
  await waitFor(() => expect(hook.result.current.deletionCancelled).toBe(true))
  await waitFor(async () => expect(await queue.getPending()).toEqual([]))
  expect(hook.result.current.dates).toContain(date)
  expect((await getAllCached()).some(entry => entry.date === date)).toBe(true)
})

it('cancels legacy queued deletes that cannot identify the intended version', async () => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 'legacy-delete', type: 'REMOVE', date, timestamp: 1 })
  const hook = await diary()
  await waitFor(() => expect(hook.result.current.deletionCancelled).toBe(true))
  expect(api.deleteEntry).not.toHaveBeenCalled()
  expect(await queue.getPending()).toEqual([])
})

it('moves legacy queued saves into a reviewable draft instead of discarding the text', async () => {
  const queue = new SyncQueueManager(owner)
  const oldDraft = await getDraft(date, owner)
  if (oldDraft) await deleteDraft(date, owner, oldDraft.content, oldDraft.savedAt)
  await queue.enqueue({ id: 'legacy-save', type: 'SAVE', date, content: 'unsynced legacy text', baseVersion: '3', timestamp: 1 })
  await diary()
  await waitFor(async () => expect(await queue.getPending()).toEqual([]))
  expect(await getDraft(date, owner)).toMatchObject({ content: 'unsynced legacy text', baseVersion: '3', conflicted: true })
  const restored = await getDraft(date, owner)
  if (restored) await deleteDraft(date, owner, restored.content, restored.savedAt)
})

it('preserves and reports a queued save that conflicts with an existing draft', async () => {
  await putDraft({ owner, date, content: 'newer draft', baseVersion: '7', baseContent: null, savedAt: 200 })
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 'conflicting-save', type: 'SAVE', date, content: 'older queued text', timestamp: 1 })
  const hook = await diary()
  await waitFor(() => expect(hook.result.current.queueError).toBe(true))
  expect(await queue.getPending()).toMatchObject([{ content: 'older queued text' }])
  expect(await getDraft(date, owner)).toMatchObject({ content: 'newer draft' })
  const draft = await getDraft(date, owner)
  if (draft) await deleteDraft(date, owner, draft.content, draft.savedAt)
  await queue.clear()
})

it('surfaces a deletion conflict without removing the entry or queuing a retry', async () => {
  const hook = await diary()
  vi.mocked(api.deleteEntry).mockRejectedValueOnce(new api.SaveConflictError(loaded))
  await act(async () => { await expect(hook.result.current.remove(date)).rejects.toBeInstanceOf(EntryConflictError) })
  expect(hook.result.current.dates).toContain(date)
  expect(await new SyncQueueManager(owner).getPending()).toEqual([])
})

it('retires legacy S3 deletions without touching either copy and continues the queue', async () => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 'legacy', type: 'S3_REMOVE', date, timestamp: 1 })
  await queue.enqueue({ id: 'blank', type: 'S3_REMOVE', date, fileId: '  ', timestamp: 2 })
  await queue.enqueue({ id: 'next', type: 'S3_SAVE', date, fileId: meta.id, timestamp: 3 })
  const hook = await diary()
  await waitFor(async () => expect(await queue.getPending()).toEqual([]))
  expect(hook.result.current.s3DeletionCancelled).toBe(true)
  expect(hook.result.current.queueError).toBe(false)
  expect(api.deleteEntry).not.toHaveBeenCalled()
  expect(s3Settings.retryS3EntrySync).toHaveBeenCalledExactlyOnceWith(date, false, meta.id)
})

it('replays a queued S3 mirror deletion and clears it on success', async () => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 's3-remove-1', type: 'S3_REMOVE', date, fileId: meta.id, timestamp: 1 })
  const hook = await diary()
  await waitFor(() => expect(s3Settings.retryS3EntrySync).toHaveBeenCalledWith(date, true, meta.id))
  await waitFor(async () => expect(await queue.getPending()).toEqual([]))
  expect(hook.result.current.s3DeletionCancelled).toBe(false)
})

it('keeps a queued S3 mirror deletion when the retry fails', async () => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 's3-remove-failing', type: 'S3_REMOVE', date, fileId: meta.id, timestamp: 1 })
  vi.mocked(s3Settings.retryS3EntrySync).mockRejectedValue(new Error('s3 unavailable'))
  await diary()
  await waitFor(() => expect(s3Settings.retryS3EntrySync).toHaveBeenCalledWith(date, true, meta.id))
  expect(await queue.getPending()).toMatchObject([{ type: 'S3_REMOVE', date }])
})

it('does not let a failing S3 mirror deletion block later queued operations', async () => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 's3-remove-first', type: 'S3_REMOVE', date, fileId: meta.id, timestamp: 1 })
  await queue.enqueue({ id: 'remove-second', type: 'REMOVE', date, fileId: meta.id, baseVersion: '7', timestamp: 2 })
  vi.mocked(s3Settings.retryS3EntrySync).mockRejectedValue(new Error('s3 unavailable'))
  const hook = await diary()
  await waitFor(() => expect(api.deleteEntry).toHaveBeenCalled())
  await waitFor(async () => expect(await queue.getPending()).toMatchObject([{ type: 'S3_REMOVE', date }]))
  await waitFor(() => expect(hook.result.current.s3QueueError).toBe(true))
  expect(hook.result.current.queueError).toBe(false)
})

it('stops the queue pass on an expired-token S3 mirror deletion and reports expiry', async () => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 's3-remove-expired', type: 'S3_REMOVE', date, fileId: meta.id, timestamp: 1 })
  await queue.enqueue({ id: 'remove-after-expired', type: 'REMOVE', date, fileId: meta.id, baseVersion: '7', timestamp: 2 })
  vi.mocked(s3Settings.retryS3EntrySync).mockRejectedValue(new api.TokenExpiredError())
  const onExpired = vi.fn()
  await diary(onExpired)
  await waitFor(() => expect(onExpired).toHaveBeenCalled())
  expect(api.deleteEntry).not.toHaveBeenCalled()
  expect(await queue.getPending()).toMatchObject([
    { type: 'S3_REMOVE', date },
    { type: 'REMOVE', date },
  ])
})

it('wakes the retry poll when an S3 mirror deletion is queued and backs off on failure', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
  try {
    await diary()
    vi.mocked(s3Settings.retryS3EntrySync).mockRejectedValue(new Error('s3 unavailable'))
    for (const draft of await getAllDrafts(owner)) await deleteDraft(draft.date, owner, draft.content, draft.savedAt)
    // Let the initial poll tick expire with an empty queue so its timer
    // chain stops; only the enqueue notification can restart it.
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    // Let the in-flight poll finish its (empty) queue checks and exit.
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(s3Settings.retryS3EntrySync).not.toHaveBeenCalled()

    const beforeEnqueue = setTimeoutSpy.mock.calls.length
    await new SyncQueueManager(owner).enqueue({ id: 's3-remove-wake', type: 'S3_REMOVE', date, fileId: meta.id, timestamp: 1 })

    // S3_REMOVE wakes the retry poll immediately via wake(0). Wait for both the
    // first attempt and its doubled backoff timer (10_000ms) before advancing
    // the clock, so the assertion does not depend on async completion timing
    // relative to a 5_000ms jump.
    await waitFor(() => expect(s3Settings.retryS3EntrySync).toHaveBeenCalledTimes(1))
    await waitFor(() => {
      expect(setTimeoutSpy.mock.calls.slice(beforeEnqueue).some(([, delay]) => delay === 10_000)).toBe(true)
    })

    // Backoff: still no second retry after one base interval (5_000ms), then
    // the second retry fires once the doubled delay (10_000ms) elapses.
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(s3Settings.retryS3EntrySync).toHaveBeenCalledTimes(1)

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    await waitFor(() => expect(s3Settings.retryS3EntrySync).toHaveBeenCalledTimes(2))
  } finally {
    setTimeoutSpy.mockRestore()
    vi.useRealTimers()
  }
})

it('rejects an expired-session delete so the editor does not treat it as successful', async () => {
  const hook = await diary()
  vi.mocked(api.deleteEntry).mockRejectedValueOnce(new api.TokenExpiredError())
  await act(async () => { await expect(hook.result.current.remove(date)).rejects.toBeInstanceOf(api.TokenExpiredError) })
  expect(hook.result.current.dates).toContain(date)
  expect(await new SyncQueueManager(owner).getPending()).toEqual([])
})

it('resumes an interrupted S3 save without deleting missing backups or replaying the Drive save', async () => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 's3-save-1', type: 'S3_SAVE', date, timestamp: 1 })
  await diary()
  await waitFor(() => expect(s3Settings.retryS3EntrySync).toHaveBeenCalledWith(date, false, undefined))
  await waitFor(async () => expect(await queue.getPending()).toEqual([]))
  expect(api.deleteEntry).not.toHaveBeenCalled()
})

it('serializes edits during a slow transfer even when a reconnect wakes the queue', async () => {
  const hook = await diary(vi.fn(), true)
  const queue = new SyncQueueManager(owner)
  let finish!: () => void
  const slow = new Promise<void>(resolve => { finish = resolve })
  vi.mocked(s3Settings.retryS3EntrySync).mockReturnValueOnce(slow)
  await act(async () => { await hook.result.current.save(date, 'edited', '7') })
  await waitFor(() => expect(s3Settings.retryS3EntrySync).toHaveBeenCalledExactlyOnceWith(date, false, meta.id))
  expect(await queue.getPending()).toMatchObject([{ type: 'S3_SAVE', date, fileId: meta.id }])
  // Another edit arrives before the original upload finishes. Neither the
  // periodic retry nor an online event should start a parallel transfer.
  await act(async () => { await hook.result.current.save(date, 'newer edit', '8') })
  await act(async () => {
    window.dispatchEvent(new Event('online'))
    await new Promise(resolve => setTimeout(resolve, 100))
  })
  expect(s3Settings.retryS3EntrySync).toHaveBeenCalledTimes(1)
  await act(async () => { finish() })
  await waitFor(async () => expect(await queue.getPending()).toEqual([]))
  expect(api.saveEntry).toHaveBeenCalledTimes(2)
  expect(s3Settings.retryS3EntrySync).toHaveBeenCalledTimes(2)
  expect(hook.result.current.queueError).toBe(false)
  expect(hook.result.current.s3QueueError).toBe(false)
})

it('retains a busy transfer silently and retries after the other browser finishes', async () => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 'busy', type: 'S3_SAVE', date, fileId: meta.id, timestamp: 1 })
  vi.mocked(s3Settings.retryS3EntrySync).mockRejectedValueOnce(new s3Settings.S3TransferBusyError())
  const hook = await diary()
  await waitFor(() => expect(s3Settings.retryS3EntrySync).toHaveBeenCalledTimes(1))
  expect(await queue.getPending()).toMatchObject([{ id: 'busy' }])
  expect(hook.result.current.queueError).toBe(false)
  expect(hook.result.current.s3QueueError).toBe(false)
  act(() => { window.dispatchEvent(new Event('online')) })
  await waitFor(async () => expect(await queue.getPending()).toEqual([]))
  expect(s3Settings.retryS3EntrySync).toHaveBeenCalledTimes(2)
})

it('clears the S3 warning when the next retry succeeds without showing a storage error', async () => {
  const queue = new SyncQueueManager(owner)
  await queue.enqueue({ id: 'failed', type: 'S3_SAVE', date, fileId: meta.id, timestamp: 1 })
  vi.mocked(s3Settings.retryS3EntrySync).mockRejectedValueOnce(new Error('S3 unavailable'))
  const hook = await diary()
  await waitFor(() => expect(hook.result.current.s3QueueError).toBe(true))
  expect(hook.result.current.queueError).toBe(false)
  expect(await queue.getPending()).toMatchObject([{ id: 'failed' }])
  act(() => { window.dispatchEvent(new Event('online')) })
  await waitFor(() => expect(hook.result.current.s3QueueError).toBe(false))
  expect(await queue.getPending()).toEqual([])
  expect(hook.result.current.queueError).toBe(false)
})

it('reports actual local queue failures and clears the warning after recovery', async () => {
  const read = vi.spyOn(SyncQueueManager.prototype, 'getPending').mockRejectedValueOnce(new Error('Storage unavailable'))
  try {
    const hook = await diary()
    await waitFor(() => expect(hook.result.current.queueError).toBe(true))
    expect(hook.result.current.s3QueueError).toBe(false)
    act(() => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(hook.result.current.queueError).toBe(false))
  } finally { read.mockRestore() }
})

it('clears an enqueue failure when the fallback transfer has actually finished', async () => {
  const hook = await diary(vi.fn(), true)
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  vi.mocked(s3Settings.retryS3EntrySync).mockReturnValueOnce(pending)
  const write = vi.spyOn(SyncQueueManager.prototype, 'enqueue').mockRejectedValueOnce(new Error('full'))
  try {
    await act(async () => { await hook.result.current.save(date, 'edited', '7') })
    expect(hook.result.current.queueError).toBe(true)
    expect(hook.result.current.s3QueueError).toBe(false)
    await act(async () => { finish() })
    await waitFor(() => expect(hook.result.current.queueError).toBe(false))
  } finally { write.mockRestore() }
})

it('uses the known deletion generation when an offline remove fails before acquire', async () => {
  vi.mocked(getKnownDeletionGeneration).mockResolvedValueOnce(2)
  const hook = await diary()
  vi.mocked(api.deleteEntry).mockRejectedValueOnce(new TypeError('offline'))
  await act(async () => { await expect(hook.result.current.remove(date)).rejects.toThrow('offline') })
  expect(await new SyncQueueManager(owner).getPending()).toMatchObject([
    { type: 'REMOVE', date, fileId: meta.id, baseVersion: '7', deletionGeneration: 2 },
  ])
})

it('deletes a superseded pre-deletion draft when a queued deletion succeeds and skips it while retrying', async () => {
  const queue = new SyncQueueManager(owner)
  await putDraft({
    owner,
    date,
    content: 'pre-delete edit',
    baseFileId: meta.id,
    baseVersion: '7',
    baseContent: 'original',
    savedAt: 100,
    recoveryOnly: false,
  })
  await queue.enqueue({ id: 'del-1', type: 'REMOVE', date, fileId: meta.id, baseVersion: '7', timestamp: 200 })

  // Transient failure keeps REMOVE pending and must NOT replay the pre-deletion draft.
  vi.mocked(api.deleteEntry).mockRejectedValueOnce(new api.DriveHttpError(503, 'unavailable'))
  await diary()
  await waitFor(() => expect(api.deleteEntry).toHaveBeenCalledTimes(1))
  expect(api.saveEntry).not.toHaveBeenCalled()
  expect(await getDraft(date, owner)).toMatchObject({ content: 'pre-delete edit' })

  // Once REMOVE succeeds, the superseded draft is deleted and never replayed/conflicted.
  vi.mocked(api.deleteEntry).mockResolvedValueOnce(undefined)
  act(() => { window.dispatchEvent(new Event('online')) })
  await waitFor(async () => expect(await queue.getPending()).toEqual([]))
  await waitFor(async () => expect(await getDraft(date, owner)).toBeUndefined())
  expect(api.saveEntry).not.toHaveBeenCalled()
})
