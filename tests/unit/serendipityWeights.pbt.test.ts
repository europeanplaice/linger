import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { serendipityWeight, weightedOrder, WEIGHTS } from '../../src/utils/serendipityWeights'
import { pbtParams, validYmdArb } from './_helpers/pbt'

const DAY_MS = 86_400_000

describe('serendipityWeights property tests', () => {
  it('serendipityWeight always returns a finite positive number', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(validYmdArb, fc.constantFrom('invalid', '', '2026-02-29')),
        validYmdArb,
        fc.array(fc.record({ date: validYmdArb, ts: fc.integer({ min: 0, max: 3_000_000_000_000 }) }), { maxLength: 10 }),
        fc.array(validYmdArb, { maxLength: 10 }),
        fc.integer({ min: 0, max: 3_000_000_000_000 }),
        (date, today, recentlyShown, emptyList, now) => {
          const w = serendipityWeight(date, {
            today,
            recentlyShown,
            emptyDates: new Set(emptyList),
            now,
          })
          expect(Number.isFinite(w)).toBe(true)
          expect(w).toBeGreaterThan(0)
        },
      ),
      pbtParams(200),
    )
  })

  it('respects empty-content penalty, recency recovery monotonicity, and age preference on same season', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1975, max: 2050 }),
        fc.integer({ min: 1975, max: 2050 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 28 }),
        fc.integer({ min: 0, max: WEIGHTS.RECENCY_RECOVERY_DAYS * 2 }),
        fc.integer({ min: 0, max: WEIGHTS.RECENCY_RECOVERY_DAYS * 2 }),
        (yearA, yearB, month, day, daysSinceA, daysSinceB) => {
          const today = '2055-06-15'
          const mm = String(month).padStart(2, '0')
          const dd = String(day).padStart(2, '0')
          const dateA = `${yearA}-${mm}-${dd}`
          const dateB = `${yearB}-${mm}-${dd}`
          const now = 2_000_000_000_000

          // Empty content factor scales linearly by WEIGHTS.CONTENT_EMPTY
          const wNormal = serendipityWeight(dateA, { today, now })
          const wEmpty = serendipityWeight(dateA, { today, now, emptyDates: new Set([dateA]) })
          expect(wEmpty).toBeCloseTo(wNormal * WEIGHTS.CONTENT_EMPTY, 10)

          // Same month/day in different years share identical seasonDistance -> older entry >= newer entry
          const wA = serendipityWeight(dateA, { today, now })
          const wB = serendipityWeight(dateB, { today, now })
          if (yearA < yearB) expect(wA).toBeGreaterThanOrEqual(wB)
          if (yearB < yearA) expect(wB).toBeGreaterThanOrEqual(wA)

          // Recency penalty recovers monotonically over time
          const wSeenEarly = serendipityWeight(dateA, {
            today,
            now,
            recentlyShown: [{ date: dateA, ts: now - daysSinceA * DAY_MS }],
          })
          const wSeenLate = serendipityWeight(dateA, {
            today,
            now,
            recentlyShown: [{ date: dateA, ts: now - daysSinceB * DAY_MS }],
          })
          if (daysSinceA <= daysSinceB) expect(wSeenEarly).toBeLessThanOrEqual(wSeenLate + 1e-12)
          if (daysSinceA >= WEIGHTS.RECENCY_RECOVERY_DAYS) expect(wSeenEarly).toBeCloseTo(wNormal, 10)
        },
      ),
      pbtParams(150),
    )
  })

  it('weightedOrder always returns an exact permutation of candidates even at extreme rng outputs', async () => {
    await fc.assert(
      fc.property(
        fc.array(validYmdArb, { maxLength: 40 }),
        validYmdArb,
        fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 1, maxLength: 40 }),
        (candidates, today, rngSeq) => {
          let idx = 0
          const rng = () => rngSeq[idx++ % rngSeq.length]
          const ordered = weightedOrder(candidates, { today, rng })

          expect(ordered.length).toBe(candidates.length)
          expect([...ordered].sort()).toEqual([...candidates].sort())
        },
      ),
      pbtParams(150),
    )
  })
})
