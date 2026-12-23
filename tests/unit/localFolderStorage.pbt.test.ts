import * as fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  deleteLocalEntry,
  entryFilenameForDate,
  isFileSystemAccessSupported,
  isMobileBrowser,
  isValidYmd,
  listLocalEntries,
  LocalFolderPermissionError,
  LocalFileTooLargeError,
  UnsupportedDiaryFormatError,
  parseEntryFilename,
  readLocalEntry,
  readLocalMilestones,
  readLocalPreferences,
  saveLocalEntry,
  writeLocalMilestones,
  writeLocalPreferences,
} from '../../src/lib/localFolderStorage'
import { EntryConflictError } from '../../src/lib/diaryErrors'
import { parseLocalPreferences, parsePreferences, type LocalPreferences } from '../../src/lib/preferencesSchema'
import { normalizeMilestones, type Milestone } from '../../src/types'
import { createMockDirectoryHandle } from './_helpers/mockDirectoryHandle'
import { diaryTextArb, pbtParams, validYmdArb } from './_helpers/pbt'

const SAMPLE_DATES = ['2026-01-01', '2026-02-28', '2026-05-10'] as const

const themeArb = fc.constantFrom('light' as const, 'dark' as const, 'system' as const)
const accentArb = fc.constantFrom('indigo' as const, 'sage' as const, 'terracotta' as const)
const fontArb = fc.constantFrom('sans' as const, 'serif' as const, 'system' as const)
const fontSizeArb = fc.constantFrom('sm' as const, 'md' as const, 'lg' as const, 'xl' as const)
const langArb = fc.constantFrom('en' as const, 'ja' as const)

const validLocalPreferencesArb: fc.Arbitrary<LocalPreferences> = fc.record(
  {
    theme: themeArb,
    accent: accentArb,
    font: fontArb,
    fontSize: fontSizeArb,
    language: langArb,
    autoSave: fc.boolean(),
  },
  { requiredKeys: [] },
)

type Op =
  | { kind: 'clientSave'; date: string; content: string; force: boolean }
  | { kind: 'clientDelete'; date: string }
  | { kind: 'externalWriteTxt'; date: string; content: string }
  | { kind: 'externalWriteMd'; date: string; content: string }
  | { kind: 'externalDelete'; date: string }
  | { kind: 'setPermission'; granted: boolean }

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant('clientSave' as const),
    date: fc.constantFrom(...SAMPLE_DATES),
    content: diaryTextArb,
    force: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('clientDelete' as const),
    date: fc.constantFrom(...SAMPLE_DATES),
  }),
  fc.record({
    kind: fc.constant('externalWriteTxt' as const),
    date: fc.constantFrom(...SAMPLE_DATES),
    content: diaryTextArb,
  }),
  fc.record({
    kind: fc.constant('externalWriteMd' as const),
    date: fc.constantFrom(...SAMPLE_DATES),
    content: diaryTextArb,
  }),
  fc.record({
    kind: fc.constant('externalDelete' as const),
    date: fc.constantFrom(...SAMPLE_DATES),
  }),
  fc.record({
    kind: fc.constant('setPermission' as const),
    granted: fc.boolean(),
  }),
)

describe('localFolderStorage property-based tests', () => {
  it('round-trips valid diary filenames and rejects malformed or non-calendar filenames', async () => {
    await fc.assert(
      fc.property(validYmdArb, date => {
        expect(isValidYmd(date)).toBe(true)
        const filename = entryFilenameForDate(date)
        expect(parseEntryFilename(filename)).toEqual({ date })
      }),
      pbtParams(200),
    )

    await fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 40 }),
          fc.constantFrom(
            '../diary-2026-01-01.txt',
            'diary-2026-02-29.txt',
            'diary-2026-04-31.txt',
            'diary-2026-00-10.txt',
            'diary-2026-13-01.txt',
            'diary-2026-01-01.txt.bak',
            'diary-2026-01-01.json',
          ),
        ),
        raw => {
          const parsed = parseEntryFilename(raw)
          if (parsed !== null) {
            expect(isValidYmd(parsed.date)).toBe(true)
            expect(raw).toBe(entryFilenameForDate(parsed.date))
          }
        },
      ),
      pbtParams(300),
    )
  })

  it('sanitizes arbitrary preference objects idempotently and matches Drive parsePreferences on shared fields', async () => {
    await fc.assert(
      fc.property(
        fc.dictionary(
          fc.oneof(
            fc.constantFrom('theme', 'accent', 'font', 'fontSize', 'writingLanguage', 'language', 'holidayCountry', 'autoSave', '__proto__', 'constructor'),
            fc.string({ maxLength: 20 }),
          ),
          fc.anything({ maxDepth: 2 }),
        ),
        raw => {
          const localParsed = parseLocalPreferences(raw)
          const driveParsed = parsePreferences(raw)
          // Idempotent
          expect(parseLocalPreferences(localParsed)).toEqual(localParsed)
          // Shared keys match Drive schema exactly
          const { autoSave: _autoSave, ...shared } = localParsed
          void _autoSave
          expect(shared).toEqual(driveParsed)
        },
      ),
      pbtParams(200),
    )

    await fc.assert(
      fc.property(fc.oneof(fc.constant(null), fc.array(fc.anything()), fc.string(), fc.integer(), fc.boolean()), invalid => {
        expect(() => parseLocalPreferences(invalid)).toThrow()
      }),
      pbtParams(100),
    )
  })

  it('round-trips milestones.json and settings.json cleanly on disk', async () => {
    const milestoneArb: fc.Arbitrary<Milestone> = fc.record({
      id: fc.string({ minLength: 1, maxLength: 16 }),
      label: fc.string({ minLength: 1, maxLength: 40 }),
      date: validYmdArb,
      showBadge: fc.option(fc.boolean(), { nil: undefined }),
      emoji: fc.option(fc.constantFrom('🎀', '🎂', '🌿', '✈️'), { nil: undefined }),
      recurring: fc.option(fc.boolean(), { nil: undefined }),
    })

    await fc.assert(
      fc.asyncProperty(
        fc.array(milestoneArb, { maxLength: 12 }),
        validLocalPreferencesArb,
        async (milestones, prefs) => {
          const mock = createMockDirectoryHandle('pbt-meta')
          await writeLocalMilestones(mock.handle, milestones)
          const readMs = await readLocalMilestones(mock.handle)
          expect(readMs).toEqual(normalizeMilestones(milestones))

          await writeLocalPreferences(mock.handle, prefs)
          const readPrefs = await readLocalPreferences(mock.handle)
          expect(readPrefs).toEqual(prefs)
        },
      ),
      pbtParams(60),
    )
  })

  it('preserves conflict safety, .txt/.md consistency, and permission boundaries across random operation sequences', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 25 }), async ops => {
        const mock = createMockDirectoryHandle('pbt-diary')
        // Track what the client believes the version is per date.
        const clientVersion = new Map<string, string | null>()
        let permGranted = true

        const snapshotFiles = () =>
          Array.from(mock.files.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, v.content, v.lastModified] as const)

        for (const op of ops) {
          if (op.kind === 'setPermission') {
            permGranted = op.granted
            mock.setPermission(op.granted ? 'granted' : 'prompt')
            continue
          }

          if (op.kind === 'externalWriteTxt') {
            mock.writeExternal(entryFilenameForDate(op.date), op.content)
            continue
          }

          if (op.kind === 'externalWriteMd') {
            mock.writeExternal(`diary-${op.date}.md`, op.content)
            continue
          }

          if (op.kind === 'externalDelete') {
            mock.files.delete(entryFilenameForDate(op.date))
            mock.files.delete(`diary-${op.date}.md`)
            continue
          }

          if (permGranted && mock.files.has(`diary-${op.date}.md`)) {
            const before = snapshotFiles()
            const action = op.kind === 'clientSave'
              ? saveLocalEntry(mock.handle, op.date, op.content, clientVersion.get(op.date) ?? null, op.force)
              : deleteLocalEntry(mock.handle, op.date, clientVersion.get(op.date) ?? undefined)
            await expect(action).rejects.toBeInstanceOf(UnsupportedDiaryFormatError)
            expect(snapshotFiles()).toEqual(before)
            continue
          }

          if (op.kind === 'clientSave') {
            const beforeDisk = snapshotFiles()
            const baseVer = clientVersion.get(op.date) ?? null

            if (!permGranted) {
              await expect(saveLocalEntry(mock.handle, op.date, op.content, baseVer, op.force))
                .rejects.toBeInstanceOf(LocalFolderPermissionError)
              expect(snapshotFiles()).toEqual(beforeDisk)
              continue
            }

            const existing = await readLocalEntry(mock.handle, op.date)
            const versionMismatch = existing !== null && (baseVer === null || existing.meta.version !== baseVer)
            const shouldConflict = !op.force && (existing === null ? baseVer !== null : versionMismatch && existing.entry.content !== op.content)

            if (shouldConflict) {
              await expect(saveLocalEntry(mock.handle, op.date, op.content, baseVer, op.force))
                .rejects.toBeInstanceOf(EntryConflictError)
              // Disk must remain untouched on conflict
              expect(snapshotFiles()).toEqual(beforeDisk)
            } else {
              const saved = await saveLocalEntry(mock.handle, op.date, op.content, baseVer, op.force)
              clientVersion.set(op.date, saved.meta.version ?? null)
              if (!op.force && existing && versionMismatch) {
                expect(saved).toEqual(existing)
                expect(snapshotFiles()).toEqual(beforeDisk)
                continue
              }
              const filename = existing?.meta.name ?? entryFilenameForDate(op.date)
              expect(saved.meta.name).toBe(filename)
              const reloaded = await readLocalEntry(mock.handle, op.date)
              expect(reloaded?.entry.content).toBe(op.content)
              expect(reloaded?.meta.name).toBe(filename)
            }
            continue
          }

          if (op.kind === 'clientDelete') {
            const beforeDisk = snapshotFiles()
            const baseVer = clientVersion.get(op.date) ?? undefined

            if (!permGranted) {
              await expect(deleteLocalEntry(mock.handle, op.date, baseVer))
                .rejects.toBeInstanceOf(LocalFolderPermissionError)
              expect(snapshotFiles()).toEqual(beforeDisk)
              continue
            }

            const existing = await readLocalEntry(mock.handle, op.date)
            const shouldConflict = existing !== null && existing.meta.version !== baseVer

            if (shouldConflict) {
              await expect(deleteLocalEntry(mock.handle, op.date, baseVer))
                .rejects.toBeInstanceOf(EntryConflictError)
              expect(snapshotFiles()).toEqual(beforeDisk)
            } else {
              await deleteLocalEntry(mock.handle, op.date, baseVer)
              clientVersion.set(op.date, null)
              expect(await readLocalEntry(mock.handle, op.date)).toBeNull()
            }
          }
        }

        // Final consistency invariant: listLocalEntries agrees with readLocalEntry for every date.
        mock.setPermission('granted')
        const listing = await listLocalEntries(mock.handle)
        for (const date of SAMPLE_DATES) {
          if (mock.files.has(`diary-${date}.md`)) {
            expect(listing.unsupportedDates).toContain(date)
            expect(listing.filesByDate.has(date)).toBe(false)
            await expect(readLocalEntry(mock.handle, date)).rejects.toBeInstanceOf(UnsupportedDiaryFormatError)
            continue
          }
          const read = await readLocalEntry(mock.handle, date)
          const listedFile = listing.filesByDate.get(date)
          if (read === null) {
            expect(listedFile).toBeUndefined()
          } else {
            expect(listedFile).toBe(read.meta.name)
          }
        }
      }),
      pbtParams(80),
    )
  })
})

describe('local entry write invariants', () => {
  it('only the first save or delete can commit against a shared snapshot', async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), validYmdArb, diaryTextArb,
      async (scheduler, date, text) => {
        const { handle } = createMockDirectoryHandle()
        const { meta } = await saveLocalEntry(handle, date, text, null)
        const edited = text + '!'
        const arrivals: string[] = []
        const save = scheduler.schedule(Promise.resolve(), 'save')
          .then(() => {
            arrivals.push('save')
            return saveLocalEntry(handle, date, edited, meta.version!)
          })
        const remove = scheduler.schedule(Promise.resolve(), 'delete')
          .then(() => {
            arrivals.push('delete')
            return deleteLocalEntry(handle, date, meta.version, meta.id)
          })
        const [write, deletion] = await scheduler.waitFor(Promise.allSettled([save, remove]))
        const disk = await readLocalEntry(handle, date)
        expect(write.status === 'fulfilled').toBe(arrivals[0] === 'save')
        if (write.status === 'fulfilled') {
          expect(deletion).toMatchObject({ status: 'rejected', reason: expect.any(EntryConflictError) })
          expect(disk?.entry.content).toBe(edited)
        } else {
          expect(write.reason).toBeInstanceOf(EntryConflictError)
          expect(deletion.status).toBe('fulfilled')
          expect(disk).toBeNull()
        }
      }), pbtParams(60))
  })

  it('round-trips through the UTF-8 byte limit and rejects overflow without mutation', async () => {
    const limit = 5 * 1024 * 1024
    await fc.assert(fc.asyncProperty(fc.string({ unit: 'binary', maxLength: 64 }), async suffix => {
      const date = SAMPLE_DATES[0]
      const { handle, files } = createMockDirectoryHandle()
      const filename = entryFilenameForDate(date)
      const padding = limit - Buffer.byteLength(suffix, 'utf8')
      for (const offset of [-1, 0, 1]) {
        const content = 'x'.repeat(padding + offset) + suffix
        if (offset > 0) {
          const before = files.get(filename)
          await expect(saveLocalEntry(handle, date, content, null, true)).rejects.toBeInstanceOf(LocalFileTooLargeError)
          expect(files.get(filename)).toBe(before)
        } else {
          await saveLocalEntry(handle, date, content, null, true)
          expect((await readLocalEntry(handle, date))?.entry.content).toBe(content)
        }
      }
    }), pbtParams(4))
  }, 30_000)
})

describe('isFileSystemAccessSupported mobile/desktop invariants', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const desktopNavigatorArb = fc.record({
    userAgent: fc.constantFrom(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36',
      'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36',
    ),
    platform: fc.constantFrom('Win32', 'MacIntel', 'Linux x86_64'),
    maxTouchPoints: fc.integer({ min: 0, max: 10 }),
    mobileHint: fc.constantFrom<boolean | undefined>(false, undefined),
  }).filter(nav => !(nav.platform === 'MacIntel' && nav.maxTouchPoints > 1))

  const mobileNavigatorArb = fc.oneof(
    fc.record({
      userAgent: fc.constantFrom(
        'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/132.0.0.0 Mobile Safari/537.36',
        'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36',
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
        'Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
      ),
      platform: fc.constantFrom('Linux armv81', 'iPhone', 'iPad'),
      maxTouchPoints: fc.integer({ min: 1, max: 10 }),
      mobileHint: fc.constantFrom<boolean | undefined>(true, false, undefined),
    }),
    // iPadOS desktop-mode UA with touch points > 1
    fc.record({
      userAgent: fc.constant('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'),
      platform: fc.constant('MacIntel'),
      maxTouchPoints: fc.integer({ min: 2, max: 10 }),
      mobileHint: fc.constantFrom<boolean | undefined>(false, undefined),
    }),
    // Any UA where Client Hints explicitly flags mobile: true
    fc.record({
      userAgent: fc.string({ maxLength: 60 }),
      platform: fc.constantFrom('Win32', 'MacIntel', 'Linux armv81'),
      maxTouchPoints: fc.integer({ min: 0, max: 10 }),
      mobileHint: fc.constant(true),
    }),
  )

  it('matches showDirectoryPicker presence on desktop and always disables on mobile', async () => {
    await fc.assert(
      fc.property(
        fc.boolean(),
        fc.oneof(
          desktopNavigatorArb.map(nav => ({ ...nav, expectedMobile: false })),
          mobileNavigatorArb.map(nav => ({ ...nav, expectedMobile: true })),
        ),
        (hasPicker, nav) => {
          vi.stubGlobal('navigator', {
            userAgent: nav.userAgent,
            platform: nav.platform,
            maxTouchPoints: nav.maxTouchPoints,
            ...(nav.mobileHint !== undefined ? { userAgentData: { mobile: nav.mobileHint } } : {}),
          })
          vi.stubGlobal(
            'window',
            hasPicker ? { showDirectoryPicker: vi.fn() } : {},
          )

          expect(isMobileBrowser()).toBe(nav.expectedMobile)
          expect(isFileSystemAccessSupported()).toBe(!nav.expectedMobile && hasPicker)
        },
      ),
      pbtParams(200),
    )
  })
})
