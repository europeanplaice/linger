import * as fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getPendingGoogleCredentialRemainingMs, hasPendingGoogleCredential, clearPendingGoogleCredential } from '../../src/api/auth'
import { pbtParams } from './_helpers/pbt'

const PENDING_TTL_MS = 300_000
const MIN_RETRY_MS = 1_000
const MAX_PENDING_RETRY_MS = 30_000
const TTL_MARGIN_MS = 5_000

// Mirrors the retry scheduling formula in `src/hooks/useAuth.ts` `schedule()`.
function computeScheduledDelayMs(accessExpiresInMs: number, pendingRemainingMs: number | null): number {
  const delay = accessExpiresInMs - 60_000
  const nextDelay = pendingRemainingMs !== null
    ? Math.min(MAX_PENDING_RETRY_MS, delay, pendingRemainingMs - TTL_MARGIN_MS)
    : delay
  return Math.max(MIN_RETRY_MS, nextDelay)
}

afterEach(() => {
  vi.useRealTimers()
  clearPendingGoogleCredential()
})

describe('passkey setup Drive sync retry properties (fast-check)', () => {
  it('always schedules pending retries strictly before TTL expiry when >= 1001ms remain', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: PENDING_TTL_MS - 1_001 }),
        fc.integer({ min: 61_000, max: 3_600_000 }),
        (elapsedMs, accessExpiresInMs) => {
          const remainingMs = PENDING_TTL_MS - elapsedMs
          const retryDelayMs = computeScheduledDelayMs(accessExpiresInMs, remainingMs)
          expect(retryDelayMs).toBeGreaterThanOrEqual(MIN_RETRY_MS)
          expect(retryDelayMs).toBeLessThanOrEqual(MAX_PENDING_RETRY_MS)
          expect(elapsedMs + retryDelayMs).toBeLessThan(PENDING_TTL_MS)
        },
      ),
      pbtParams(500),
    )
  })

  it('keeps retry delay unchanged (<= 30s) when plenty of TTL remains', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: PENDING_TTL_MS - (MAX_PENDING_RETRY_MS + TTL_MARGIN_MS) }),
        fc.integer({ min: 61_000, max: 3_600_000 }),
        (elapsedMs, accessExpiresInMs) => {
          const remainingMs = PENDING_TTL_MS - elapsedMs
          const retryDelayMs = computeScheduledDelayMs(accessExpiresInMs, remainingMs)
          const legacyDelayMs = Math.max(MIN_RETRY_MS, Math.min(MAX_PENDING_RETRY_MS, accessExpiresInMs - 60_000))
          expect(retryDelayMs).toBe(legacyDelayMs)
        },
      ),
      pbtParams(500),
    )
  })

  it('never leaves signedOut with idle googleConnection after register/verify', () => {
    type CheckOutcome = 'ok' | 'signedOut' | 'unavailable'
    type RefreshOutcome = 'ok' | 'transient' | 'permanent'

    const modelPostSetup = (
      hasRefresh: boolean,
      elapsedMs: number,
      c1: CheckOutcome,
      refreshOut: RefreshOutcome,
      c2: CheckOutcome,
    ) => {
      const pendingAlive = hasRefresh && elapsedMs < PENDING_TTL_MS
      const refreshStored = c1 === 'ok' && pendingAlive && refreshOut === 'ok'
      const pendingAfter = c1 === 'ok' && pendingAlive && refreshOut === 'transient'
      if (c1 === 'unavailable') return { status: 'signedOut' as const, googleConnection: 'unavailable' as const, refreshStored, pendingAfter }
      if (c1 === 'signedOut') return { status: 'signedOut' as const, googleConnection: 'required' as const, refreshStored, pendingAfter }
      if (c2 === 'unavailable') return { status: 'signedOut' as const, googleConnection: 'unavailable' as const, refreshStored, pendingAfter }
      if (c2 === 'signedOut') return { status: 'signedOut' as const, googleConnection: refreshStored ? 'unavailable' as const : 'required' as const, refreshStored, pendingAfter }
      return { status: 'signedIn' as const, googleConnection: pendingAfter ? 'unavailable' as const : 'idle' as const, refreshStored, pendingAfter }
    }

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.integer({ min: 0, max: 400_000 }),
        fc.constantFrom<CheckOutcome>('ok', 'signedOut', 'unavailable'),
        fc.constantFrom<RefreshOutcome>('ok', 'transient', 'permanent'),
        fc.constantFrom<CheckOutcome>('ok', 'signedOut', 'unavailable'),
        (hasRefresh, elapsedMs, c1, refreshOut, c2) => {
          const result = modelPostSetup(hasRefresh, elapsedMs, c1, refreshOut, c2)
          if (result.status === 'signedOut') {
            expect(result.googleConnection).not.toBe('idle')
          }
          if (result.status === 'signedIn' && result.pendingAfter) {
            expect(result.googleConnection).toBe('unavailable')
          }
        },
      ),
      pbtParams(1000),
    )
  })

  it('matches getPendingGoogleCredentialRemainingMs with hasPendingGoogleCredential', () => {
    expect(hasPendingGoogleCredential()).toBe(false)
    expect(getPendingGoogleCredentialRemainingMs()).toBeNull()
  })
})
