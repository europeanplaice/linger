import 'fake-indexeddb/auto'
import * as fc from 'fast-check'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDiary, EntryConflictError, QueuedDeletionError } from '../../src/hooks/useDiary'
import * as api from '../../src/api/driveEntries'
import * as diaryWrites from '../../src/api/diaryWrites'
import { diaryCrypto } from '../../src/lib/diaryCrypto'
import { clearCache } from '../../src/lib/secureCache'
import { deleteDraft, getAllDrafts, getDraft, nextDraftCheckpointTime, putDraft } from '../../src/lib/draftStorage'
import { SyncQueueManager } from '../../src/lib/syncQueue'
import { setActiveAccount } from '../../src/lib/accountSession'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import * as s3Settings from '../../src/api/s3Settings'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'

vi.mock('../../src/api/driveEntries', async original => ({
  ...(await original<typeof import('../../src/api/driveEntries')>()),
  listEntries: vi.fn(),
  getEntryByDate: vi.fn(),
  deleteEntry: vi.fn(),
  saveEntry: vi.fn(),
  getChanges: vi.fn().mockResolvedValue({ changes: [], newStartPageToken: '' }),
}))
vi.mock('../../src/utils/tabSync', () => ({ broadcastMessage: vi.fn() }))
vi.mock('../../src/api/s3Settings', async original => ({
  ...(await original<typeof import('../../src/api/s3Settings')>()),
  retryS3EntrySync: vi.fn(),
}))

const OWNER = 'pbt-conflict@example.com'
const TEST_DATE = '2026-06-15'
const FILE_ID = 'file-2026-06-15'

async function resetStorage() {
  await clearCache()
  await new SyncQueueManager(OWNER).clear()
  for (const draft of await getAllDrafts(OWNER)) {
    await deleteDraft(draft.date, OWNER)
  }
}

function resetMocks() {
  vi.resetAllMocks()
  vi.mocked(api.listEntries).mockResolvedValue([
    { id: FILE_ID, name: `diary-${TEST_DATE}.txt`, version: '1' },
  ])
  vi.mocked(api.getEntryByDate).mockResolvedValue({
    meta: { id: FILE_ID, name: `diary-${TEST_DATE}.txt`, version: '1' },
    entry: { date: TEST_DATE, content: 'initial' },
  })
  vi.mocked(api.saveEntry).mockResolvedValue({
    id: FILE_ID,
    name: `diary-${TEST_DATE}.txt`,
    version: '8',
  })
  vi.mocked(api.deleteEntry).mockResolvedValue(undefined)
  vi.mocked(api.getChanges).mockResolvedValue({ changes: [], newStartPageToken: '' })
  vi.mocked(s3Settings.retryS3EntrySync).mockResolvedValue(undefined)
}

describe('useDiary conflict, offline deletion, and draft-replay property tests', () => {
  beforeEach(async () => {
    localStorage.clear()
    localStorage.setItem('linger_session_user', OWNER)
    await unlockVaultWithKey('pbt-vault', new Uint8Array(32).fill(11))
    setActiveAccount(`email:${OWNER}`, false, OWNER)
    setOAuthCredentials({ accessToken: 'tok', idToken: 'id-tok', expiresAt: Date.now() + 60_000 })
    await resetStorage()
    resetMocks()
  })

  afterEach(async () => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await resetStorage()
    clearOAuthCredentials()
    clearVaultKey()
    setActiveAccount(null)
  })

  it('never replays a pre-deletion draft while REMOVE is retrying or after it succeeds, and preserves synced deletionGeneration offline', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.string({ minLength: 1, maxLength: 40 }),
        async (historicalGeneration, draftWithFileId, offlineBeforeAcquire, transientRetryFirst, draftText) => {
          cleanup()
          vi.restoreAllMocks()
          vi.unstubAllGlobals()
          await unlockVaultWithKey('pbt-vault', new Uint8Array(32).fill(11))
          setActiveAccount(`email:${OWNER}`, false, OWNER)
          await resetStorage()
          resetMocks()

          const vault = diaryCrypto()
          const entryKey = await vault.entryKey(TEST_DATE)
          vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
            if (String(input) === '/api/drive/upload') {
              return new Response(
                JSON.stringify({ status: 'ok', entries: [], active: false, generations: { [entryKey]: historicalGeneration } }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
              )
            }
            return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 })
          }))

          try {
            await diaryWrites.recoverDiaryWrites()
            expect(await diaryWrites.getKnownDeletionGeneration(TEST_DATE)).toBe(historicalGeneration)
          } finally {
            vi.unstubAllGlobals()
          }

          // Keep navigator offline during setup so freshListLoaded's initial replay
          // returns immediately instead of racing the pre-deletion draft & remove().
          const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
          const hook = renderHook(() => useDiary('signedIn', OWNER, vi.fn()))
          await waitFor(() => expect(hook.result.current.freshListLoaded).toBe(true))

          const draftSavedAt = nextDraftCheckpointTime()
          await putDraft({
            owner: OWNER,
            date: TEST_DATE,
            content: draftText,
            baseFileId: draftWithFileId ? FILE_ID : null,
            baseVersion: draftWithFileId ? '1' : null,
            baseContent: draftWithFileId ? 'initial' : null,
            savedAt: draftSavedAt,
            recoveryOnly: false,
          })

          // Queue deletion either offline (before acquire) or online after acquire returns generation.
          vi.mocked(api.deleteEntry).mockImplementationOnce(async (_date, _signal, _target, attempt) => {
            if (!offlineBeforeAcquire && attempt && 'onGeneration' in attempt) {
              attempt.onGeneration(historicalGeneration)
            }
            throw offlineBeforeAcquire ? new TypeError('offline') : new api.DriveHttpError(503, 'unavailable')
          })

          await act(async () => {
            await expect(hook.result.current.remove(TEST_DATE)).rejects.toBeInstanceOf(QueuedDeletionError)
          })

          const queued = await new SyncQueueManager(OWNER).getPending()
          expect(queued).toHaveLength(1)
          expect(queued[0]).toMatchObject({
            type: 'REMOVE',
            date: TEST_DATE,
            fileId: FILE_ID,
            deletionGeneration: historicalGeneration,
          })

          onLineSpy.mockReturnValue(true)

          if (transientRetryFirst) {
            const getPendingSpy = vi.spyOn(SyncQueueManager.prototype, 'getPending')
            const pendingCallsBefore = getPendingSpy.mock.calls.length
            vi.mocked(api.deleteEntry).mockRejectedValueOnce(new api.DriveHttpError(503, 'still unavailable'))
            await act(async () => {
              window.dispatchEvent(new Event('online'))
            })
            // Wait until replaySyncQueue fails AND replayDrafts finishes its post-queue draft scan.
            await waitFor(() => {
              expect(vi.mocked(api.deleteEntry).mock.calls.length).toBeGreaterThanOrEqual(2)
              expect(getPendingSpy.mock.calls.length).toBeGreaterThanOrEqual(pendingCallsBefore + 2)
            })
            await act(async () => {
              await Promise.resolve()
            })
            getPendingSpy.mockRestore()
            // Pre-deletion draft must NOT be replayed while REMOVE is still pending.
            expect(api.saveEntry).not.toHaveBeenCalled()
            expect(await getDraft(TEST_DATE, OWNER)).toMatchObject({ content: draftText })
          }

          let observedAttempt: unknown
          vi.mocked(api.deleteEntry).mockImplementationOnce(async (_date, _signal, _target, attempt) => {
            observedAttempt = attempt
          })

          await act(async () => {
            window.dispatchEvent(new Event('online'))
          })

          await waitFor(async () => expect(await new SyncQueueManager(OWNER).getPending()).toEqual([]))
          await waitFor(async () => expect(await getDraft(TEST_DATE, OWNER)).toBeUndefined())
          expect(observedAttempt).toEqual({ generation: historicalGeneration })
          expect(api.saveEntry).not.toHaveBeenCalled()
          expect(hook.result.current.dates).not.toContain(TEST_DATE)
        },
      ),
      { numRuns: 15 },
    )
  })

  it('preserves existing drafts on skipDraftCheckpoint conflict and marks conflicted on preserveConflict', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.string({ minLength: 1, maxLength: 30 }),
        fc.string({ minLength: 1, maxLength: 30 }),
        async (existingRecoveryOnly, existingConflicted, existingText, attemptedText) => {
          fc.pre(existingText !== attemptedText)
          cleanup()
          vi.restoreAllMocks()
          vi.unstubAllGlobals()
          await unlockVaultWithKey('pbt-vault', new Uint8Array(32).fill(11))
          setActiveAccount(`email:${OWNER}`, false, OWNER)
          await resetStorage()
          resetMocks()

          const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
          const hook = renderHook(() => useDiary('signedIn', OWNER, vi.fn()))
          await waitFor(() => expect(hook.result.current.freshListLoaded).toBe(true))
          onLineSpy.mockReturnValue(true)

          const savedAt = nextDraftCheckpointTime()
          await putDraft({
            owner: OWNER,
            date: TEST_DATE,
            content: existingText,
            baseFileId: FILE_ID,
            baseVersion: '1',
            baseContent: 'initial',
            savedAt,
            recoveryOnly: existingRecoveryOnly,
            ...(existingConflicted ? { conflicted: true } : {}),
          })

          const remote = {
            meta: { id: FILE_ID, name: `diary-${TEST_DATE}.txt`, version: '2' },
            entry: { date: TEST_DATE, content: 'remote-updated' },
          }
          vi.mocked(api.saveEntry).mockRejectedValueOnce(new api.SaveConflictError(remote))

          // skipDraftCheckpoint (e.g., HistoryModal restore) must leave existing draft intact.
          await act(async () => {
            await expect(hook.result.current.save(TEST_DATE, attemptedText, '1', false, 'initial', {
              baseFileId: FILE_ID,
              skipDraftCheckpoint: true,
            })).rejects.toBeInstanceOf(EntryConflictError)
          })

          const afterSkip = await getDraft(TEST_DATE, OWNER)
          expect(afterSkip).toMatchObject({
            content: existingText,
            savedAt,
            recoveryOnly: existingRecoveryOnly,
          })
          expect(Boolean(afterSkip?.conflicted)).toBe(existingConflicted)

          // preserveConflict (e.g., overwriteRemote) hitting a conflict must persist conflicted: true.
          vi.mocked(api.saveEntry).mockRejectedValueOnce(new api.SaveConflictError(remote))
          await act(async () => {
            await expect(hook.result.current.save(TEST_DATE, attemptedText, '2', false, 'remote-updated', {
              baseFileId: FILE_ID,
              preserveConflict: true,
            })).rejects.toBeInstanceOf(EntryConflictError)
          })

          const afterPreserve = await getDraft(TEST_DATE, OWNER)
          expect(afterPreserve).toMatchObject({
            content: attemptedText,
            conflicted: true,
          })
        },
      ),
      { numRuns: 15 },
    )
  })
})
