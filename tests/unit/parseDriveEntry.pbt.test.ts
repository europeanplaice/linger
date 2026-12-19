import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseDriveEntry } from '../../src/utils/parseDriveEntry'
import { diaryTextArb, pbtParams, validYmdArb } from './_helpers/pbt'

describe('parseDriveEntry property tests', () => {
  it('never throws on arbitrary text and date strings', async () => {
    await fc.assert(
      fc.property(diaryTextArb, fc.string({ maxLength: 30 }), (text, date) => {
        const parsed = parseDriveEntry(text, date)
        expect(typeof parsed.date).toBe('string')
        expect(typeof parsed.content).toBe('string')
      }),
      pbtParams(200),
    )
  })

  it('strips legacy frontmatter and recovers exact body and fallback date', async () => {
    await fc.assert(
      fc.property(
        validYmdArb,
        fc.option(validYmdArb, { nil: '' }),
        fc.constantFrom('\n', '\r\n'),
        diaryTextArb,
        (fmDate, fileDate, eol, body) => {
          const legacyText = `---${eol}date: ${fmDate}${eol}---${eol}${eol}${body}`
          const parsed = parseDriveEntry(legacyText, fileDate)
          expect(parsed.content).toBe(body)
          expect(parsed.date).toBe(fileDate || fmDate)
        },
      ),
      pbtParams(200),
    )
  })

  it('leaves plain text without valid date frontmatter untouched', async () => {
    await fc.assert(
      fc.property(
        diaryTextArb.filter(t => !/^---\r?\n[\s\S]*?\r?\n---\r?\n/.test(t)),
        validYmdArb,
        (text, date) => {
          expect(parseDriveEntry(text, date)).toEqual({ date, content: text })
        },
      ),
      pbtParams(200),
    )
  })
})
