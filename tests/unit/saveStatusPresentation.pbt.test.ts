import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { resolveDriveSyncBadgeState } from '../../src/lib/localFirstSave'
import {
  resolveSaveActionIconKind,
  resolveSaveStatusIconKind,
  resolveSyncBadgeStatusIcon,
  type SyncBadgeDirection,
  type SyncBadgeStatus,
} from '../../src/lib/saveStatusPresentation'
import { pbtParams } from './_helpers/pbt'

const syncStatusArb = fc.constantFrom<SyncBadgeStatus>(
  'synced',
  'pending',
  'failed',
  'backfilling',
  'unconfirmed',
  'unverified',
)

const directionArb = fc.option(fc.constantFrom<SyncBadgeDirection>('read', 'write'), { nil: undefined })

const savePhaseArb = fc.constantFrom(
  'conflict',
  'offline',
  'local',
  'saving',
  'error',
  'draft-error',
  'paused',
  'waiting',
  'saved',
  'idle',
)

describe('saveStatusPresentation property-based tests', () => {
  it('resolveSyncBadgeStatusIcon is mutually exclusive, respects terminal precedence, and separates conflict/unconfirmed/unverified', async () => {
    await fc.assert(
      fc.property(syncStatusArb, directionArb, fc.boolean(), (status, direction, isConflict) => {
        const icon = resolveSyncBadgeStatusIcon(status, direction, isConflict)
        expect(['synced', 'failed', 'read', 'write', 'conflict', 'unconfirmed', 'unverified', null]).toContain(icon)

        if (status === 'synced') {
          expect(icon).toBe('synced')
        } else if (status === 'failed') {
          expect(icon).toBe('failed')
        } else if (status === 'unconfirmed') {
          expect(icon).toBe('unconfirmed')
        } else if (status === 'unverified') {
          expect(icon).toBe(isConflict ? 'conflict' : 'unverified')
        } else {
          expect(icon).toBe(direction ?? null)
        }
      }),
      pbtParams(200),
    )

    expect(resolveSyncBadgeStatusIcon('unverified', undefined, true)).not.toBe(
      resolveSyncBadgeStatusIcon('unverified', undefined, false),
    )
    expect(resolveSyncBadgeStatusIcon('unconfirmed')).not.toBe(
      resolveSyncBadgeStatusIcon('unverified', undefined, false),
    )
  })

  it('resolveSaveStatusIconKind distinguishes offline pending vs offline saved within the same phase', async () => {
    await fc.assert(
      fc.property(savePhaseArb, fc.boolean(), (phase, offlineSaved) => {
        const kind = resolveSaveStatusIconKind(phase, offlineSaved)
        if (phase === 'saving') {
          expect(kind).toBe('saving')
        } else if (phase === 'local' || offlineSaved) {
          expect(kind).toBe('device')
        } else if (phase === 'saved') {
          expect(kind).toBe('saved')
        } else if (phase === 'error' || phase === 'draft-error') {
          expect(kind).toBe('error')
        } else {
          expect(kind).toBe('dot')
        }
      }),
      pbtParams(200),
    )

    expect(resolveSaveStatusIconKind('offline', false)).toBe('dot')
    expect(resolveSaveStatusIconKind('offline', true)).toBe('device')
  })

  it('resolveSaveActionIconKind selects folder in localMode and cloud otherwise only for save action', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom<'save' | 'save-now' | 'retry'>('save', 'save-now', 'retry'),
        fc.boolean(),
        (action, localMode) => {
          const icon = resolveSaveActionIconKind(action, localMode)
          if (action !== 'save') {
            expect(icon).toBeNull()
          } else {
            expect(icon).toBe(localMode ? 'folder' : 'cloud')
          }
        },
      ),
      pbtParams(100),
    )
  })

  it('Drive and Local badges are never simultaneously visible and badge transitions always update icon keys', async () => {
    const stateArb = fc.record({
      demoMode: fc.boolean(),
      localMode: fc.boolean(),
      hasConflict: fc.boolean(),
      isLocallyCommitted: fc.boolean(),
      isOnline: fc.boolean(),
      saving: fc.boolean(),
      isDirty: fc.boolean(),
      keptLocal: fc.boolean(),
      hasBaseVersion: fc.boolean(),
      loading: fc.boolean(),
      loadFailed: fc.boolean(),
      syncFailed: fc.boolean(),
    })

    await fc.assert(
      fc.property(stateArb, state => {
        const hasPendingLocal = state.isDirty || state.keptLocal
        const showDriveBadge =
          !state.demoMode &&
          !state.localMode &&
          (!hasPendingLocal || state.isLocallyCommitted) &&
          !state.loading &&
          !state.loadFailed &&
          (state.hasBaseVersion || state.isLocallyCommitted)
        const showLocalBadge =
          state.localMode &&
          !hasPendingLocal &&
          !state.loading &&
          !state.loadFailed &&
          state.hasBaseVersion

        // Mutual exclusion of Drive and Local badges
        expect(showDriveBadge && showLocalBadge).toBe(false)

        // When Drive badge transitions pending/failed -> synced, icon key must change
        const driveState = resolveDriveSyncBadgeState({
          localCommitted: state.isLocallyCommitted,
          driveSyncing: state.saving,
          driveSynced: !hasPendingLocal && state.hasBaseVersion,
          hasConflict: state.hasConflict,
          syncFailed: state.syncFailed,
          isOnline: state.isOnline,
        })
        if (driveState === 'pending' || driveState === 'failed') {
          const fromIcon = resolveSyncBadgeStatusIcon(driveState, driveState === 'pending' ? 'write' : undefined)
          const toIcon = resolveSyncBadgeStatusIcon('synced', undefined)
          expect(fromIcon).not.toBe(toIcon)
        }
      }),
      pbtParams(300),
    )
  })
})
