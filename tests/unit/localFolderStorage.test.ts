import { describe, expect, test, vi, beforeEach } from 'vitest'
import {
  clearSavedLocalFolderHandle,
  deleteLocalEntry,
  entryFilenameForDate,
  getSavedLocalFolderHandle,
  isFileSystemAccessSupported,
  isValidYmd,
  listLocalEntries,
  LocalFolderPermissionError,
  LocalFileTooLargeError,
  MILESTONES_FILENAME,
  parseEntryFilename,
  pickLocalFolder,
  queryLocalFolderPermission,
  readLocalEntry,
  readLocalMilestones,
  readLocalPreferences,
  readRememberedFolderNameHint,
  requestLocalFolderPermission,
  saveLocalEntry,
  saveLocalFolderHandle,
  SETTINGS_FILENAME,
  writeLocalMilestones,
  writeLocalPreferences,
} from '../../src/lib/localFolderStorage'
import { EntryConflictError } from '../../src/lib/diaryErrors'
import { createMockDirectoryHandle } from './_helpers/mockDirectoryHandle'

describe('localFolderStorage filename & date helpers', () => {
  test('validates calendar dates and parses diary filenames', () => {
    expect(isValidYmd('2026-02-28')).toBe(true)
    expect(isValidYmd('2024-02-29')).toBe(true)
    expect(isValidYmd('2026-02-29')).toBe(false)
    expect(isValidYmd('2026-13-01')).toBe(false)

    expect(parseEntryFilename('diary-2026-12-16.txt')).toEqual({ date: '2026-12-16', ext: 'txt' })
    expect(parseEntryFilename('diary-2026-12-16.md')).toEqual({ date: '2026-12-16', ext: 'md' })
    expect(parseEntryFilename('diary-2026-02-31.txt')).toBeNull()
    expect(parseEntryFilename('notes.txt')).toBeNull()
    expect(entryFilenameForDate('2026-12-16')).toBe('diary-2026-12-16.txt')
  })
})

describe('localFolderStorage file operations', () => {
  test('lists valid entries sorted descending and prefers .txt over legacy .md', async () => {
    const mock = createMockDirectoryHandle('diary', {
      'diary-2026-01-01.txt': 'New Year',
      'diary-2026-01-02.md': 'Legacy markdown',
      'diary-2026-01-02.txt': 'Canonical text',
      'diary-2026-01-03.md': 'Only markdown',
      'README.txt': 'ignored',
      'milestones.json': '[]',
    })

    const listing = await listLocalEntries(mock.handle)
    expect(listing.dates).toEqual(['2026-01-03', '2026-01-02', '2026-01-01'])
    expect(listing.filesByDate.get('2026-01-02')).toBe('diary-2026-01-02.txt')
    expect(listing.filesByDate.get('2026-01-03')).toBe('diary-2026-01-03.md')

    const canonical = await readLocalEntry(mock.handle, '2026-01-02')
    expect(canonical?.entry.content).toBe('Canonical text')
    const legacy = await readLocalEntry(mock.handle, '2026-01-03')
    expect(legacy?.entry.content).toBe('Only markdown')
  })

  test('saves entries, migrates legacy .md to .txt, and detects external edits', async () => {
    const mock = createMockDirectoryHandle('diary', {
      'diary-2026-05-10.md': 'Old markdown body',
    })

    const initial = await readLocalEntry(mock.handle, '2026-05-10')
    expect(initial?.meta.name).toBe('diary-2026-05-10.md')

    // Saving migrates .md -> .txt and removes legacy .md
    const saved = await saveLocalEntry(mock.handle, '2026-05-10', 'Updated body', initial!.meta.version ?? null)
    expect(saved.meta.name).toBe('diary-2026-05-10.txt')
    expect(mock.files.has('diary-2026-05-10.txt')).toBe(true)
    expect(mock.files.has('diary-2026-05-10.md')).toBe(false)

    // External modification triggers EntryConflictError when saving with stale version
    mock.writeExternal('diary-2026-05-10.txt', 'Edited outside Linger')
    await expect(
      saveLocalEntry(mock.handle, '2026-05-10', 'My local edit', saved.meta.version ?? null),
    ).rejects.toBeInstanceOf(EntryConflictError)

    // Force save overwrites after conflict resolution
    const forced = await saveLocalEntry(mock.handle, '2026-05-10', 'Resolved text', saved.meta.version ?? null, true)
    expect(forced.entry.content).toBe('Resolved text')
    expect(mock.files.get('diary-2026-05-10.txt')?.content).toBe('Resolved text')
  })

  test('deletes entries and guards against stale version deletion', async () => {
    const mock = createMockDirectoryHandle('diary', {
      'diary-2026-06-01.txt': 'To delete',
    })
    const loaded = await readLocalEntry(mock.handle, '2026-06-01')
    mock.writeExternal('diary-2026-06-01.txt', 'Changed externally')

    await expect(deleteLocalEntry(mock.handle, '2026-06-01', loaded!.meta.version)).rejects.toBeInstanceOf(EntryConflictError)

    const fresh = await readLocalEntry(mock.handle, '2026-06-01')
    await deleteLocalEntry(mock.handle, '2026-06-01', fresh!.meta.version)
    expect(mock.files.has('diary-2026-06-01.txt')).toBe(false)
  })

  test('reads and writes milestones.json (with legacy anniversaries.json fallback) and settings.json', async () => {
    const mock = createMockDirectoryHandle('diary', {
      'anniversaries.json': JSON.stringify([{ id: 'm1', label: 'Birthday', date: '2020-04-01' }]),
    })

    const loadedMilestones = await readLocalMilestones(mock.handle)
    expect(loadedMilestones).toHaveLength(1)
    expect(loadedMilestones[0].label).toBe('Birthday')

    await writeLocalMilestones(mock.handle, [
      ...loadedMilestones,
      { id: 'm2', label: 'Trip', date: '2026-08-15', recurring: false },
    ])
    expect(mock.files.has(MILESTONES_FILENAME)).toBe(true)
    const afterMilestones = await readLocalMilestones(mock.handle)
    expect(afterMilestones).toHaveLength(2)

    expect(await readLocalPreferences(mock.handle)).toBeNull()
    await writeLocalPreferences(mock.handle, { theme: 'dark', accent: 'sage', font: 'serif', fontSize: 'lg', language: 'ja', autoSave: true })
    expect(mock.files.has(SETTINGS_FILENAME)).toBe(true)
    const loadedPrefs = await readLocalPreferences(mock.handle)
    expect(loadedPrefs).toEqual({ theme: 'dark', accent: 'sage', font: 'serif', fontSize: 'lg', language: 'ja', autoSave: true })
  })

  test('surfaces LocalFolderPermissionError when folder permission is revoked', async () => {
    const mock = createMockDirectoryHandle('diary', { 'diary-2026-01-01.txt': 'hi' }, 'prompt')
    expect(await queryLocalFolderPermission(mock.handle)).toBe('prompt')
    await expect(listLocalEntries(mock.handle)).rejects.toBeInstanceOf(LocalFolderPermissionError)

    mock.setNextRequestPermission('granted')
    expect(await requestLocalFolderPermission(mock.handle)).toBe(true)
    expect((await listLocalEntries(mock.handle)).dates).toEqual(['2026-01-01'])
  })
})

describe('localFolderStorage picker & remembered hint', () => {
  beforeEach(() => {
    localStorage.clear()
    delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker
  })

  test('feature-detects showDirectoryPicker and handles picker cancel gracefully', async () => {
    expect(isFileSystemAccessSupported()).toBe(false)

    const picker = vi.fn().mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
    ;(window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker = picker
    expect(isFileSystemAccessSupported()).toBe(true)
    expect(await pickLocalFolder()).toBeNull()

    const mock = createMockDirectoryHandle('OfflineJournal')
    picker.mockResolvedValueOnce(mock.handle)
    const picked = await pickLocalFolder()
    expect(picked?.name).toBe('OfflineJournal')
    expect(readRememberedFolderNameHint()).toBe('OfflineJournal')

    await clearSavedLocalFolderHandle()
    expect(readRememberedFolderNameHint()).toBeNull()
  })

  test('saveLocalFolderHandle and getSavedLocalFolderHandle update hint even without IDB', async () => {
    const mock = createMockDirectoryHandle('LocalNotes')
    await saveLocalFolderHandle(mock.handle)
    expect(readRememberedFolderNameHint()).toBe('LocalNotes')
    // jsdom has no native indexedDB unless polyfilled, so getSavedLocalFolderHandle returns null cleanly
    const restored = await getSavedLocalFolderHandle()
    expect(restored === null || restored.name === 'LocalNotes').toBe(true)
  })
})

describe('local entry write safety', () => {
  const date = '2026-12-16'
  const txt = entryFilenameForDate(date)
  const md = entryFilenameForDate(date, 'md')

  test('concurrent writers cannot both commit against the same version', async () => {
    const { handle } = createMockDirectoryHandle()
    const base = await saveLocalEntry(handle, date, 'initial', null)
    const results = await Promise.allSettled(['first', 'second'].map(content =>
      saveLocalEntry(handle, date, content, base.meta.version!)))
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected'])
    expect(results[1]).toMatchObject({ reason: expect.any(EntryConflictError) })
    expect((await readLocalEntry(handle, date))?.entry.content).toBe('first')
  })

  test('a stale save cannot resurrect a deleted entry', async () => {
    const { handle, files } = createMockDirectoryHandle()
    const base = await saveLocalEntry(handle, date, 'initial', null)
    await deleteLocalEntry(handle, date, base.meta.version)
    await expect(saveLocalEntry(handle, date, 'edit', base.meta.version!)).rejects.toBeInstanceOf(EntryConflictError)
    expect(files.size).toBe(0)
  })

  test('rejects ambiguous deletes without touching either file', async () => {
    const { handle, files } = createMockDirectoryHandle('Diary', { [txt]: 'A', [md]: 'B' })
    const base = await readLocalEntry(handle, date)
    await expect(deleteLocalEntry(handle, date, base!.meta.version)).rejects.toBeInstanceOf(EntryConflictError)
    expect(files.get(txt)?.content).toBe('A')
    expect(files.get(md)?.content).toBe('B')
  })

  test('checks UTF-8 bytes even on forced saves before touching the file', async () => {
    const { handle, files } = createMockDirectoryHandle('Diary', { [txt]: 'original' })
    const content = '日'.repeat(Math.ceil(5 * 1024 * 1024 / 3))
    await expect(saveLocalEntry(handle, date, content, null, true)).rejects.toBeInstanceOf(LocalFileTooLargeError)
    expect(files.get(txt)?.content).toBe('original')
  })
})
