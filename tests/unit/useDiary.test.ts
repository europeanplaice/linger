import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { useDiary } from '../../src/hooks/useDiary'
import * as driveEntries from '../../src/api/driveEntries'
import * as diaryCache from '../../src/lib/secureCache'
import { assignDraftOperation } from '../../src/lib/secureDrafts'
import * as draftStorage from '../../src/lib/draftStorage'
import { announceAccount, AUTH_EVENT_KEY, invalidateAccount, setActiveAccount } from '../../src/lib/accountSession'
import type { DiaryEntry, DriveFileMeta, LoadedDiaryEntry } from '../../src/types'

vi.mock('../../src/api/driveEntries', () => ({
  listEntries: vi.fn().mockResolvedValue([]),
  getEntryByDate: vi.fn().mockResolvedValue(null),
  checkEntryMetadata: vi.fn().mockResolvedValue('not-modified'),
  saveEntry: vi.fn(),
  deleteEntry: vi.fn(),
  searchEntries: vi.fn().mockResolvedValue([]),
  getChanges: vi.fn().mockResolvedValue({ changes: [], newStartPageToken: '' }),
  TokenExpiredError: class TokenExpiredError extends Error { name = 'TokenExpiredError' as const },
  SaveConflictError: class SaveConflictError extends Error { name = 'SaveConflictError' as const; remote: LoadedDiaryEntry | null; constructor(r: LoadedDiaryEntry | null) { super('conflict'); this.remote = r } },
  DriveHttpError: class DriveHttpError extends Error { status: number; constructor(s: number, b: string) { super(b); this.status = s } },
}))

vi.mock('../../src/lib/secureCache', () => ({
  getAllCached: vi.fn().mockResolvedValue([]),
  getCached: vi.fn().mockResolvedValue(null),
  getCachedMany: vi.fn().mockResolvedValue(new Map()),
  putCached: vi.fn().mockResolvedValue(undefined),
  updateCachedMeta: vi.fn().mockResolvedValue(undefined),
  syncCachedBatch: vi.fn().mockResolvedValue(undefined),
  deleteCached: vi.fn().mockResolvedValue(undefined),
  clearCache: vi.fn().mockResolvedValue(undefined),
  getAllDrafts: vi.fn().mockResolvedValue([]),
  getDraft: vi.fn().mockResolvedValue(undefined),
  putDraft: vi.fn().mockResolvedValue(undefined),
  deleteDraft: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/lib/secureDrafts', () => ({ assignDraftOperation: vi.fn() }))

vi.mock('../../src/lib/draftStorage', () => ({
  nextDraftCheckpointTime: () => Date.now(),
  reportDraftStorageError: vi.fn(),
  getAllDrafts: vi.fn().mockResolvedValue([]),
  getDraft: vi.fn().mockResolvedValue(undefined),
  putDraft: vi.fn().mockResolvedValue(undefined),
  deleteDraft: vi.fn().mockResolvedValue(undefined),
  markDraftConflicted: vi.fn().mockResolvedValue(false),
  subscribeDraftChanges: vi.fn(() => () => {}),
}))

vi.mock('../../src/utils/tabSync', () => ({
  broadcastMessage: vi.fn(),
}))

const meta = (date: string, version = '1', id = `file-${date}`): DriveFileMeta => ({
  id,
  name: `diary-${date}.txt`,
  version,
})

const entryObj = (date: string, content?: string): DiaryEntry => ({ date, content: content ?? `Entry for ${date}` })

const todayStr = (): string => {
  const date = new Date()
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

beforeEach(() => {
  vi.clearAllMocks()
})

function renderUseDiary(opts: { email?: string | null; authStatus?: 'initializing' | 'signedOut' | 'signedIn' } = {}) {
  const onExpired = vi.fn()
  const onEntriesEvicted = vi.fn()
  return {
    ...renderHook(({ authStatus, email }) => useDiary(authStatus, email, onExpired, onEntriesEvicted), {
      initialProps: {
        authStatus: opts.authStatus ?? 'signedIn' as const,
        email: opts.email ?? 'user@example.com',
      },
    }),
    onExpired,
    onEntriesEvicted,
  }
}

describe('useDiary initial load parallelization', () => {
  it('removes the signed-out session marker and preserves hashed owners for legacy data', async () => {
    localStorage.clear()
    localStorage.setItem('linger_session_user', 'User@example.com')
    localStorage.setItem('linger_local_entry_2026-05-01', 'old mirror')
    localStorage.setItem('linger_pending_sync_queue', '[]')
    localStorage.setItem('linger_legacy_queue_owner', 'other@example.com')

    renderUseDiary({ authStatus: 'signedOut' })

    await waitFor(() => expect(localStorage.getItem('linger_session_user')).toBeNull())
    const mirrorOwner = localStorage.getItem('linger_local_mirror_legacy_owner')
    const queueOwner = localStorage.getItem('linger_legacy_queue_owner')
    expect(mirrorOwner).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(queueOwner).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(mirrorOwner).not.toBe(queueOwner)
    expect(localStorage.getItem('linger_local_entry_2026-05-01')).toBe('old mirror')
    expect(localStorage.getItem('linger_pending_sync_queue')).toBe('[]')
  })

  it('discards an expired pending save when the Google sub changes, even if the email stays the same', async () => {
    localStorage.clear()
    const onExpired = vi.fn()
    const hook = renderHook(({ googleSub }) => useDiary('signedIn', 'same@example.com', onExpired, undefined, undefined, googleSub), {
      initialProps: { googleSub: 'account-a' },
    })
    await waitFor(() => expect(hook.result.current.freshListLoaded).toBe(true))
    vi.mocked(driveEntries.saveEntry).mockRejectedValueOnce(new driveEntries.TokenExpiredError())
    await act(async () => {
      await expect(hook.result.current.save('2026-05-01', 'private edit', null)).rejects.toBeInstanceOf(driveEntries.TokenExpiredError)
    })
    expect(onExpired).toHaveBeenCalledOnce()
    await act(async () => hook.rerender({ googleSub: 'account-b' }))
    await waitFor(() => expect(hook.result.current.freshListLoaded).toBe(true))
    await expect(hook.result.current.retryPendingSave()).resolves.toBeNull()
    expect(draftStorage.getAllDrafts).toHaveBeenCalledWith('same@example.com')
    expect(driveEntries.saveEntry).toHaveBeenCalledOnce()
  })

  it('calls listEntries and getEntryByDate(today) in parallel', async () => {
    const today = todayStr()
    const todayMeta = meta(today)
    const todayContent = entryObj(today, 'Today diary')

    let listResolves: (files: DriveFileMeta[]) => void
    let contentResolves: (result: LoadedDiaryEntry | null) => void

    vi.mocked(driveEntries.listEntries).mockImplementationOnce(() =>
      new Promise(r => { listResolves = r }),
    )
    vi.mocked(driveEntries.getEntryByDate).mockImplementationOnce(() =>
      new Promise(r => { contentResolves = r }),
    )

    const { result } = renderUseDiary()

    await waitFor(() => expect(result.current.loading).toBe(true))

    // Both should have been called before either resolves
    expect(driveEntries.listEntries).toHaveBeenCalledOnce()
    expect(driveEntries.getEntryByDate).toHaveBeenCalledWith(today, undefined, undefined, expect.any(AbortSignal), 'high')

    // Resolve both
    await act(async () => {
      contentResolves!({ entry: todayContent, meta: todayMeta })
      listResolves!([todayMeta])
    })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.dates).toContain(today)
  })

  it('merges pre-fetched content into cache after listEntries reconciles', async () => {
    const today = todayStr()
    const todayMeta = meta(today)
    const todayContent = entryObj(today, 'Pre-fetched today')
    const yesterdayMeta = meta('2026-08-19')

    vi.mocked(driveEntries.listEntries).mockResolvedValueOnce([todayMeta, yesterdayMeta])
    vi.mocked(driveEntries.getEntryByDate).mockResolvedValueOnce({ entry: todayContent, meta: todayMeta })

    const { result } = renderUseDiary()

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(result.current.dates).toContain(today)
    expect(result.current.dates).toContain('2026-08-19')

    // A fast list can supply the file ID before the shared read starts.
    expect(driveEntries.getEntryByDate).toHaveBeenCalledWith(today, undefined, todayMeta.id, expect.any(AbortSignal), 'high')
  })

  it('does not re-fetch today via background prefetch (already pre-fetched)', async () => {
    const today = todayStr()
    const files: DriveFileMeta[] = [
      meta(today),
      meta('2026-08-19'),
      meta('2026-08-18'),
      meta('2026-08-17'),
    ]

    vi.mocked(driveEntries.listEntries).mockResolvedValueOnce(files)
    // Pre-fetch for today
    vi.mocked(driveEntries.getEntryByDate).mockResolvedValueOnce({
      entry: entryObj(today),
      meta: meta(today),
    })

    const { result } = renderUseDiary()

    await waitFor(() => expect(result.current.loading).toBe(false))

    // Today is excluded from background prefetch, so only the parallel
    // pre-fetch should have called getEntryByDate for today.
    // The background queue fetches 19 and 18 (concurrency=2).
    await waitFor(() => {
      expect(driveEntries.getEntryByDate).toHaveBeenCalled()
    })

    // Today should only appear once in getEntryByDate calls
    const todayCalls = vi.mocked(driveEntries.getEntryByDate).mock.calls
      .filter(([date]) => date === today)
    expect(todayCalls).toHaveLength(1)

    // Background prefetches for 19 and 18 should also have run with low priority
    await new Promise(r => setTimeout(r, 500))
    const allCalls = vi.mocked(driveEntries.getEntryByDate).mock.calls
    const dates = allCalls.map(([d]) => d)
    expect(dates).toContain('2026-08-19')
    expect(dates).toContain('2026-08-18')
    expect(todayCalls[0]?.[4]).toBe('high')
    const bgCalls = allCalls.filter(([d]) => d === '2026-08-19' || d === '2026-08-18')
    expect(bgCalls.every(([, , , , priority]) => priority === 'low')).toBe(true)
  })

  it('hydrates from IDB first, then syncs with Drive', async () => {
    const idbEntry = { date: '2026-08-19', meta: meta('2026-08-19'), content: entryObj('2026-08-19', 'From IDB') }

    let idbResolves: (entries: typeof idbEntry[]) => void

    vi.mocked(diaryCache.getAllCached).mockImplementationOnce(() =>
      new Promise(r => { idbResolves = r }),
    )
    vi.mocked(driveEntries.listEntries).mockResolvedValueOnce([meta('2026-08-19'), meta('2026-08-20')])
    vi.mocked(driveEntries.getEntryByDate).mockResolvedValue(null)

    const { result } = renderUseDiary()

    // Before IDB resolves, loading should be true
    expect(result.current.loading).toBe(true)

    // Resolve IDB — loading should become false (IDB hydrated)
    await act(async () => {
      idbResolves!([idbEntry])
    })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.dates).toContain('2026-08-19')

    // Drive sync then adds more entries
    await waitFor(() => expect(result.current.dates).toContain('2026-08-20'))
  })
})


describe('useDiary pending save after session expiry', () => {
  it('returns null when there is no pending save', async () => {
    const { result } = renderUseDiary()
    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
    await expect(result.current.retryPendingSave()).resolves.toBeNull()
  })

  it('replays the original content once after reauthentication', async () => {
    const { result, onExpired } = renderUseDiary()
    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
    vi.mocked(driveEntries.saveEntry).mockRejectedValueOnce(new driveEntries.TokenExpiredError())
    await act(async () => {
      await expect(result.current.save('2026-05-01', 'my diary text', null)).rejects.toBeInstanceOf(driveEntries.TokenExpiredError)
    })
    expect(onExpired).toHaveBeenCalled()

    vi.mocked(driveEntries.saveEntry).mockResolvedValueOnce(meta('2026-05-01'))
    await act(async () => {
      const saved = await result.current.retryPendingSave()
      expect(saved?.entry.content).toBe('my diary text')
    })
    expect(driveEntries.saveEntry).toHaveBeenCalledTimes(2)
    expect(vi.mocked(driveEntries.saveEntry).mock.calls[1][1]).toMatchObject({ date: '2026-05-01', content: 'my diary text' })
    await expect(result.current.retryPendingSave()).resolves.toBeNull()
    expect(driveEntries.saveEntry).toHaveBeenCalledTimes(2)
  })
})

describe('useDiary search ranking', () => {
  it('ranks an older high-relevance entry above a newer single-mention entry', async () => {
    const cachedEntries = [
      {
        date: '2026-08-19',
        meta: meta('2026-08-19'),
        content: entryObj('2026-08-19', '今日は少しコーヒーを飲んだ。'),
      },
      {
        date: '2024-01-10',
        meta: meta('2024-01-10'),
        content: entryObj('2024-01-10', 'コーヒーの豆を買った。コーヒーを淹れるのが楽しい。美味しいコーヒーだった。'),
      },
    ]
    vi.mocked(diaryCache.getAllCached).mockResolvedValueOnce(cachedEntries)
    vi.mocked(driveEntries.listEntries).mockResolvedValueOnce([meta('2026-08-19'), meta('2024-01-10')])

    const { result } = renderUseDiary()
    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))

    const res = await result.current.search('コーヒー')
    expect(res.results.map(r => r.date)).toEqual(['2024-01-10', '2026-08-19'])
  })

  it('caps in-memory content via LRU and decrypts evicted entries from IndexedDB on demand', async () => {
    const cachedEntries = Array.from({ length: 20 }, (_, i) => {
      const date = `2024-01-${String(i + 1).padStart(2, '0')}`
      return {
        date,
        meta: meta(date),
        content: entryObj(date, `entry ${date}`),
      }
    })
    vi.mocked(diaryCache.getAllCached).mockResolvedValueOnce(cachedEntries)
    vi.mocked(diaryCache.getCached).mockImplementation(async (date: string) =>
      cachedEntries.find(e => e.date === date) ?? null,
    )
    vi.mocked(driveEntries.listEntries).mockResolvedValueOnce(cachedEntries.map(e => e.meta))

    const { result } = renderUseDiary()
    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
    expect(result.current.dates.length).toBe(20)

    // Oldest entry (2024-01-01) was evicted from the 16-entry RAM LRU;
    // reading it should decrypt from IndexedDB without hitting Drive.
    const loaded = await result.current.getContent('2024-01-01')
    expect(loaded?.entry.content).toBe('entry 2024-01-01')
    expect(diaryCache.getCached).toHaveBeenCalledWith('2024-01-01')
    expect(vi.mocked(driveEntries.getEntryByDate).mock.calls.some(([date]) => date === '2024-01-01')).toBe(false)
  })

  it('resumes draft retry polling when coming back online after an offline poll exit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    let drafts: import('../../src/lib/diaryCache').DraftEntry[] = [{
      owner: 'user@example.com',
      date: '2024-02-01',
      content: 'offline edit',
      recoveryOnly: false,
      baseVersion: null,
      baseContent: null,
      savedAt: 1,
    }]
    vi.mocked(assignDraftOperation).mockImplementationOnce(async (draft, operationId) => {
      if (draft !== drafts[0]) return false
      drafts = [{ ...drafts[0], operationId }]
      return true
    })
    vi.mocked(draftStorage.getAllDrafts).mockImplementation(async () => drafts)
    vi.mocked(draftStorage.getDraft).mockImplementation(async (date) => drafts.find(d => d.date === date))
    vi.mocked(driveEntries.saveEntry)
      .mockRejectedValueOnce(new driveEntries.DriveHttpError(503, 'Service Unavailable'))
      .mockImplementationOnce(async (date) => {
        drafts = []
        return meta(date, '2')
      })

    try {
      const { result, unmount } = renderUseDiary()
      await waitFor(() => expect(result.current.freshListLoaded).toBe(true))

      // Initial poll runs while offline and exits without scheduling another timer.
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      expect(driveEntries.saveEntry).not.toHaveBeenCalled()

      // Coming back online triggers an immediate replay (which hits 503) and must
      // also reschedule the 5s retry poll so the next attempt succeeds.
      onLineSpy.mockReturnValue(true)
      await act(async () => { window.dispatchEvent(new Event('online')) })
      await waitFor(() => expect(driveEntries.saveEntry).toHaveBeenCalledTimes(1))

      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      await waitFor(() => expect(driveEntries.saveEntry).toHaveBeenCalledTimes(2))
      expect(assignDraftOperation).toHaveBeenCalledTimes(1)
      const id = vi.mocked(assignDraftOperation).mock.calls[0][1]
      expect(id).toBeTruthy()
      for (const [, , options] of vi.mocked(driveEntries.saveEntry).mock.calls) {
        expect(options).toMatchObject({ operationId: id })
      }
      unmount()
    } finally {
      onLineSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('clears linger_session_user on signedOut when authEvent holds a matching hashed account token and clearSharedData is true', async () => {
    localStorage.clear()
    setActiveAccount('sub:account-a', false, 'user@example.com')
    announceAccount('sub:account-a')
    localStorage.setItem('linger_session_user', 'user@example.com')

    const { rerender, unmount } = renderHook(
      ({ status }: { status: 'signedIn' | 'signedOut' }) =>
        useDiary(status, 'user@example.com', vi.fn(), undefined, undefined, 'account-a'),
      { initialProps: { status: 'signedIn' } },
    )

    await waitFor(() => expect(localStorage.getItem('linger_session_user')).toMatch(/^sha256:[0-9a-f]{64}$/))

    act(() => {
      setActiveAccount(null, true)
      rerender({ status: 'signedOut' })
    })

    await waitFor(() => expect(localStorage.getItem('linger_session_user')).toBeNull())
    unmount()
    setActiveAccount(null)
  })

  it('clears linger_session_user when account: null arrives after already transitioning to signedOut', async () => {
    localStorage.clear()
    setActiveAccount('sub:account-a', false, 'user@example.com')
    announceAccount('sub:account-a')

    const { rerender, unmount } = renderHook(
      ({ status }: { status: 'signedIn' | 'signedOut' }) =>
        useDiary(status, 'user@example.com', vi.fn(), undefined, undefined, 'account-a'),
      { initialProps: { status: 'signedIn' } },
    )

    await waitFor(() => expect(localStorage.getItem('linger_session_user')).toMatch(/^sha256:[0-9a-f]{64}$/))

    // Simulate VAULT_LOCKED invalidating the sibling tab before /auth/logout clears AUTH_EVENT_KEY.
    act(() => {
      invalidateAccount()
      rerender({ status: 'signedOut' })
    })
    await act(async () => {})
    expect(localStorage.getItem('linger_session_user')).toMatch(/^sha256:[0-9a-f]{64}$/)

    act(() => {
      localStorage.setItem(AUTH_EVENT_KEY, JSON.stringify({ id: 'logout-evt', account: null, persisted: true }))
      invalidateAccount()
    })

    await waitFor(() => expect(localStorage.getItem('linger_session_user')).toBeNull())
    unmount()
    setActiveAccount(null)
  })
})

describe('search cache consistency', () => {
  it.each(['late response', 'new revision', 'replacement file', 'same revision'])('handles %s', async scenario => {
    const date = '2020-04-01'
    const late = scenario === 'late response'
    const matches = scenario === 'same revision'
    const original = meta(date)
    const latest = matches ? original : scenario === 'replacement file' ? meta(date, '1', 'replacement') : meta(date, '2')
    const fresh = { entry: entryObj(date, 'new'), meta: latest }
    const hit = late ? { entry: entryObj(date, 'old'), meta: original } : fresh
    vi.mocked(driveEntries.listEntries).mockResolvedValueOnce([original])
    const { result } = renderUseDiary()
    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
    vi.mocked(driveEntries.searchEntries).mockResolvedValueOnce([hit.meta])
    let finish!: () => void
    vi.mocked(driveEntries.getEntryByDate).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(hit)
    }))
    const pending = result.current.search(hit.entry.content)
    await waitFor(() => expect(finish).toBeDefined())
    if (late) {
      vi.mocked(driveEntries.getEntryByDate).mockResolvedValueOnce(fresh)
      await act(async () => { expect(await result.current.getContent(date, { forceNetwork: true })).toEqual(fresh) })
    }
    await act(async () => { finish(); await pending })
    const fetch = vi.mocked(driveEntries.getEntryByDate)
    fetch.mockClear()
    if (!late && !matches) fetch.mockResolvedValueOnce(fresh)
    await act(async () => { expect(await result.current.getContent(date)).toEqual(fresh) })
    expect(fetch).toHaveBeenCalledTimes(late || matches ? 0 : 1)
  })
})

describe('useDiary incremental draft status updates', () => {
  it('updates localDraftDates and conflictedDates from typed events without re-reading all drafts', async () => {
    let listener: ((event?: unknown) => void) | undefined
    const subSpy = vi.mocked(draftStorage.subscribeDraftChanges).mockImplementation(cb => {
      listener = cb as (event?: unknown) => void
      return () => {
        if (listener === cb) listener = undefined
      }
    })
    try {
      vi.mocked(draftStorage.getAllDrafts).mockClear().mockResolvedValue([])
      const { result } = renderUseDiary()
      await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
      await waitFor(() => expect(draftStorage.getAllDrafts).toHaveBeenCalled())
      expect(listener).toBeDefined()
      const callsBefore = vi.mocked(draftStorage.getAllDrafts).mock.calls.length

      act(() => {
        listener?.({
          kind: 'put',
          draft: {
            owner: 'user@example.com',
            date: '2026-06-01',
            content: 'local only',
            baseVersion: null,
            baseContent: null,
            savedAt: 1,
            recoveryOnly: true,
          },
        })
      })
      expect(result.current.localDraftDates).toEqual(['2026-06-01'])
      expect(result.current.conflictedDates).toEqual([])
      expect(draftStorage.getAllDrafts).toHaveBeenCalledTimes(callsBefore)

      act(() => {
        listener?.({
          kind: 'put',
          draft: {
            owner: 'user@example.com',
            date: '2026-06-01',
            content: 'conflicted',
            baseVersion: '1',
            baseContent: 'old',
            savedAt: 2,
            conflicted: true,
          },
        })
      })
      expect(result.current.localDraftDates).toEqual([])
      expect(result.current.conflictedDates).toEqual(['2026-06-01'])

      act(() => {
        listener?.({ kind: 'delete', date: '2026-06-01', owner: 'user@example.com' })
      })
      expect(result.current.localDraftDates).toEqual([])
      expect(result.current.conflictedDates).toEqual([])
      expect(draftStorage.getAllDrafts).toHaveBeenCalledTimes(callsBefore)
    } finally {
      subSpy.mockImplementation(() => () => {})
    }
  })
})
