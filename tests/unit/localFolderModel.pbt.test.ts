import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  entryFilenameForDate,
  getLocalRecoveryActions,
  isCorruptMetadataError,
  LocalMetadataCorruptError,
  MILESTONES_FILENAME,
  needsEntryReload,
  readLocalEntry,
  readLocalMilestones,
  readLocalPreferences,
  resolveRefreshAction,
  saveLocalEntry,
  SETTINGS_FILENAME,
  updateLocalPreferences,
  writeLocalMilestones,
  writeLocalPreferences,
  type EntryFileSignature,
} from '../../src/lib/localFolderStorage'
import { normalizeMilestones, type Milestone } from '../../src/types'
import { createMockDirectoryHandle } from './_helpers/mockDirectoryHandle'
import { diaryTextArb, pbtParams, validYmdArb } from './_helpers/pbt'

const corruptJsonArb = fc.oneof(
  fc.constant('{'),
  fc.constant('[unclosed'),
  fc.constant('not json at all'),
  fc.constant('{"theme": '),
  fc.string({ minLength: 1, maxLength: 60 }).filter(s => {
    try {
      JSON.parse(s)
      return false
    } catch {
      return true
    }
  }),
)

const themeArb = fc.constantFrom('light' as const, 'dark' as const, 'system' as const)
const fontArb = fc.constantFrom('sans' as const, 'serif' as const, 'system' as const)
const accentArb = fc.constantFrom('indigo' as const, 'sage' as const, 'terracotta' as const)

const fileSigArb: fc.Arbitrary<EntryFileSignature> = fc.record({
  lastModified: fc.integer({ min: 0, max: 2_000_000_000_000 }),
  size: fc.integer({ min: 0, max: 5 * 1024 * 1024 }),
  version: fc.option(fc.string({ minLength: 1, maxLength: 24 }), { nil: undefined }),
})

describe('local folder formal model invariants (Lean 4 + Z3)', () => {
  it('never silently overwrites corrupt milestones.json or settings.json unless explicitly forced', async () => {
    const milestoneArb: fc.Arbitrary<Milestone> = fc.record({
      id: fc.string({ minLength: 1, maxLength: 12 }),
      label: fc.string({ minLength: 1, maxLength: 30 }),
      date: validYmdArb,
    })

    await fc.assert(
      fc.asyncProperty(
        corruptJsonArb,
        fc.array(milestoneArb, { maxLength: 5 }),
        themeArb,
        async (corruptRaw, milestones, theme) => {
          const mock = createMockDirectoryHandle('corrupt-guard', {
            [MILESTONES_FILENAME]: corruptRaw,
            [SETTINGS_FILENAME]: corruptRaw,
          })

          await expect(writeLocalMilestones(mock.handle, milestones)).rejects.toBeInstanceOf(LocalMetadataCorruptError)
          expect(mock.files.get(MILESTONES_FILENAME)?.content).toBe(corruptRaw)

          await expect(writeLocalPreferences(mock.handle, { theme })).rejects.toBeInstanceOf(LocalMetadataCorruptError)
          expect(mock.files.get(SETTINGS_FILENAME)?.content).toBe(corruptRaw)

          await expect(updateLocalPreferences(mock.handle, { theme })).rejects.toSatisfy(isCorruptMetadataError)
          expect(mock.files.get(SETTINGS_FILENAME)?.content).toBe(corruptRaw)

          // Explicit forceOverwriteCorrupt recovers cleanly.
          await writeLocalMilestones(mock.handle, milestones, { forceOverwriteCorrupt: true })
          expect(await readLocalMilestones(mock.handle)).toEqual(normalizeMilestones(milestones))

          await writeLocalPreferences(mock.handle, { theme }, { forceOverwriteCorrupt: true })
          expect(await readLocalPreferences(mock.handle)).toEqual({ theme })
        },
      ),
      pbtParams(60),
    )
  })

  it('preserves concurrent disjoint preference edits under arbitrary interleaving', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        themeArb,
        fontArb,
        accentArb,
        fc.boolean(),
        async (scheduler, nextTheme, nextFont, initAccent, nextAutoSave) => {
          const mock = createMockDirectoryHandle('pref-merge')
          await writeLocalPreferences(mock.handle, { accent: initAccent })

          const editTheme = scheduler.schedule(Promise.resolve(), 'theme')
            .then(() => updateLocalPreferences(mock.handle, { theme: nextTheme }))
          const editFont = scheduler.schedule(Promise.resolve(), 'font')
            .then(() => updateLocalPreferences(mock.handle, { font: nextFont }))
          const editAutoSave = scheduler.schedule(Promise.resolve(), 'autoSave')
            .then(() => updateLocalPreferences(mock.handle, { autoSave: nextAutoSave }))

          await scheduler.waitFor(Promise.all([editTheme, editFont, editAutoSave]))
          const finalPrefs = await readLocalPreferences(mock.handle)
          expect(finalPrefs).toEqual({
            accent: initAccent,
            theme: nextTheme,
            font: nextFont,
            autoSave: nextAutoSave,
          })
        },
      ),
      pbtParams(60),
    )
  })

  it('detects same-millisecond content changes and never clobbers dirty entries during refresh', async () => {
    await fc.assert(
      fc.property(
        fc.boolean(),
        fc.option(fileSigArb, { nil: undefined }),
        fc.option(fileSigArb, { nil: null }),
        (dirty, cached, disk) => {
          const action = resolveRefreshAction(dirty, cached, disk)
          if (dirty) {
            expect(action).toBe('keep-dirty')
          } else if (disk === null) {
            expect(action).toBe('evict')
          } else if (cached === undefined) {
            expect(action).toBe('reload')
          } else if (
            cached.lastModified !== disk.lastModified ||
            cached.size !== disk.size ||
            (cached.version !== undefined && disk.version !== undefined && cached.version !== disk.version)
          ) {
            expect(action).toBe('reload')
          } else {
            expect(action).toBe('keep-cached')
          }
        },
      ),
      pbtParams(200),
    )

    // Explicit Z3 witness: same mtime, different size or version must trigger reload.
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2_000_000_000_000 }),
        fc.integer({ min: 0, max: 10000 }),
        fc.integer({ min: 1, max: 10000 }),
        (mtime, s1, delta) => {
          const cached: EntryFileSignature = { lastModified: mtime, size: s1, version: 'v1' }
          const diffSize: EntryFileSignature = { lastModified: mtime, size: s1 + delta, version: 'v1' }
          const diffVer: EntryFileSignature = { lastModified: mtime, size: s1, version: 'v2' }
          expect(needsEntryReload(cached, cached)).toBe(false)
          expect(needsEntryReload(cached, diffSize)).toBe(true)
          expect(needsEntryReload(cached, diffVer)).toBe(true)
        },
      ),
      pbtParams(100),
    )
  })

  it('guarantees a recovery/progress action when not actively saving, including not-found + dirty', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom<'permission' | 'not-found' | null>(null, 'permission', 'not-found'),
        fc.boolean(),
        fc.boolean(),
        (issue, dirty, saving) => {
          const actions = getLocalRecoveryActions(issue, dirty, saving)
          if (!saving) {
            expect(
              actions.canSave || actions.canReconnect || actions.canLeave || actions.canRescueDraft,
            ).toBe(true)
          }
          if (issue === 'not-found' && dirty && !saving) {
            expect(actions).toEqual({
              canSave: false,
              canReconnect: false,
              canLeave: false,
              canRescueDraft: true,
            })
          }
        },
      ),
      pbtParams(100),
    )
  })

  it('isolates concurrent diary saves across distinct folders for the same date', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        validYmdArb,
        diaryTextArb,
        diaryTextArb,
        async (scheduler, date, textA, textB) => {
          const folderA = createMockDirectoryHandle('Journal-A')
          const folderB = createMockDirectoryHandle('Journal-B')

          const writeA = scheduler.schedule(Promise.resolve(), 'folderA')
            .then(() => saveLocalEntry(folderA.handle, date, textA, null))
          const writeB = scheduler.schedule(Promise.resolve(), 'folderB')
            .then(() => saveLocalEntry(folderB.handle, date, textB, null))

          const [resA, resB] = await scheduler.waitFor(Promise.all([writeA, writeB]))
          expect(resA.entry.content).toBe(textA)
          expect(resB.entry.content).toBe(textB)
          expect((await readLocalEntry(folderA.handle, date))?.entry.content).toBe(textA)
          expect((await readLocalEntry(folderB.handle, date))?.entry.content).toBe(textB)
          expect(folderA.files.has(entryFilenameForDate(date))).toBe(true)
          expect(folderB.files.has(entryFilenameForDate(date))).toBe(true)
        },
      ),
      pbtParams(60),
    )
  })
})
