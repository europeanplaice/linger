import { cleanup, renderHook } from '@testing-library/react'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { shouldWarmEntryWrite, useWriteWarmup, type WriteWarmupEligibility } from '../../src/hooks/useWriteWarmup'
import { pbtParams } from './_helpers/pbt'

interface StepState extends WriteWarmupEligibility {
  autoSave: boolean
  isComposing: boolean
  isDirty: boolean
  date: string
  fileId: string | null
}

const dateArb = fc.constantFrom('2026-12-18', '2026-12-19', '2026-12-20')
const fileIdArb = fc.constantFrom<string | null>(null, 'file-abc-123456', 'file-xyz-987654')

const stateArb: fc.Arbitrary<StepState> = fc.record({
  demoMode: fc.boolean(),
  localMode: fc.boolean(),
  isSignedIn: fc.boolean(),
  isOnline: fc.boolean(),
  loading: fc.boolean(),
  loadFailed: fc.boolean(),
  hasConflict: fc.boolean(),
  editorLockUnavailable: fc.boolean(),
  autoSave: fc.boolean(),
  isComposing: fc.boolean(),
  isDirty: fc.boolean(),
  date: dateArb,
  fileId: fileIdArb,
})

function isActive(state: StepState): boolean {
  return shouldWarmEntryWrite(state) && state.isDirty
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('useWriteWarmup (PBT)', () => {
  it('warms on eligible dirty streaks regardless of autoSave or IME composition and aborts on transitions', async () => {
    await fc.assert(
      fc.property(fc.array(stateArb, { minLength: 1, maxLength: 18 }), states => {
        const calls: Array<{ fileId: string | undefined; signal: AbortSignal; date: string | undefined }> = []
        const prepare = vi.fn(async (fileId?: string, signal?: AbortSignal, date?: string) => {
          calls.push({ fileId, signal: signal!, date })
        })

        let fileIdRef = states[0].fileId
        const { rerender, unmount } = renderHook(
          (props: StepState) => {
            useWriteWarmup({
              demoMode: props.demoMode,
              localMode: props.localMode,
              isSignedIn: props.isSignedIn,
              isOnline: props.isOnline,
              loading: props.loading,
              loadFailed: props.loadFailed,
              hasConflict: props.hasConflict,
              editorLockUnavailable: props.editorLockUnavailable,
              isDirty: props.isDirty,
              date: props.date,
              getFileId: () => fileIdRef,
              prepare,
            })
          },
          { initialProps: states[0] },
        )

        let expectedCount = 0
        let prevActive = isActive(states[0])
        let prevDate = states[0].date
        if (prevActive) {
          expectedCount = 1
          expect(calls).toHaveLength(1)
          expect(calls[0].fileId).toBe(states[0].fileId ?? undefined)
          expect(calls[0].date).toBe(states[0].date)
          expect(calls[0].signal.aborted).toBe(false)
        } else {
          expect(calls).toHaveLength(0)
        }

        for (let i = 1; i < states.length; i++) {
          const next = states[i]
          fileIdRef = next.fileId
          const nextActive = isActive(next)
          const restarted = nextActive && (!prevActive || next.date !== prevDate)
          const stopped = prevActive && (!nextActive || next.date !== prevDate)
          const prevSignal = calls.at(-1)?.signal

          rerender(next)

          if (stopped && prevSignal) {
            expect(prevSignal.aborted).toBe(true)
          }
          if (restarted) {
            expectedCount++
            expect(calls).toHaveLength(expectedCount)
            const latest = calls.at(-1)!
            expect(latest.fileId).toBe(next.fileId ?? undefined)
            expect(latest.date).toBe(next.date)
            expect(latest.signal.aborted).toBe(false)
          } else {
            // Staying active on the same date (even when autoSave/isComposing/fileId toggles)
            // must not fire duplicate prepareEntryWrite calls.
            expect(calls).toHaveLength(expectedCount)
            if (nextActive && prevSignal) {
              expect(prevSignal.aborted).toBe(false)
            }
          }

          prevActive = nextActive
          prevDate = next.date
        }

        const finalSignal = calls.at(-1)?.signal
        unmount()
        if (prevActive && finalSignal) {
          expect(finalSignal.aborted).toBe(true)
        }
      }),
      pbtParams(60),
    )
  })

  it('always warms in manual-save mode and during IME composition when otherwise eligible', () => {
    const prepare = vi.fn(async () => {})
    const { unmount } = renderHook(() => {
      useWriteWarmup({
        demoMode: false,
        localMode: false,
        isSignedIn: true,
        isOnline: true,
        loading: false,
        loadFailed: false,
        hasConflict: false,
        editorLockUnavailable: false,
        isDirty: true,
        date: '2026-12-19',
        getFileId: () => null,
        prepare,
      })
    })
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(prepare).toHaveBeenCalledWith(undefined, expect.any(AbortSignal), '2026-12-19')
    unmount()
  })
})
