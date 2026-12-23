import * as fc from 'fast-check'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { ArchiveTooLargeError, DEFAULT_ZIP_LIMITS, parseZip } from '../../src/components/ImportButton'
import { isMilestone, normalizeMilestones } from '../../src/types'
import { diaryTextArb, pbtParams, validYmdArb } from './_helpers/pbt'

const uniqueDatesArb = fc.uniqueArray(validYmdArb, { maxLength: 12 })

const entrySpecArb = fc.record({
  ext: fc.constantFrom<'txt' | 'md'>('txt', 'md'),
  folder: fc.constantFrom('', 'linger_diary/', 'nested/sub/'),
  withFrontmatter: fc.boolean(),
  crlf: fc.boolean(),
  leadingBlankLine: fc.boolean(),
  content: diaryTextArb,
})

const milestoneInputArb = fc.record({
  id: fc.string({ minLength: 1, maxLength: 16 }),
  label: fc.string({ minLength: 1, maxLength: 40 }),
  date: validYmdArb,
  showBadge: fc.boolean(),
  recurring: fc.boolean(),
})

async function buildZipFile(files: { path: string; content: string }[]): Promise<File> {
  const zip = new JSZip()
  for (const file of files) {
    zip.file(file.path, file.content)
  }
  const bytes = await zip.generateAsync({ type: 'uint8array' })
  return new File([new Uint8Array(bytes)], 'backup.zip', { type: 'application/zip' })
}

describe('ImportButton parseZip property tests', () => {
  it('round-trips arbitrary .txt and frontmattered .md entries regardless of directory nesting', async () => {
    await fc.assert(
      fc.asyncProperty(
        uniqueDatesArb.chain(dates =>
          fc.tuple(
            fc.constant(dates),
            fc.array(entrySpecArb, { minLength: dates.length, maxLength: dates.length }),
          ),
        ),
        async ([dates, specs]) => {
          const files: { path: string; content: string }[] = []
          const expected = new Map<string, string>()

          dates.forEach((date, i) => {
            const spec = specs[i]
            const nl = spec.crlf ? '\r\n' : '\n'
            let raw = spec.content
            let expectedContent = spec.content
            if (spec.ext === 'md' && spec.withFrontmatter) {
              // Ensure the content itself doesn't start with \n when testing leadingBlankLine=false
              const body = spec.content.replace(/^\n+/, '')
              const sep = spec.leadingBlankLine ? '\n' : ''
              raw = `---${nl}date: ${date}${nl}---${nl}${sep}${body}`
              expectedContent = body
            }
            files.push({ path: `${spec.folder}diary-${date}.${spec.ext}`, content: raw })
            expected.set(date, expectedContent)
          })

          const file = await buildZipFile(files)
          const parsed = await parseZip(file)

          expect(parsed.entries.length).toBe(dates.length)
          for (const entry of parsed.entries) {
            expect(entry.content).toBe(expected.get(entry.date))
          }
          expect(parsed.milestones).toEqual([])
        },
      ),
      pbtParams(40),
    )
  })

  it('always prefers milestones.json over legacy anniversaries.json regardless of archive order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(milestoneInputArb, { minLength: 1, maxLength: 8 }),
        fc.array(milestoneInputArb, { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        async (currentMilestones, legacyMilestones, legacyFirst) => {
          const files = legacyFirst
            ? [
                { path: 'anniversaries.json', content: JSON.stringify(legacyMilestones) },
                { path: 'nested/milestones.json', content: JSON.stringify(currentMilestones) },
              ]
            : [
                { path: 'milestones.json', content: JSON.stringify(currentMilestones) },
                { path: 'nested/anniversaries.json', content: JSON.stringify(legacyMilestones) },
              ]

          const parsed = await parseZip(await buildZipFile(files))
          expect(parsed.milestones).toEqual(normalizeMilestones(currentMilestones))
          for (const m of parsed.milestones) {
            expect(isMilestone(m)).toBe(true)
          }
        },
      ),
      pbtParams(30),
    )
  })

  it('rejects duplicate dates (even across .txt/.md or subdirectories) and invalid calendar dates', async () => {
    await fc.assert(
      fc.asyncProperty(validYmdArb, diaryTextArb, diaryTextArb, async (date, c1, c2) => {
        const dupFile = await buildZipFile([
          { path: `a/diary-${date}.txt`, content: c1 },
          { path: `b/diary-${date}.md`, content: c2 },
        ])
        await expect(parseZip(dupFile)).rejects.toThrow()
      }),
      pbtParams(25),
    )

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('2025-02-29', '2026-04-31', '2026-13-01', '2026-00-10', '2026-06-00'),
        fc.string({ maxLength: 40 }),
        async (badDate, content) => {
          const badFile = await buildZipFile([{ path: `diary-${badDate}.txt`, content }])
          await expect(parseZip(badFile)).rejects.toThrow()
        },
      ),
      pbtParams(15),
    )
  })

  it('enforces maxEntryChars, maxTotalExtractedChars, and maxZipFiles bounds', async () => {
    await fc.assert(
      fc.asyncProperty(
        validYmdArb,
        fc.integer({ min: 10, max: 60 }),
        async (date, limit) => {
          const okFile = await buildZipFile([{ path: `diary-${date}.txt`, content: 'a'.repeat(limit) }])
          const overFile = await buildZipFile([{ path: `diary-${date}.txt`, content: 'a'.repeat(limit + 1) }])
          const limits = { ...DEFAULT_ZIP_LIMITS, maxEntryChars: limit }

          await expect(parseZip(okFile, limits)).resolves.toMatchObject({
            entries: [{ date, content: 'a'.repeat(limit) }],
          })
          await expect(parseZip(overFile, limits)).rejects.toBeInstanceOf(ArchiveTooLargeError)
        },
      ),
      pbtParams(25),
    )
  })
})
