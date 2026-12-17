import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  clearSavedLocalFolderHandle,
  deleteLocalEntry,
  entryFilenameForDate,
  entryPathForDate,
  getSavedLocalFolderHandle,
  isFileSystemAccessSupported,
  isMobileBrowser,
  isValidYmd,
  listLocalEntries,
  LocalFolderPermissionError,
  LocalFileTooLargeError,
  UnsupportedDiaryFormatError,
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

    expect(parseEntryFilename('diary-2026-12-16.txt')).toEqual({ date: '2026-12-16' })
    expect(parseEntryFilename('diary-2026-12-16.md')).toBeNull()
    expect(parseEntryFilename('diary-2026-02-31.txt')).toBeNull()
    expect(parseEntryFilename('notes.txt')).toBeNull()
    expect(entryFilenameForDate('2026-12-16')).toBe('diary-2026-12-16.txt')
    expect(entryPathForDate('linger_diary', '2026-12-16')).toBe('linger_diary/diary-2026-12-16.txt')
    expect(entryPathForDate('linger_diary/', '2026-12-16')).toBe('linger_diary/diary-2026-12-16.txt')
    expect(entryPathForDate('linger_diary\\', '2026-12-16')).toBe('linger_diary/diary-2026-12-16.txt')
    expect(entryPathForDate('', '2026-12-16')).toBe('diary-2026-12-16.txt')
    expect(() => entryPathForDate('linger_diary', '2026-02-31')).toThrow()
  })
})

describe('localFolderStorage file operations', () => {
  test('reports unsupported dates and leaves unrelated text entries accessible', async () => {
    const mock = createMockDirectoryHandle('diary', {
      'diary-2026-01-01.txt': 'New Year',
      'diary-2026-01-02.md': 'Legacy markdown',
      'diary-2026-01-02.txt': 'Canonical text',
      'diary-2026-01-03.md': 'Only markdown',
      'README.txt': 'ignored',
      'milestones.json': '[]',
    })

    const listing = await listLocalEntries(mock.handle)
    expect(listing.dates).toEqual(['2026-01-01'])
    expect(listing.unsupportedDates).toEqual(['2026-01-02', '2026-01-03'])
    expect((await readLocalEntry(mock.handle, '2026-01-01'))?.entry.content).toBe('New Year')
    for (const date of listing.unsupportedDates) {
      await expect(readLocalEntry(mock.handle, date)).rejects.toBeInstanceOf(UnsupportedDiaryFormatError)
      await expect(saveLocalEntry(mock.handle, date, 'forced', null, true)).rejects.toBeInstanceOf(UnsupportedDiaryFormatError)
      await expect(deleteLocalEntry(mock.handle, date, 'version')).rejects.toBeInstanceOf(UnsupportedDiaryFormatError)
    }
    expect(mock.files.has('diary-2026-01-03.txt')).toBe(false)
    expect(mock.files.get('diary-2026-01-02.txt')?.content).toBe('Canonical text')
    expect(mock.files.get('diary-2026-01-02.md')?.content).toBe('Legacy markdown')
  })

  test('saves text entries and detects external edits', async () => {
    const mock = createMockDirectoryHandle('diary')
    const saved = await saveLocalEntry(mock.handle, '2026-05-10', 'Updated body', null)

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

  afterEach(() => {
    vi.unstubAllGlobals()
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

  test('disables File System Access support on mobile browsers even if showDirectoryPicker exists', () => {
    ;(window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker = vi.fn()
    const baseNav = window.navigator

    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv81',
      maxTouchPoints: 5,
    })
    expect(isMobileBrowser()).toBe(true)
    expect(isFileSystemAccessSupported()).toBe(false)

    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    })
    expect(isMobileBrowser()).toBe(true)
    expect(isFileSystemAccessSupported()).toBe(false)

    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36',
      platform: 'Win32',
      maxTouchPoints: 10,
      userAgentData: { mobile: false },
    })
    expect(isMobileBrowser()).toBe(false)
    expect(isFileSystemAccessSupported()).toBe(true)

    vi.stubGlobal('navigator', baseNav)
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

  test('checks UTF-8 bytes even on forced saves before touching the file', async () => {
    const { handle, files } = createMockDirectoryHandle('Diary', { [txt]: 'original' })
    const content = '日'.repeat(Math.ceil(5 * 1024 * 1024 / 3))
    await expect(saveLocalEntry(handle, date, content, null, true)).rejects.toBeInstanceOf(LocalFileTooLargeError)
    expect(files.get(txt)?.content).toBe('original')
  })
})

test('external edits during a staged write abort even a forced save', async () => {
  const date = '2026-12-16'
  const filename = entryFilenameForDate(date)
  const mock = createMockDirectoryHandle('Diary', { [filename]: 'before' })
  const get = mock.handle.getFileHandle.bind(mock.handle)
  mock.handle.getFileHandle = async (name, options) => {
    const file = await get(name, options)
    if (options?.create === false) mock.writeExternal(filename, 'external edit')
    return file
  }
  await expect(saveLocalEntry(mock.handle, date, 'my edit', null, true)).rejects.toBeInstanceOf(EntryConflictError)
  expect(mock.files.get(filename)?.content).toBe('external edit')
  expect(mock.files.size).toBe(1)
})

test('does not acknowledge a save overwritten immediately after close', async () => {
  const date = '2026-12-16'
  const filename = entryFilenameForDate(date)
  const mock = createMockDirectoryHandle('Diary', { [filename]: 'before' })
  const get = mock.handle.getFileHandle.bind(mock.handle)
  mock.handle.getFileHandle = async (name, options) => {
    const file = await get(name, options)
    const create = file.createWritable.bind(file)
    file.createWritable = async () => {
      const stream = await create()
      const close = stream.close.bind(stream)
      stream.close = async () => {
        await close()
        mock.writeExternal(filename, 'external edit')
      }
      return stream
    }
    return file
  }
  await expect(saveLocalEntry(mock.handle, date, 'mine', null, true)).rejects.toMatchObject({
    name: 'EntryConflictError', remote: { entry: { content: 'external edit' } },
  })
})
