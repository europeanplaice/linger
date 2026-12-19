import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { highlightText } from '../../src/utils/highlight'
import { diaryTextArb, pbtParams } from './_helpers/pbt'

const textWithDerivedTokensArb = diaryTextArb.chain((text) => {
  const normChars = [...text.normalize('NFKC').toLowerCase()]
  const derivedTokenArb = normChars.length === 0
    ? fc.constant('')
    : fc.integer({ min: 0, max: normChars.length - 1 }).chain(start =>
        fc.integer({ min: start + 1, max: Math.min(normChars.length, start + 6) }).map(end =>
          normChars.slice(start, end).join(''),
        ),
      )

  return fc.record({
    text: fc.constant(text),
    tokens: fc.array(fc.oneof(derivedTokenArb, diaryTextArb), { maxLength: 8 }),
  })
})

describe('highlightText property tests', () => {
  it('losslessly reconstructs the original text and merges adjacent highlights', async () => {
    await fc.assert(
      fc.property(
        textWithDerivedTokensArb,
        ({ text, tokens }) => {
          const normalizedTokens = tokens.map(t => t.normalize('NFKC').toLowerCase())
          const segments = highlightText(text, normalizedTokens)

          expect(segments.length).toBeGreaterThan(0)
          const reconstructed = segments.map(s => (typeof s === 'string' ? s : s.text)).join('')
          expect(reconstructed).toBe(text)

          if (text !== '') {
            for (const seg of segments) {
              const segText = typeof seg === 'string' ? seg : seg.text
              expect(segText.length).toBeGreaterThan(0)
            }
          }

          for (let i = 1; i < segments.length; i++) {
            const prevIsHighlight = typeof segments[i - 1] === 'object'
            const currIsHighlight = typeof segments[i] === 'object'
            expect(prevIsHighlight && currIsHighlight).toBe(false)
          }
        },
      ),
      pbtParams(200),
    )
  })
})
