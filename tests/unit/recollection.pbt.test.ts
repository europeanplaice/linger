import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseYmd, sameMonthDayInPastYears } from '../../src/utils/date'
import {
  buildPeriodicSpecs,
  recollectionDatesToPrefetch,
  recollectionRandomCandidates,
} from '../../src/utils/recollectionDates'
import { recollectionHint } from '../../src/utils/recollectionHint'
import { pbtParams, validYmdArb } from './_helpers/pbt'

const mixedDatesArb = fc.array(
  fc.oneof(validYmdArb, fc.constantFrom('', 'invalid', '2026-02-30', '2026-13-01')),
  { maxLength: 60 },
)

describe('recollectionDates and recollectionHint property tests', () => {
  it('buildPeriodicSpecs returns well-formed unique-kind specs for valid today and [] for invalid today', async () => {
    await fc.assert(
      fc.property(fc.array(validYmdArb, { maxLength: 60 }), validYmdArb, (dates, today) => {
        const specs = buildPeriodicSpecs(dates, today)
        expect(specs.length).toBeGreaterThanOrEqual(3)
        expect(specs.length).toBeLessThanOrEqual(4)
        const kinds = new Set(specs.map(s => s.kind))
        expect(kinds.size).toBe(specs.length)
        for (const s of specs) {
          expect(parseYmd(s.target)).not.toBeNull()
          expect(s.tol).toBeGreaterThan(0)
        }
      }),
      pbtParams(150),
    )

    await fc.assert(
      fc.property(
        fc.array(validYmdArb, { maxLength: 10 }),
        fc.constantFrom('', '2026-02-29', 'not-a-date', '2026-13-01'),
        (dates, badToday) => {
          expect(buildPeriodicSpecs(dates, badToday)).toEqual([])
          expect(recollectionDatesToPrefetch(dates, badToday)).toEqual([])
        },
      ),
      pbtParams(30),
    )
  })

  it('prefetch dates and random candidates form a disjoint partition of past input dates', async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(validYmdArb, { maxLength: 60 }), validYmdArb, (dates, today) => {
        const prefetch = recollectionDatesToPrefetch(dates, today)
        const random = recollectionRandomCandidates(dates, today)

        // No duplicates in prefetch, never contains today, subset of dates
        expect(new Set(prefetch).size).toBe(prefetch.length)
        expect(prefetch).not.toContain(today)
        const dateSet = new Set(dates)
        for (const d of prefetch) {
          expect(dateSet.has(d)).toBe(true)
        }

        // All onThisDay entries are included first
        const onThisDay = sameMonthDayInPastYears(dates, today)
        expect(prefetch.slice(0, onThisDay.length)).toEqual(onThisDay)

        // Disjoint from random candidates, and together they cover all past dates
        expect(prefetch.length - onThisDay.length).toBeLessThanOrEqual(3)
        const prefetchSet = new Set(prefetch)
        for (const d of random) {
          expect(d).not.toBe(today)
          expect(prefetchSet.has(d)).toBe(false)
        }
        const union = new Set([...prefetch, ...random])
        const expectedOthers = new Set(dates.filter(d => d < today))
        expect(union).toEqual(expectedOthers)
      }),
      pbtParams(200),
    )
  })

  it('recollectionHint never throws on mixed valid/invalid dates and matches onThisDay / prefetch counts', async () => {
    await fc.assert(
      fc.property(mixedDatesArb, validYmdArb, (dates, today) => {
        const hint = recollectionHint(dates, today)
        const onThisDay = sameMonthDayInPastYears(dates, today)
        const prefetch = recollectionDatesToPrefetch(dates, today)

        if (onThisDay.length > 0) {
          expect(hint).toEqual({
            kind: 'onThisDay',
            yearsAgo: parseYmd(today)!.y - parseYmd(onThisDay[0])!.y,
            moreCount: onThisDay.length - 1,
          })
        } else if (prefetch.length > 0) {
          expect(hint).toEqual({ kind: 'count', count: prefetch.length })
        } else {
          expect(hint).toBeNull()
        }
      }),
      pbtParams(150),
    )
  })
})
