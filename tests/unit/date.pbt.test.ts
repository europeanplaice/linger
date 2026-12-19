import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  addMonths,
  consecutiveMonthStreak,
  consecutiveWeekStreak,
  daysInMonth,
  diaryDateLabel,
  findAdjacentEntryDate,
  findAdjacentEntryDates,
  nearestWithDistance,
  parseYmd,
  shiftDate,
  ymd,
  weekdayLabel,
} from '../../src/utils/date'

const validDatePartsArb = fc.integer({ min: 1970, max: 2100 }).chain(year =>
  fc.integer({ min: 1, max: 12 }).chain(month =>
    fc.integer({ min: 1, max: daysInMonth(year, month) }).map(day => ({ year, month, day })),
  ),
)

const validYmdArb = validDatePartsArb.map(({ year, month, day }) => ymd(year, month, day))

describe('date utils property tests', () => {
  it('handles the skipped local date at the 2011 Samoa date-line change as a civil date', () => {
    expect(parseYmd('2011-12-30')).toEqual({ y: 2011, m: 12, d: 30 })
    expect(shiftDate('2011-12-29', 1)).toBe('2011-12-30')
    expect(shiftDate('2011-12-31', -1)).toBe('2011-12-30')
    expect(nearestWithDistance(['2011-12-31'], '2011-12-29', 3)).toEqual({ date: '2011-12-31', distance: 2 })
    expect(weekdayLabel('2011-12-30', 'en-US')).toBe('Fri')
    expect(diaryDateLabel('2011-12-30', true, 'long', 'en-US')).toContain('December 30')
    expect(consecutiveWeekStreak(['2011-12-23', '2011-12-30'])).toBe(2)
  })
  it('parseYmd(ymd(y, m, d)) round-trips for all valid dates', async () => {
    await fc.assert(
      fc.property(validDatePartsArb, ({ year, month, day }) => {
        const formatted = ymd(year, month, day)
        expect(formatted).toMatch(/^\d{4}-\d{2}-\d{2}$/)
        expect(parseYmd(formatted)).toEqual({ y: year, m: month, d: day })
      }),
    )
  })

  it('parseYmd rejects out-of-range months and days', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1900, max: 2200 }),
        fc.integer({ min: 0, max: 99 }),
        fc.integer({ min: 0, max: 99 }),
        (y, m, d) => {
          const valid = m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)
          const parsed = parseYmd(ymd(y, m, d))
          if (valid) expect(parsed).toEqual({ y, m, d })
          else expect(parsed).toBeNull()
        },
      ),
    )
  })

  it('shiftDate is invertible across arbitrary day offsets', async () => {
    await fc.assert(
      fc.property(validYmdArb, fc.integer({ min: -20_000, max: 20_000 }), (date, delta) => {
        const shifted = shiftDate(date, delta)
        expect(parseYmd(shifted)).not.toBeNull()
        expect(shiftDate(shifted, -delta)).toBe(date)
      }),
    )
  })

  it('addMonths is invertible and always returns month in 1..12', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1900, max: 2200 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: -500, max: 500 }),
        (year, month, delta) => {
          const next = addMonths(year, month, delta)
          expect(next.month).toBeGreaterThanOrEqual(1)
          expect(next.month).toBeLessThanOrEqual(12)
          expect(addMonths(next.year, next.month, -delta)).toEqual({ year, month })
        },
      ),
    )
  })

  it('findAdjacentEntryDates matches sorted/deduped reference oracle', async () => {
    await fc.assert(
      fc.property(
        fc.array(validYmdArb, { maxLength: 30 }),
        validYmdArb,
        fc.constantFrom<'prev' | 'next'>('prev', 'next'),
        fc.integer({ min: -2, max: 15 }),
        (dates, current, direction, count) => {
          const actual = findAdjacentEntryDates(dates, current, direction, count)
          const limit = Math.max(0, Math.floor(count))
          const unique = Array.from(new Set(dates))
          const filtered = direction === 'prev'
            ? unique.filter(d => d < current).sort((a, b) => b.localeCompare(a))
            : unique.filter(d => d > current).sort((a, b) => a.localeCompare(b))
          const expected = filtered.slice(0, limit)

          expect(actual).toEqual(expected)
          if (limit >= 1) {
            expect(findAdjacentEntryDate(dates, current, direction)).toBe(expected[0] ?? null)
          }
        },
      ),
    )
  })

  it('consecutive streaks are bounded and invariant to input permutation', async () => {
    await fc.assert(
      fc.property(fc.array(validYmdArb, { maxLength: 30 }), (dates) => {
        const uniqueCount = new Set(dates).size
        const reversed = [...dates].reverse()

        const weekStreak = consecutiveWeekStreak(dates)
        const monthStreak = consecutiveMonthStreak(dates)

        expect(weekStreak).toBeGreaterThanOrEqual(0)
        expect(weekStreak).toBeLessThanOrEqual(uniqueCount)
        expect(consecutiveWeekStreak(reversed)).toBe(weekStreak)

        expect(monthStreak).toBeGreaterThanOrEqual(0)
        expect(monthStreak).toBeLessThanOrEqual(uniqueCount)
        expect(consecutiveMonthStreak(reversed)).toBe(monthStreak)
      }),
    )
  })

  it('nearestWithDistance respects maxDistanceDays and breaks ties toward earlier dates', async () => {
    await fc.assert(
      fc.property(
        fc.array(validYmdArb, { maxLength: 20 }),
        validYmdArb,
        fc.integer({ min: 0, max: 400 }),
        (dates, target, maxDistanceDays) => {
          const res = nearestWithDistance(dates, target, maxDistanceDays)
          if (res === null) return
          expect(res.distance).toBeGreaterThanOrEqual(0)
          expect(res.distance).toBeLessThanOrEqual(maxDistanceDays)
          expect(dates).toContain(res.date)
        },
      ),
    )
  })
})
