import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  isMilestone,
  MAX_MILESTONE_BADGES,
  MAX_MILESTONES,
  normalizeMilestone,
  normalizeMilestones,
} from '../../src/types'
import { pbtParams, validYmdArb } from './_helpers/pbt'

const validMilestoneRecordArb = fc.record({
  id: fc.string({ maxLength: 32 }),
  label: fc.string({ maxLength: 120 }),
  date: validYmdArb,
  showBadge: fc.option(fc.boolean(), { nil: undefined }),
  emoji: fc.option(fc.string({ maxLength: 8 }), { nil: undefined }),
  recurring: fc.option(fc.boolean(), { nil: undefined }),
}).map(m => {
  const out: Record<string, unknown> = { id: m.id, label: m.label, date: m.date }
  if (m.showBadge !== undefined) out.showBadge = m.showBadge
  if (m.emoji !== undefined) out.emoji = m.emoji
  if (m.recurring !== undefined) out.recurring = m.recurring
  return out
})

const validMonthDayArb = fc.constantFrom(
  '01-01', '02-28', '02-29', '03-15', '04-30', '06-30', '09-30', '12-31',
)

const legacyMilestoneRecordArb = fc.record({
  id: fc.string({ maxLength: 32 }),
  label: fc.string({ maxLength: 120 }),
  monthDay: validMonthDayArb,
  showBadge: fc.option(fc.boolean(), { nil: undefined }),
  emoji: fc.option(fc.string({ maxLength: 8 }), { nil: undefined }),
  recurring: fc.option(fc.boolean(), { nil: undefined }),
}).map(m => {
  const out: Record<string, unknown> = { id: m.id, label: m.label, monthDay: m.monthDay }
  if (m.showBadge !== undefined) out.showBadge = m.showBadge
  if (m.emoji !== undefined) out.emoji = m.emoji
  if (m.recurring !== undefined) out.recurring = m.recurring
  return out
})

const mixedItemArb = fc.oneof(
  validMilestoneRecordArb,
  legacyMilestoneRecordArb,
  fc.anything(),
)

describe('milestones normalization property tests', () => {
  it('normalizeMilestone never throws and produces only values accepted by isMilestone', async () => {
    await fc.assert(
      fc.property(mixedItemArb, (input) => {
        const normalized = normalizeMilestone(input)
        if (normalized !== null) {
          expect(isMilestone(normalized)).toBe(true)
          expect(normalizeMilestone(normalized)).toEqual(normalized)
        }
      }),
      pbtParams(300),
    )
  })

  it('normalizeMilestone upgrades valid legacy monthDay records (including 02-29) onto leap year 2000', async () => {
    await fc.assert(
      fc.property(legacyMilestoneRecordArb, (legacy) => {
        const normalized = normalizeMilestone(legacy)
        expect(normalized).not.toBeNull()
        expect(normalized!.date).toBe(`2000-${legacy.monthDay}`)
        expect(isMilestone(normalized)).toBe(true)
      }),
      pbtParams(100),
    )
  })

  it('normalizeMilestones enforces item and badge caps, validity, and idempotency', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(fc.array(mixedItemArb, { maxLength: 90 }), fc.anything()),
        (input) => {
          const result = normalizeMilestones(input)
          expect(result.length).toBeLessThanOrEqual(MAX_MILESTONES)

          const enabledBadgeCount = result.filter(m => m.showBadge !== false).length
          expect(enabledBadgeCount).toBeLessThanOrEqual(MAX_MILESTONE_BADGES)

          for (const item of result) {
            expect(isMilestone(item)).toBe(true)
          }

          // Idempotency
          expect(normalizeMilestones(result)).toEqual(result)
        },
      ),
      pbtParams(200),
    )
  })

  it('caps enabled badges at MAX_MILESTONE_BADGES even when >5 valid items omit showBadge or set true', async () => {
    await fc.assert(
      fc.property(fc.array(validMilestoneRecordArb, { minLength: 0, maxLength: 75 }), (items) => {
        const result = normalizeMilestones(items)
        expect(result.length).toBe(Math.min(items.length, MAX_MILESTONES))
        const enabled = result.filter(m => m.showBadge !== false)
        const expectedMax = Math.min(items.filter(i => i.showBadge !== false).length, MAX_MILESTONE_BADGES)
        expect(enabled.length).toBeLessThanOrEqual(MAX_MILESTONE_BADGES)
        // As long as the items fit before MAX_MILESTONES, enabled badges reach expectedMax.
        if (items.length <= MAX_MILESTONES) {
          expect(enabled.length).toBe(expectedMax)
        }
      }),
      pbtParams(150),
    )
  })
})
