import { renderHook, act, waitFor } from '@testing-library/react'
import * as fc from 'fast-check'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { DiaryEntry, DriveRevisionMeta } from '../../src/types'
import { TokenExpiredError } from '../../src/api/driveEntries'
import { pbtParams } from './_helpers/pbt'

const { mockListRevisions, mockGetRevisionContent } = vi.hoisted(() => ({
  mockListRevisions: vi.fn<(fileId: string) => Promise<DriveRevisionMeta[]>>(),
  mockGetRevisionContent: vi.fn<(fileId: string, revisionId: string, options?: { signal?: AbortSignal; priority?: RequestPriority }) => Promise<DiaryEntry>>(),
}))

vi.mock('../../src/api/driveRevisions', () => ({
  listRevisions: mockListRevisions,
  getRevisionContent: mockGetRevisionContent,
  TokenExpiredError,
}))

// Stub out the dynamic 'diff' import used in buildDiffSegments
vi.mock('diff', () => ({
  diffWords: (_prev: string, current: string) => [{ value: current, added: false, removed: false }],
}))

import { useRevisions } from '../../src/hooks/useRevisions'

function makeRevision(id: string, modifiedTime = '2026-05-01T10:00:00Z'): DriveRevisionMeta {
  return { id, modifiedTime }
}

function makeEntry(id: string): DiaryEntry {
  return { date: '2026-05-01', content: `content-${id}` }
}

const BASE_PARAMS = {
  fileId: 'file-1',
  date: '2026-05-01',
  baseVersion: null,
  text: 'current text',
  savedText: 'saved text',
  isDirty: false,
  autoSave: true,
  onSave: vi.fn(),
  onRestored: vi.fn(),
  onExpired: vi.fn(),
}

beforeEach(() => {
  mockListRevisions.mockReset()
  mockGetRevisionContent.mockReset()
  BASE_PARAMS.onSave.mockReset()
  BASE_PARAMS.onRestored.mockReset()
  BASE_PARAMS.onExpired.mockReset()
})

describe('useRevisions', () => {
  it('loads the revision list and auto-selects the most recent', async () => {
    mockListRevisions.mockResolvedValueOnce([
      makeRevision('rev-2'),
      makeRevision('rev-1'),
    ])
    // getRevisionContent resolves for all calls (prefetch + selection)
    mockGetRevisionContent.mockResolvedValue(makeEntry('rev-2'))

    const { result } = renderHook(() => useRevisions(BASE_PARAMS))

    expect(result.current.listLoading).toBe(true)

    await waitFor(() => expect(result.current.listLoading).toBe(false))

    expect(result.current.revisions).toHaveLength(2)
    expect(result.current.selectedId).toBe('rev-2')
    expect(mockListRevisions).toHaveBeenCalledWith('file-1')
  })

  it('calls onExpired and stops when listRevisions returns 401', async () => {
    mockListRevisions.mockRejectedValueOnce(new TokenExpiredError())

    const onExpired = vi.fn()
    const { result } = renderHook(() =>
      useRevisions({ ...BASE_PARAMS, onExpired }),
    )

    await waitFor(() => expect(result.current.listLoading).toBe(false))

    expect(onExpired).toHaveBeenCalledOnce()
    expect(result.current.listError).toBeNull()
  })

  it('sets listError when listRevisions fails with a non-auth error', async () => {
    mockListRevisions.mockRejectedValueOnce(new Error('network'))

    const { result } = renderHook(() => useRevisions(BASE_PARAMS))

    await waitFor(() => expect(result.current.listLoading).toBe(false))

    expect(result.current.listError).toBeTruthy()
    expect(BASE_PARAMS.onExpired).not.toHaveBeenCalled()
  })

  it('selectRevision changes selectedId and loads that revision\'s preview', async () => {
    mockListRevisions.mockResolvedValueOnce([
      makeRevision('rev-2'),
      makeRevision('rev-1'),
    ])
    // Each call returns content specific to the revision ID so the assertion
    // distinguishes which revision actually loaded.
    mockGetRevisionContent.mockImplementation((_, id) => Promise.resolve(makeEntry(id)))

    const { result } = renderHook(() => useRevisions(BASE_PARAMS))
    await waitFor(() => expect(result.current.listLoading).toBe(false))
    // Auto-selects rev-2 first — wait for its preview to avoid race
    await waitFor(() => expect(result.current.previewContent).toBe('content-rev-2'))

    act(() => result.current.selectRevision('rev-1'))

    expect(result.current.selectedId).toBe('rev-1')
    await waitFor(() => expect(result.current.previewContent).toBe('content-rev-1'))
  })

  it('requests selected preview with high priority and prefetched revisions with low priority', async () => {
    mockListRevisions.mockResolvedValueOnce([
      makeRevision('rev-3'),
      makeRevision('rev-2'),
      makeRevision('rev-1'),
    ])
    const resolvers: Array<{ id: string; resolve: (entry: DiaryEntry) => void }> = []
    mockGetRevisionContent.mockImplementation((_, id) => new Promise(resolve => {
      resolvers.push({ id, resolve })
    }))

    const { result } = renderHook(() => useRevisions(BASE_PARAMS))
    await waitFor(() => {
      const calls = mockGetRevisionContent.mock.calls
      expect(calls.some(([, id, opts]) => id === 'rev-3' && opts?.priority === 'high')).toBe(true)
      expect(calls.some(([, id, opts]) => id === 'rev-1' && opts?.priority === 'low')).toBe(true)
    })

    await act(async () => {
      resolvers.forEach(({ id, resolve }) => resolve(makeEntry(id)))
    })
    await waitFor(() => expect(result.current.previewContent).toBe('content-rev-3'))
  })

  it('does not update state after unmount during list load (cancelled guard)', async () => {
    let resolveList!: (revs: DriveRevisionMeta[]) => void
    mockListRevisions.mockImplementation(
      () => new Promise<DriveRevisionMeta[]>(r => { resolveList = r }),
    )

    const { result, unmount } = renderHook(() => useRevisions(BASE_PARAMS))
    expect(result.current.listLoading).toBe(true)

    unmount()

    // Resolving after unmount must not throw or update state
    await expect(
      new Promise<void>((resolve, reject) => {
        const origError = console.error.bind(console)
        vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
          if (String(args[0]).includes('unmounted')) reject(new Error('state update after unmount'))
          else origError(...args)
        })
        act(() => resolveList([makeRevision('rev-1')]))
        setTimeout(() => {
          vi.mocked(console.error).mockRestore()
          resolve()
        }, 20)
      }),
    ).resolves.toBeUndefined()
  })

  it('aborts a stale preview load when a newer revision is selected first', async () => {
    mockListRevisions.mockResolvedValueOnce([
      makeRevision('rev-2'),
      makeRevision('rev-1'),
    ])

    // Queue of resolvers per revision ID. Each call to getRevisionContent
    // produces its own pending promise so we control resolution order.
    type Resolver = (v: DiaryEntry) => void
    const resolvers: Map<string, Resolver[]> = new Map()

    mockGetRevisionContent.mockImplementation((_, id: string) => {
      return new Promise<DiaryEntry>(resolve => {
        const list = resolvers.get(id) ?? []
        list.push(resolve)
        resolvers.set(id, list)
      })
    })

    const { result } = renderHook(() => useRevisions(BASE_PARAMS))
    await waitFor(() => expect(result.current.listLoading).toBe(false))
    // Hook auto-selected rev-2 and is loading its preview + rev-1 for diff

    // Select rev-1 before rev-2's load completes → aborts rev-2's AbortController
    act(() => result.current.selectRevision('rev-1'))

    // Resolve the last rev-1 promise (the one from the rev-1 selection effect;
    // earlier calls are for the diff-prev load from rev-2's effect)
    const rev1List = resolvers.get('rev-1') ?? []
    expect(rev1List.length).toBeGreaterThanOrEqual(1)
    act(() => rev1List[rev1List.length - 1](makeEntry('rev-1')))

    await waitFor(() => expect(result.current.previewContent).toBe('content-rev-1'))

    // Resolve ALL stale rev-2 pending promises — every one must be ignored
    const rev2List = resolvers.get('rev-2') ?? []
    act(() => rev2List.forEach(resolve => resolve(makeEntry('rev-2'))))

    await new Promise(r => setTimeout(r, 20))
    expect(result.current.previewContent).toBe('content-rev-1')
  })

  it('restore() calls onSave with preview content and fires onRestored on success', async () => {
    mockListRevisions.mockResolvedValueOnce([makeRevision('rev-1')])
    mockGetRevisionContent.mockImplementation((_, id) => Promise.resolve(makeEntry(id)))

    const onSave = vi.fn<typeof BASE_PARAMS.onSave>().mockResolvedValue({
      entry: { date: '2026-05-01', content: 'content-rev-1' },
      meta: { id: 'file-1', name: 'diary-2026-05-01.txt', version: '2' },
    })
    const onRestored = vi.fn()

    const { result } = renderHook(() =>
      useRevisions({ ...BASE_PARAMS, onSave, onRestored }),
    )
    await waitFor(() => expect(result.current.previewContent).toBe('content-rev-1'))

    await act(async () => { await result.current.restore() })

    expect(onSave).toHaveBeenCalledWith(
      '2026-05-01',
      'content-rev-1',
      null,    // baseVersion
      undefined,
      'saved text', // savedText passed as baseContent
      { baseFileId: 'file-1', skipDraftCheckpoint: true },
    )
    expect(onRestored).toHaveBeenCalledOnce()
    expect(result.current.restoreError).toBeNull()
  })

  it('restore() sets restoreConflict message when save throws EntryConflictError', async () => {
    mockListRevisions.mockResolvedValueOnce([makeRevision('rev-1')])
    mockGetRevisionContent.mockImplementation((_, id) => Promise.resolve(makeEntry(id)))

    const { EntryConflictError } = await import('../../src/hooks/useDiary')
    const onSave = vi.fn().mockRejectedValue(new EntryConflictError(null))

    const { result } = renderHook(() =>
      useRevisions({ ...BASE_PARAMS, onSave }),
    )
    await waitFor(() => expect(result.current.previewContent).toBe('content-rev-1'))

    await act(async () => { await result.current.restore() })

    expect(result.current.restoreError).toBeTruthy()
    expect(result.current.restoring).toBe(false)
    expect(BASE_PARAMS.onRestored).not.toHaveBeenCalled()
  })

  it('sets previewError and does not call onExpired when preview load fails with a generic error', async () => {
    mockListRevisions.mockResolvedValueOnce([makeRevision('rev-1')])
    // prefetch + selection both fail
    mockGetRevisionContent.mockRejectedValue(new Error('network'))

    const { result } = renderHook(() => useRevisions(BASE_PARAMS))
    await waitFor(() => expect(result.current.listLoading).toBe(false))

    await waitFor(() => expect(result.current.previewError).toBeTruthy())
    expect(BASE_PARAMS.onExpired).not.toHaveBeenCalled()
  })

  it('calls onExpired and clears loading when preview load returns 401', async () => {
    mockListRevisions.mockResolvedValueOnce([makeRevision('rev-1')])
    // prefetch and selection both hit 401 — the selection effect fires onExpired
    mockGetRevisionContent.mockRejectedValue(new TokenExpiredError())

    const onExpired = vi.fn()
    const { result } = renderHook(() => useRevisions({ ...BASE_PARAMS, onExpired }))
    await waitFor(() => expect(result.current.listLoading).toBe(false))

    await waitFor(() => expect(onExpired).toHaveBeenCalled())
    expect(result.current.previewError).toBeNull()
  })

  it('shows the unsaved entry in auto-save mode only when showUnsavedInAutoSave is true', async () => {
    mockListRevisions.mockResolvedValue([makeRevision('rev-1')])
    mockGetRevisionContent.mockResolvedValue(makeEntry('rev-1'))

    const { result, rerender } = renderHook(
      ({ showUnsavedInAutoSave }) => useRevisions({ ...BASE_PARAMS, isDirty: true, autoSave: true, showUnsavedInAutoSave }),
      { initialProps: { showUnsavedInAutoSave: false } },
    )
    await waitFor(() => expect(result.current.listLoading).toBe(false))
    expect(result.current.showUnsavedEntry).toBe(false)
    expect(result.current.selectedId).toBe('rev-1')

    rerender({ showUnsavedInAutoSave: true })
    await waitFor(() => expect(result.current.selectedId).toBe('__unsaved__'))
    expect(result.current.showUnsavedEntry).toBe(true)
  })

  it('does not let a stale failed previous-revision load wipe the active diff', async () => {
    mockListRevisions.mockResolvedValueOnce([
      makeRevision('rev-3'),
      makeRevision('rev-2'),
      makeRevision('rev-1'),
    ])
    let rejectStalePrev!: (reason?: unknown) => void
    const stalePrevPromise = new Promise<DiaryEntry>((_, reject) => {
      rejectStalePrev = reject
    })
    let firstRev2HighCall = true
    mockGetRevisionContent.mockImplementation((_, id, options) => {
      if (options?.priority === 'low') return new Promise<DiaryEntry>(() => {})
      if (id === 'rev-2' && firstRev2HighCall) {
        firstRev2HighCall = false
        return stalePrevPromise
      }
      return Promise.resolve(makeEntry(id))
    })

    const { result } = renderHook(() => useRevisions(BASE_PARAMS))
    await waitFor(() => expect(result.current.selectedId).toBe('rev-3'))
    await waitFor(() => expect(result.current.previewContent).toBe('content-rev-3'))

    act(() => result.current.selectRevision('rev-2'))
    await waitFor(() => expect(result.current.diffSegments).toEqual([{ value: 'content-rev-2', kind: 'plain' }]))

    // Stale prevPromise for rev-3 fails after rev-2's diff is already rendered.
    await act(async () => {
      rejectStalePrev(new Error('late prev failure'))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(result.current.selectedId).toBe('rev-2')
    expect(result.current.previewContent).toBe('content-rev-2')
    expect(result.current.diffSegments).toEqual([{ value: 'content-rev-2', kind: 'plain' }])
  })

  it('preserves active preview and diff across arbitrary out-of-order revision switches', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom('rev-3', 'rev-2', 'rev-1'), { minLength: 2, maxLength: 6 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
        async (switches, prevShouldFail) => {
          mockListRevisions.mockReset()
          mockGetRevisionContent.mockReset()
          mockListRevisions.mockResolvedValueOnce([
            makeRevision('rev-3'),
            makeRevision('rev-2'),
            makeRevision('rev-1'),
          ])

          const pending: Array<() => void> = []
          let callIdx = 0
          mockGetRevisionContent.mockImplementation((_, id, options) => {
            if (options?.priority === 'low') return new Promise<DiaryEntry>(() => {})
            const shouldFail = prevShouldFail[callIdx++ % prevShouldFail.length] && id !== switches[switches.length - 1]
            return new Promise<DiaryEntry>((resolve, reject) => {
              pending.push(() => {
                if (shouldFail) reject(new Error('transient'))
                else resolve(makeEntry(id))
              })
            })
          })

          const { result, unmount } = renderHook(() => useRevisions(BASE_PARAMS))
          await waitFor(() => expect(result.current.listLoading).toBe(false))

          for (const target of switches) {
            act(() => result.current.selectRevision(target))
          }

          const finalTarget = switches[switches.length - 1]
          await act(async () => {
            // Drain requests in reverse (worst-case out-of-order) order.
            while (pending.length > 0) {
              const settle = pending.pop()!
              settle()
              await Promise.resolve()
            }
          })

          await waitFor(() => expect(result.current.previewLoading).toBe(false))
          expect(result.current.selectedId).toBe(finalTarget)
          expect(result.current.previewContent).toBe(`content-${finalTarget}`)
          unmount()
        },
      ),
      pbtParams(20, { numRuns: 20 }),
    )
  }, 15_000)
})
