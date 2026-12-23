import 'fake-indexeddb/auto'
import * as fc from 'fast-check'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setActiveAccount } from '../../src/lib/accountSession'
import { deleteDraft, getAllDrafts, getDraft } from '../../src/lib/draftStorage'
import { unlockVaultWithKey } from '../../src/lib/passkeyVault'
import { replaySyncQueue } from '../../src/lib/replaySyncQueue'
import { SyncQueueManager, type QueueItem } from '../../src/lib/syncQueue'
import { DriveHttpError, SaveConflictError, TokenExpiredError } from '../../src/api/driveEntries'
import { DeletionReviewRequired } from '../../src/api/diaryWrites'

const mockDeleteEntry = vi.fn()
const mockRetryS3EntrySync = vi.fn()

vi.mock('../../src/api/driveEntries', async original => ({
  ...(await original<typeof import('../../src/api/driveEntries')>()),
  deleteEntry: (...args: unknown[]) => mockDeleteEntry(...args),
}))

vi.mock('../../src/api/s3Settings', async original => ({
  ...(await original<typeof import('../../src/api/s3Settings')>()),
  retryS3EntrySync: (...args: unknown[]) => mockRetryS3EntrySync(...args),
}))

const OWNER = 'pbt-queue@example.com'

async function clearOwnerDrafts() {
  for (const draft of await getAllDrafts(OWNER)) {
    await deleteDraft(draft.date, OWNER)
  }
}

const dateArb = fc.integer({ min: 1, max: 28 }).map(d => `2026-05-${String(d).padStart(2, '0')}`)

const queueItemArb: fc.Arbitrary<QueueItem> = fc.oneof(
  fc.record({
    id: fc.uuid(),
    type: fc.constant('SAVE' as const),
    date: dateArb,
    content: fc.string({ minLength: 1, maxLength: 60 }),
    baseVersion: fc.option(fc.constantFrom('v1', 'v2'), { nil: null }),
    timestamp: fc.integer({ min: 1, max: 1000 }),
  }),
  fc.record({
    id: fc.uuid(),
    type: fc.constant('REMOVE' as const),
    date: dateArb,
    fileId: fc.constantFrom('file-1', 'file-2', ''),
    baseVersion: fc.constantFrom('1', '2', ''),
    timestamp: fc.integer({ min: 1, max: 1000 }),
  }),
  fc.record({
    id: fc.uuid(),
    type: fc.constantFrom<'S3_SAVE' | 'S3_REMOVE'>('S3_SAVE', 'S3_REMOVE'),
    date: dateArb,
    fileId: fc.constantFrom('file-1', 'file-2', ''),
    timestamp: fc.integer({ min: 1, max: 1000 }),
  }),
)

type OutcomeMode = 'ok' | 'retry' | 'pause'
type QueueAction =
  | { kind: 'enqueue'; item: QueueItem }
  | { kind: 'dequeue'; index: number }
  | { kind: 'process'; outcomes: Record<string, OutcomeMode> }

describe('SyncQueueManager & replaySyncQueue property tests', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    localStorage.clear()
    localStorage.setItem('linger_session_user', OWNER)
    setActiveAccount(`email:${OWNER}`, false, OWNER)
    await unlockVaultWithKey(OWNER, new Uint8Array(32).fill(7))
    await clearOwnerDrafts()
    await new SyncQueueManager(OWNER).clear()
  })

  it('retains conflicting legacy saves and later operations for that date while replaying other dates', async () => {
    const queue = new SyncQueueManager(OWNER)
    const date = '2026-05-01'
    await queue.enqueue({ id: 'a', type: 'SAVE', date, content: 'first', timestamp: 1 })
    await queue.enqueue({ id: 'b', type: 'SAVE', date, content: 'second', timestamp: 2 })
    await queue.enqueue({ id: 'c', type: 'REMOVE', date, fileId: 'file', baseVersion: '1', timestamp: 3 })
    await queue.enqueue({ id: 'd', type: 'SAVE', date: '2026-05-02', content: 'unrelated', timestamp: 4 })
    const options = { owner: OWNER, signal: new AbortController().signal, onDeleted: vi.fn() }

    for (let i = 0; i < 2; i++) {
      expect((await replaySyncQueue(queue, options)).storageFailed).toBe(true)
      expect((await queue.getPending()).map(item => item.id)).toEqual(['b', 'c'])
      expect((await getDraft(date, OWNER))?.content).toBe('first')
      expect((await getDraft('2026-05-02', OWNER))?.content).toBe('unrelated')
      expect(mockDeleteEntry).not.toHaveBeenCalled()
    }

    await deleteDraft(date, OWNER)
    mockDeleteEntry.mockResolvedValue(undefined)
    expect((await replaySyncQueue(queue, options)).storageFailed).toBe(false)
    expect((await getDraft(date, OWNER))?.content).toBe('second')
    expect(mockDeleteEntry).toHaveBeenCalledOnce()
    expect(await queue.getPending()).toEqual([])
  })

  it('maintains deterministic ordering and never loses paused or retried items across arbitrary sequences', async () => {
    const actionArb: fc.Arbitrary<QueueAction> = fc.oneof(
      queueItemArb.map(item => ({ kind: 'enqueue' as const, item })),
      fc.integer({ min: 0, max: 10 }).map(index => ({ kind: 'dequeue' as const, index })),
      fc.dictionary(fc.string({ minLength: 1, maxLength: 36 }), fc.constantFrom<OutcomeMode>('ok', 'retry', 'pause'))
        .map(outcomes => ({ kind: 'process' as const, outcomes })),
    )

    await fc.assert(
      fc.asyncProperty(fc.array(actionArb, { maxLength: 12 }), async (actions) => {
        const manager = new SyncQueueManager(OWNER)
        await manager.clear()
        const model = new Map<string, QueueItem>()

        for (const action of actions) {
          if (action.kind === 'enqueue') {
            if (!model.has(action.item.id)) {
              await manager.enqueue(action.item)
              model.set(action.item.id, action.item)
            }
          } else if (action.kind === 'dequeue') {
            const ordered = Array.from(model.values()).sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id))
            if (ordered.length > 0) {
              const target = ordered[action.index % ordered.length]
              await manager.dequeue(target.id)
              model.delete(target.id)
            }
          } else {
            await manager.process(async (item) => {
              const mode = action.outcomes[item.id] ?? 'ok'
              if (mode === 'ok') {
                model.delete(item.id)
                return true
              }
              if (mode === 'retry') return 'retry'
              return false
            })
          }

          const actual = await manager.getPending()
          const expected = Array.from(model.values()).sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id))
          expect(actual).toEqual(expected)
        }
      }),
      { numRuns: 20 },
    )
  })

  it('replaySyncQueue preserves legacy SAVE content in draftStorage before removing it and halts on TokenExpiredError', async () => {
    type DeleteFailure = 'ok' | 'expired' | 'transient' | 'conflict' | 'review'
    const uniqueSaveAndOpsArb = fc
      .array(queueItemArb, { minLength: 1, maxLength: 6 })
      .map(items => {
        const seenIds = new Set<string>()
        const seenSaveDates = new Set<string>()
        return items.filter(item => {
          if (seenIds.has(item.id)) return false
          if (item.type === 'SAVE') {
            if (seenSaveDates.has(item.date)) return false
            seenSaveDates.add(item.date)
          }
          seenIds.add(item.id)
          return true
        })
      })

    await fc.assert(
      fc.asyncProperty(
        uniqueSaveAndOpsArb,
        fc.constantFrom<DeleteFailure>('ok', 'expired', 'transient', 'conflict', 'review'),
        async (items, deleteMode) => {
          await clearOwnerDrafts()
          const queue = new SyncQueueManager(OWNER)
          await queue.clear()
          for (const item of items) await queue.enqueue(item)

          mockDeleteEntry.mockImplementation(async (date: string, _signal: AbortSignal, opts: { fileId: string; baseVersion: string }) => {
            if (deleteMode === 'expired') throw new TokenExpiredError()
            if (deleteMode === 'transient') throw new DriveHttpError(503, 'unavailable')
            if (deleteMode === 'conflict') throw new SaveConflictError({ meta: { id: opts.fileId, name: `diary-${date}.txt`, version: '99' }, entry: { date, content: 'newer' } })
            if (deleteMode === 'review') throw new DeletionReviewRequired({ date, fileId: opts.fileId, version: '99', pending: 'sealed' })
          })
          mockRetryS3EntrySync.mockResolvedValue(undefined)

          const controller = new AbortController()
          const onDeleted = vi.fn().mockResolvedValue(undefined)
          const onReview = vi.fn()
          const result = await replaySyncQueue(queue, {
            owner: OWNER,
            signal: controller.signal,
            onDeleted,
            onReview,
          })

          const remaining = await queue.getPending()
          const remainingIds = new Set(remaining.map(i => i.id))

          for (const item of items) {
            if (item.type === 'SAVE' && !remainingIds.has(item.id)) {
              const draft = await getDraft(item.date, OWNER)
              expect(draft?.content).toBe(item.content)
              expect(draft?.conflicted).toBe(true)
            }
          }

          if (result.expired) {
            expect(deleteMode).toBe('expired')
          }
        },
      ),
      { numRuns: 20 },
    )
  })
})
