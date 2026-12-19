import { createHash } from 'node:crypto'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { exportPortableHtml, generateDiaryCardHtml, type DiaryExportEntry } from '../../src/utils/portableExport'
import { diaryTextArb, pbtParams, validYmdArb } from './_helpers/pbt'

const entryArb: fc.Arbitrary<DiaryExportEntry> = fc.record({
  date: fc.oneof(validYmdArb, diaryTextArb),
  content: diaryTextArb,
})

const optionsArb = fc.record(
  {
    language: diaryTextArb,
    title: diaryTextArb,
    subtitle: diaryTextArb,
    searchPlaceholder: diaryTextArb,
  },
  { requiredKeys: [] },
)

describe('portableExport property tests', () => {
  it('round-trips arbitrary entries losslessly through the JSON script tag without breaking CSP', async () => {
    await fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 20 }), optionsArb, (entries, options) => {
        const html = exportPortableHtml(entries, options)

        const dataOpen = '<script id="export-data" type="application/json">'
        const dataStart = html.indexOf(dataOpen)
        expect(dataStart).toBeGreaterThanOrEqual(0)
        const jsonStart = dataStart + dataOpen.length
        const dataEnd = html.indexOf('</script>', jsonStart)
        expect(dataEnd).toBeGreaterThanOrEqual(jsonStart)

        const rawJson = html.slice(jsonStart, dataEnd)
        expect(rawJson).not.toMatch(/<\/script/i)
        expect(JSON.parse(rawJson)).toEqual(entries)

        // Verify the inline viewer script block immediately following export-data matches the CSP sha256 hash.
        const viewerOpen = '<script>'
        const viewerStart = html.indexOf(viewerOpen, dataEnd)
        expect(viewerStart).toBeGreaterThan(dataEnd)
        const bodyStart = viewerStart + viewerOpen.length
        const viewerEnd = html.indexOf('</script>', bodyStart)
        expect(viewerEnd).toBeGreaterThan(bodyStart)

        const scriptHash = createHash('sha256').update(html.slice(bodyStart, viewerEnd)).digest('base64')
        const cspMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)
        expect(cspMatch?.[1]).toContain(`script-src 'sha256-${scriptHash}'`)
      }),
      pbtParams(100),
    )
  })

  it('escapes raw HTML tags in generateDiaryCardHtml for arbitrary entry text', async () => {
    await fc.assert(
      fc.property(entryArb, (entry) => {
        const card = generateDiaryCardHtml(entry)
        expect(card).not.toMatch(/<script/i)
        expect(card).not.toContain('<!--')
        if (entry.content.includes('<') || entry.date.includes('<')) {
          expect(card).toContain('&lt;')
        }
      }),
      pbtParams(100),
    )
  })
})
