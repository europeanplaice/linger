import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setActiveAccount } from '../../src/lib/accountSession'
import { getDraft, putDraft } from '../../src/lib/diaryCache'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import { assignDraftOperation, clearSecureDraftConflict, deleteSecureDraft, getAllSecureDrafts, getSecureDraft, markSecureDraftConflicted, putSecureDraft } from '../../src/lib/secureDrafts'
import { nextDraftCheckpointTime } from '../../src/lib/draftStorage'

afterEach(() => { clearVaultKey(); setActiveAccount(null); vi.restoreAllMocks() })

function unlock(owner: string, userId: string, fill = 7): void {
  unlockVaultWithKey(userId, new Uint8Array(32).fill(fill))
  setActiveAccount(`email:${owner}`, false, owner)
}

describe('secure drafts', () => {
  it('orders same-tab checkpoints when the clock has not advanced', () => {
    vi.spyOn(Date, 'now').mockReturnValue(100)
    const first = nextDraftCheckpointTime()
    expect(nextDraftCheckpointTime()).toBe(first + 1)
  })
  it('migrates the authenticated owner’s legacy draft and handles conditional updates', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const userId = crypto.randomUUID()
    const draft = { owner, date: '2026-01-02', content: 'private draft', baseVersion: null, baseContent: 'old content', savedAt: 1 }
    await putDraft(draft)
    unlock(owner, userId)
    expect(await getSecureDraft(owner, draft.date)).toEqual(draft)
    expect(await getDraft(draft.date, owner)).toBeUndefined()
    expect(await getAllSecureDrafts(owner)).toEqual([draft])
    const newer = { ...draft, content: 'newer draft', savedAt: 2 }
    await putSecureDraft(newer)
    await expect(putSecureDraft({ ...newer, content: 'concurrent draft' })).rejects.toThrow('concurrent draft')
    expect((await getSecureDraft(owner, draft.date))?.content).toBe('newer draft')
    await deleteSecureDraft(owner, draft.date, newer.content, draft.savedAt)
    expect((await getSecureDraft(owner, draft.date))?.savedAt).toBe(newer.savedAt)
    await deleteSecureDraft(owner, draft.date, draft.content)
    expect(await markSecureDraftConflicted(draft)).toBe(false)
    expect(await markSecureDraftConflicted(newer)).toBe(true)
    expect((await getSecureDraft(owner, draft.date))?.conflicted).toBe(true)
    expect(await clearSecureDraftConflict(owner, draft.date)).toBe(true)
    expect((await getSecureDraft(owner, draft.date))?.conflicted).toBeUndefined()
    expect(await clearSecureDraftConflict(owner, draft.date)).toBe(false)
    await deleteSecureDraft(owner, draft.date, newer.content)
    expect(await getSecureDraft(owner, draft.date)).toBeUndefined()
  })

  it('rejects a different verified account, a locked vault, and a replacement passkey vault', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const userId = crypto.randomUUID()
    const draft = { owner, date: '2026-01-03', content: 'private draft', baseVersion: null, baseContent: null, savedAt: 1 }
    unlock(owner, userId)
    await putSecureDraft(draft)
    setActiveAccount('other-account', false, 'someone-else@example.com')
    await expect(getSecureDraft(owner, draft.date)).rejects.toThrow('verified account')
    unlock(owner, crypto.randomUUID(), 9)
    await expect(getSecureDraft(owner, draft.date)).rejects.toThrow('saved drafts cannot be opened')
    clearVaultKey()
    await expect(getSecureDraft(owner, draft.date)).rejects.toThrow('unlocked passkey')
    unlock(owner, userId)
    expect((await getSecureDraft(owner, draft.date))?.content).toBe(draft.content)
  })

  it('serializes deleteSecureDraft behind an in-flight putSecureDraft for the same draft', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const userId = crypto.randomUUID()
    const draft = { owner, date: '2026-01-04', content: 'in-flight edit', baseVersion: '1', baseContent: 'saved', savedAt: 10 }
    unlock(owner, userId)

    const putPromise = putSecureDraft(draft)
    const deletePromise = deleteSecureDraft(owner, draft.date, draft.content)
    const [readOne, readAll] = await Promise.all([
      getSecureDraft(owner, draft.date),
      getAllSecureDrafts(owner),
      putPromise,
      deletePromise,
    ])

    expect(readOne).toBeUndefined()
    expect(readAll).toEqual([])
  })

  it('serializes markSecureDraftConflicted and clearSecureDraftConflict behind putSecureDraft', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const userId = crypto.randomUUID()
    const draft = { owner, date: '2026-01-05', content: 'conflict edit', baseVersion: '1', baseContent: 'saved', savedAt: 10 }
    unlock(owner, userId)

    const putPromise = putSecureDraft(draft)
    const markPromise = markSecureDraftConflicted(draft)
    const clearPromise = clearSecureDraftConflict(owner, draft.date)
    const [, marked, cleared] = await Promise.all([putPromise, markPromise, clearPromise])

    expect(marked).toBe(true)
    expect(cleared).toBe(true)
    expect(await getSecureDraft(owner, draft.date)).toEqual(draft)
  })

  it('reuses cached draft key guard across repeated operations while still migrating mid-session legacy drafts', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const userId = crypto.randomUUID()
    const draft = { owner, date: '2026-01-08', content: 'first', baseVersion: null, baseContent: null, savedAt: 1 }
    unlock(owner, userId)
    await putSecureDraft(draft)

    const { getDiaryDatabase } = await import('../../src/lib/diaryCache')
    const db = await getDiaryDatabase()
    const txSpy = vi.spyOn(db, 'transaction')

    await putSecureDraft({ ...draft, content: 'second', savedAt: 2 })
    expect((await getSecureDraft(owner, draft.date))?.content).toBe('second')

    const markerReads = txSpy.mock.calls.filter(([stores, mode]) => stores === 'draftKeyMarkers' && mode === 'readonly')
    expect(markerReads).toHaveLength(0)

    const legacy = { owner, date: '2026-01-09', content: 'late legacy', baseVersion: null, baseContent: null, savedAt: 3 }
    await putDraft(legacy)
    expect(await getAllSecureDrafts(owner)).toContainEqual(legacy)
    expect(await getDraft(legacy.date, owner)).toBeUndefined()
  })
})

it('claims an offline draft once and preserves its operation only for the same snapshot', async () => {
  const owner = crypto.randomUUID() + '@example.com'
  unlock(owner, crypto.randomUUID())
  const draft = { owner, date: '2026-06-20', content: 'offline', baseVersion: '1', baseContent: 'base', savedAt: 1 }
  await putSecureDraft(draft)
  const operationId = crypto.randomUUID()
  expect(await assignDraftOperation(draft, operationId)).toBe(true)
  expect(await assignDraftOperation(draft, crypto.randomUUID())).toBe(false)
  await putSecureDraft({ ...draft, savedAt: 2 })
  expect((await getSecureDraft(owner, draft.date))?.operationId).toBe(operationId)
  await putSecureDraft({ ...draft, content: 'edited', savedAt: 3 })
  expect((await getSecureDraft(owner, draft.date))?.operationId).toBeUndefined()
})
