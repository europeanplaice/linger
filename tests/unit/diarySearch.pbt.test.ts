import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { localMatchSnippet, rankSearchResults } from '../../src/utils/diarySearch'
import { diaryTextArb, pbtParams, validYmdArb } from './_helpers/pbt'

const nonEmptyTermArb = fc.string({ minLength: 1, maxLength: 16 }).filter(s => s.trim().length > 0)

describe('diarySearch property tests', () => {
  it('localMatchSnippet returns non-null iff every term matches NFKC case-insensitively', async () => {
    await fc.assert(
      fc.property(
        diaryTextArb,
        fc.array(nonEmptyTermArb, { maxLength: 6 }),
        (text, terms) => {
          const snippet = localMatchSnippet(text, terms)
          const normText = text.normalize('NFKC').toLowerCase()
          const allMatch = terms.every(term => normText.includes(term.normalize('NFKC').toLowerCase()))
          if (allMatch) {
            expect(snippet).not.toBeNull()
            expect(typeof snippet).toBe('string')
          } else {
            expect(snippet).toBeNull()
          }
        },
      ),
      pbtParams(200),
    )
  })

  it('rankSearchResults caps at 30 items, preserves totalCount, and breaks ties by descending date', async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(validYmdArb, { maxLength: 50 }).chain(dates =>
          fc.tuple(
            fc.constant(dates),
            fc.array(
              fc.record({
                snippet: fc.string({ maxLength: 60 }),
                text: fc.option(diaryTextArb, { nil: undefined }),
              }),
              { minLength: dates.length, maxLength: dates.length },
            ),
          ),
        ),
        fc.array(nonEmptyTermArb, { maxLength: 4 }),
        fc.integer({ min: 0, max: 25 }),
        ([dates, payloads], terms, unfetchedMatches) => {
          const found = new Map<string, { snippet: string; text?: string }>()
          dates.forEach((date, i) => found.set(date, payloads[i]))
          const query = terms.join(' ')

          const { results, totalCount } = rankSearchResults(found, terms, query, unfetchedMatches)

          expect(totalCount).toBe(found.size + unfetchedMatches)
          expect(results.length).toBe(Math.min(30, found.size))

          const seenDates = new Set<string>()
          for (const item of results) {
            expect(seenDates.has(item.date)).toBe(false)
            seenDates.add(item.date)
            expect(item.snippet).toBe(found.get(item.date)!.snippet)
          }

          // When all entries have identical text/snippet and no text (constant score branch or equal text+age),
          // verify date tie-breaking explicitly on a uniform subset.
          if (dates.length >= 2) {
            const uniform = new Map<string, { snippet: string; text?: string }>()
            for (const d of dates) uniform.set(d, { snippet: 's' })
            const uniformRes = rankSearchResults(uniform, terms, query, 0)
            // Older dates have <= recencyBoost than newer dates, so higher date >= higher score AND higher tie-break.
            for (let i = 1; i < uniformRes.results.length; i++) {
              expect(uniformRes.results[i - 1].date.localeCompare(uniformRes.results[i].date)).toBeGreaterThan(0)
            }
          }
        },
      ),
      pbtParams(120),
    )
  })
})
