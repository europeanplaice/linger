import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  DRIVE_KEEPALIVE_MAX_BYTES,
  matchesDraftCas,
  resolveDriveSyncBadgeState,
  driveBadgeForFrame,
  shouldUseKeepaliveForSave,
  shouldWarnBeforeUnload,
} from '../../src/lib/localFirstSave'
import { diaryTextArb, pbtParams } from './_helpers/pbt'

interface Draft {
  content: string
  savedAt: number
  recoveryOnly: boolean
  conflicted: boolean
}

type InFlight =
  | { kind: 'idle' }
  | { kind: 'acquiringLock'; content: string; savedAt: number }
  | { kind: 'patchingDrive'; content: string; savedAt: number; keepalive: boolean }

interface ModelState {
  idb: Draft | null
  drive: string
  driveVer: number
  inFlight: InFlight
  tabOpen: boolean
  committedContent: string | null
  nextSavedAt: number
}

type Action =
  | { type: 'commitLocal'; content: string }
  | { type: 'startAcquire' }
  | { type: 'startPatch' }
  | { type: 'patchCommit' }
  | { type: 'keepaliveCommit' }
  | { type: 'transientFail' }
  | { type: 'permanentFail' }
  | { type: 'tabClose' }
  | { type: 'reopen' }
  | { type: 'replaySuccess' }

function isDurable(s: ModelState): boolean {
  if (s.committedContent === null) return true
  const inIdb = s.idb !== null && s.idb.content === s.committedContent && s.idb.recoveryOnly === false
  const inDrive = s.idb === null && s.drive === s.committedContent
  return inIdb || inDrive
}

function stepModel(s: ModelState, a: Action): ModelState {
  switch (a.type) {
    case 'commitLocal': {
      if (!s.tabOpen) return s
      const savedAt = s.nextSavedAt
      return {
        ...s,
        idb: { content: a.content, savedAt, recoveryOnly: false, conflicted: false },
        committedContent: a.content,
        nextSavedAt: savedAt + 1,
      }
    }
    case 'startAcquire': {
      if (!s.tabOpen || s.inFlight.kind !== 'idle' || !s.idb || s.idb.recoveryOnly || s.idb.conflicted) return s
      return {
        ...s,
        inFlight: { kind: 'acquiringLock', content: s.idb.content, savedAt: s.idb.savedAt },
      }
    }
    case 'startPatch': {
      if (!s.tabOpen || s.inFlight.kind !== 'acquiringLock') return s
      const bytes = new TextEncoder().encode(s.inFlight.content).byteLength
      return {
        ...s,
        inFlight: {
          kind: 'patchingDrive',
          content: s.inFlight.content,
          savedAt: s.inFlight.savedAt,
          keepalive: shouldUseKeepaliveForSave(bytes, true),
        },
      }
    }
    case 'patchCommit': {
      if (!s.tabOpen || s.inFlight.kind !== 'patchingDrive') return s
      const { content, savedAt } = s.inFlight
      const nextIdb = matchesDraftCas(s.idb, content, savedAt) ? null : s.idb
      return {
        ...s,
        drive: content,
        driveVer: s.driveVer + 1,
        idb: nextIdb,
        inFlight: { kind: 'idle' },
      }
    }
    case 'keepaliveCommit': {
      if (s.tabOpen || s.inFlight.kind !== 'patchingDrive' || !s.inFlight.keepalive) return s
      const { content, savedAt } = s.inFlight
      const nextIdb = matchesDraftCas(s.idb, content, savedAt) ? null : s.idb
      return {
        ...s,
        drive: content,
        driveVer: s.driveVer + 1,
        idb: nextIdb,
        inFlight: { kind: 'idle' },
      }
    }
    case 'transientFail':
    case 'permanentFail': {
      if (!s.tabOpen || s.inFlight.kind === 'idle') return s
      return { ...s, inFlight: { kind: 'idle' } }
    }
    case 'tabClose': {
      if (!s.tabOpen) return s
      const nextInFlight: InFlight =
        s.inFlight.kind === 'patchingDrive' && s.inFlight.keepalive ? s.inFlight : { kind: 'idle' }
      return { ...s, tabOpen: false, inFlight: nextInFlight }
    }
    case 'reopen': {
      if (s.tabOpen) return s
      return { ...s, tabOpen: true, inFlight: { kind: 'idle' } }
    }
    case 'replaySuccess': {
      if (!s.tabOpen || s.inFlight.kind !== 'idle' || !s.idb || s.idb.recoveryOnly || s.idb.conflicted) return s
      return {
        ...s,
        drive: s.idb.content,
        driveVer: s.driveVer + 1,
        idb: null,
        inFlight: { kind: 'idle' },
      }
    }
  }
}

describe('local-first save formal model invariants (Lean 4 + Z3 + fast-check)', () => {
  it('preserves durability across arbitrary save, tab-close, keepalive, failure, and replay interleavings', async () => {
    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      diaryTextArb.map(content => ({ type: 'commitLocal' as const, content })),
      fc.constant({ type: 'startAcquire' as const }),
      fc.constant({ type: 'startPatch' as const }),
      fc.constant({ type: 'patchCommit' as const }),
      fc.constant({ type: 'keepaliveCommit' as const }),
      fc.constant({ type: 'transientFail' as const }),
      fc.constant({ type: 'permanentFail' as const }),
      fc.constant({ type: 'tabClose' as const }),
      fc.constant({ type: 'reopen' as const }),
      fc.constant({ type: 'replaySuccess' as const }),
    )

    await fc.assert(
      fc.property(fc.array(actionArb, { minLength: 1, maxLength: 60 }), actions => {
        let state: ModelState = {
          idb: null,
          drive: '',
          driveVer: 1,
          inFlight: { kind: 'idle' },
          tabOpen: true,
          committedContent: null,
          nextSavedAt: 100,
        }
        expect(isDurable(state)).toBe(true)
        for (const action of actions) {
          state = stepModel(state, action)
          expect(isDurable(state)).toBe(true)
        }
      }),
      pbtParams(200),
    )
  })

  it('CAS draft deletion only matches exact (content, savedAt) pairs', async () => {
    await fc.assert(
      fc.property(
        diaryTextArb,
        fc.integer({ min: 1, max: 10_000_000 }),
        diaryTextArb,
        fc.integer({ min: 1, max: 10_000_000 }),
        (c1, t1, c2, t2) => {
          const draft = { content: c1, savedAt: t1 }
          expect(matchesDraftCas(draft, c1, t1)).toBe(true)
          expect(matchesDraftCas(draft, c2, t2)).toBe(c1 === c2 && t1 === t2)
          expect(matchesDraftCas(null, c1, t1)).toBe(false)
          expect(matchesDraftCas(undefined, c1, t1)).toBe(false)
        },
      ),
      pbtParams(200),
    )
  })

  it('enables keepalive iff requested and content UTF-8 bytes <= 60_000', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          diaryTextArb,
          fc.integer({ min: 0, max: 70_000 }).map(n => 'あ'.repeat(Math.floor(n / 3)) + 'a'.repeat(n % 3)),
        ),
        fc.option(fc.boolean(), { nil: undefined }),
        (text, requestedKeepalive) => {
          const bytes = new TextEncoder().encode(text).byteLength
          const expected = Boolean(requestedKeepalive) && bytes <= DRIVE_KEEPALIVE_MAX_BYTES
          expect(shouldUseKeepaliveForSave(bytes, requestedKeepalive)).toBe(expected)
        },
      ),
      pbtParams(200),
    )
  })

  it('resolves Drive badge state without ever reporting synced when Drive is not synced', async () => {
    await fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (localCommitted, driveSyncing, driveSynced, hasConflict, syncFailed, isOnline) => {
          const badge = resolveDriveSyncBadgeState({
            localCommitted,
            driveSyncing,
            driveSynced,
            hasConflict,
            syncFailed,
            isOnline,
          })
          if (hasConflict) expect(badge).toBe('conflict')
          else if (syncFailed && isOnline) expect(badge).toBe('failed')
          else if (driveSyncing || (localCommitted && !driveSynced)) expect(badge).toBe('pending')
          else if (driveSynced) expect(badge).toBe('synced')
          else expect(badge).toBe('pending')

          if (!driveSynced && !hasConflict && !(syncFailed && isOnline)) {
            expect(badge).not.toBe('synced')
          }
        },
      ),
      pbtParams(200),
    )
  })

  it('Policy A beforeunload warns iff uncommitted local edits or conflict exist', async () => {
    await fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (hasUncommittedLocalEdits, hasConflict) => {
        expect(shouldWarnBeforeUnload({ hasUncommittedLocalEdits, hasConflict })).toBe(
          hasUncommittedLocalEdits || hasConflict,
        )
      }),
      pbtParams(100),
    )
  })
})

it('carries only the logo through arbitrary navigation and draft reads', async () => {
  const state = fc.constantFrom(...[null, 'synced', 'pending', 'failed', 'conflict'] as const)
  await fc.assert(fc.property(fc.array(fc.record({
    waiting: fc.boolean(), state,
  }), { minLength: 1, maxLength: 60 }), frames => {
    let prev = false
    let lastConfirmed = false
    for (const frame of frames) {
      const result = driveBadgeForFrame(prev, frame.waiting, frame.state)
      if (frame.waiting) {
        expect(result).toBe(lastConfirmed ? 'loading' : null)
      } else {
        lastConfirmed = frame.state === 'synced'
        expect(result).toBe(frame.state === 'conflict' ? null : frame.state)
      }
      if (result !== 'loading') prev = result === 'synced'
    }
  }), pbtParams(200))
})
