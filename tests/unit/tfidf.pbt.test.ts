import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  buildIndex,
  extractBestSnippet,
  findNormalizedMatchRanges,
  search,
  tokenize,
  updateIndex,
  type TfIdfDoc,
} from '../../src/utils/tfidf'
import { diaryTextArb, pbtParams, validYmdArb } from './_helpers/pbt'

const docArb: fc.Arbitrary<TfIdfDoc> = fc.record({
  date: validYmdArb,
  content: diaryTextArb,
})

describe('tfidf property tests', () => {
  it('keeps the original offsets on both sides of a supplementary character', () => {
    expect(findNormalizedMatchRanges('Ａ😀Z', ['😀', 'z'])).toEqual([
      { start: 1, end: 3, termIdx: 0 },
      { start: 3, end: 4, termIdx: 1 },
    ])
    expect(findNormalizedMatchRanges('A😀Z', ['\uDE00', 'z'])).toEqual([
      { start: 1, end: 3, termIdx: 0 },
      { start: 3, end: 4, termIdx: 1 },
    ])
  })

  it('maps normalization changes even when the total UTF-16 length stays the same', () => {
    expect(findNormalizedMatchRanges('か\u3099ﬀx', ['が', 'ff'])).toEqual([
      { start: 0, end: 2, termIdx: 0 },
      { start: 2, end: 3, termIdx: 1 },
    ])
  })

  it('maps matches after composed characters back to the original text', async () => {
    await fc.assert(fc.property(fc.constantFrom('x', 'y', 'z'), suffix => {
      const text = `か\u3099${suffix}`
      const ranges = findNormalizedMatchRanges(text, [suffix])
      expect(ranges).toEqual([{ start: 2, end: 3, termIdx: 0 }])
    }))
  })

  it('does not split supplementary characters at either snippet boundary', async () => {
    await fc.assert(fc.property(fc.constantFrom('😀', '🐈', '𠮷'), character => {
      expect(extractBestSnippet(`x${'a'.repeat(118)}${character}b`, ['x']))
        .toBe(`x${'a'.repeat(118)}`)
      expect(extractBestSnippet(`${'a'.repeat(34)}${character}${'a'.repeat(34)}x`, ['x']))
        .toBe(`${'a'.repeat(34)}x`)
    }))
  })
  it('tokenize never throws and emits only non-empty tokens', async () => {
    await fc.assert(
      fc.property(diaryTextArb, (text) => {
        const tokens = tokenize(text)
        for (const token of tokens) {
          expect(token.length).toBeGreaterThan(0)
        }
      }),
      pbtParams(200),
    )
  })

  it('updateIndex stays equivalent to rebuilding the index from scratch', async () => {
    await fc.assert(
      fc.property(
        fc.array(docArb, { maxLength: 10 }),
        fc.array(docArb, { minLength: 1, maxLength: 10 }),
        diaryTextArb,
        (initialDocs, updates, query) => {
          const state = new Map<string, string>()
          for (const doc of initialDocs) state.set(doc.date, doc.content)

          let incremental = buildIndex(Array.from(state, ([date, content]) => ({ date, content })))
          for (const upd of updates) {
            state.set(upd.date, upd.content)
            incremental = updateIndex(incremental, upd.date, upd.content)
          }

          const rebuilt = buildIndex(Array.from(state, ([date, content]) => ({ date, content })))

          expect(incremental.df).toEqual(rebuilt.df)
          expect(incremental.avgDocLength).toBeCloseTo(rebuilt.avgDocLength ?? 1, 10)
          expect(Array.from(incremental.vectors.keys())).toEqual(Array.from(rebuilt.vectors.keys()))

          for (const [date, incVec] of incremental.vectors) {
            const rebVec = rebuilt.vectors.get(date)!
            expect(Array.from(incVec.keys())).toEqual(Array.from(rebVec.keys()))
            for (const [token, val] of incVec) {
              expect(val).toBeCloseTo(rebVec.get(token)!, 10)
            }
          }

          const incHits = search(incremental, query, 20, state)
          const rebHits = search(rebuilt, query, 20, state)
          expect(incHits).toEqual(rebHits)
        },
      ),
      pbtParams(60),
    )
  })

  it('findNormalizedMatchRanges returns sorted, non-overlapping in-bounds ranges and extractBestSnippet respects bounds', async () => {
    await fc.assert(
      fc.property(
        diaryTextArb,
        fc.array(diaryTextArb, { maxLength: 6 }),
        fc.integer({ min: 10, max: 200 }),
        (text, terms, maxLen) => {
          const ranges = findNormalizedMatchRanges(text, terms)
          for (let i = 0; i < ranges.length; i++) {
            const r = ranges[i]
            expect(r.start).toBeGreaterThanOrEqual(0)
            expect(r.end).toBeGreaterThan(r.start)
            expect(r.end).toBeLessThanOrEqual(text.length)
            if (i > 0) {
              expect(r.start).toBeGreaterThanOrEqual(ranges[i - 1].end)
            }
          }

          const snippet = extractBestSnippet(text, terms, maxLen)
          expect(snippet.length).toBeLessThanOrEqual(maxLen)
          expect(snippet).not.toContain('\n')
        },
      ),
      pbtParams(200),
    )
  })
})
