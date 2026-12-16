// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import { useLocalDiary } from '../../src/hooks/useLocalDiary'
import { createMockDirectoryHandle } from './_helpers/mockDirectoryHandle'

describe('useLocalDiary', () => {
  test('loads entries, milestones, and settings.json from folder with zero network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const mock = createMockDirectoryHandle('Journal', {
      'diary-2026-12-15.txt': 'Walked through the park and watched sunset.',
      'diary-2026-12-16.txt': 'Made pour-over coffee and wrote diary notes.',
      'milestones.json': JSON.stringify([{ id: 'm1', label: 'Anniversary', date: '2024-12-16' }]),
      'settings.json': JSON.stringify({ theme: 'dark', font: 'serif', autoSave: true }),
    })

    const onPreferencesLoaded = vi.fn()
    const { result } = renderHook(() =>
      useLocalDiary({ handle: mock.handle, onPreferencesLoaded }),
    )

    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
    expect(result.current.dates).toEqual(['2026-12-16', '2026-12-15'])
    expect(result.current.milestones).toHaveLength(1)
    expect(onPreferencesLoaded).toHaveBeenCalledWith({ theme: 'dark', font: 'serif', autoSave: true })

    // Search works completely offline across all local files
    const searchRes = await result.current.search('coffee')
    expect(searchRes.results.map(r => r.date)).toEqual(['2026-12-16'])
    expect(searchRes.unindexedCount).toBe(0)

    // Save creates a new entry on disk and updates dates
    const saved = await act(async () =>
      result.current.save('2026-12-17', 'Fresh offline entry', null),
    )
    expect(saved.meta.name).toBe('diary-2026-12-17.txt')
    expect(mock.files.get('diary-2026-12-17.txt')?.content).toBe('Fresh offline entry')
    expect(result.current.dates[0]).toBe('2026-12-17')

    // Preferences updates persist to settings.json
    act(() => {
      result.current.updatePreferences({ accent: 'terracotta' }, { theme: 'dark', font: 'serif', autoSave: true })
    })
    await waitFor(() => {
      const raw = mock.files.get('settings.json')?.content
      expect(raw && JSON.parse(raw).accent).toBe('terracotta')
    })

    // Milestones updates persist to milestones.json
    act(() => {
      result.current.addMilestone('Launch', '2026-12-16', '🚀', false)
    })
    await waitFor(() => {
      const raw = mock.files.get('milestones.json')?.content
      expect(raw && JSON.parse(raw)).toHaveLength(2)
    })

    // Delete removes the file and updates dates
    await act(async () => {
      await result.current.remove('2026-12-17', { fileId: saved.meta.id, baseVersion: saved.meta.version! })
    })
    expect(mock.files.has('diary-2026-12-17.txt')).toBe(false)
    expect(result.current.dates).toEqual(['2026-12-16', '2026-12-15'])

    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  test('generation fence drops stale in-flight saves after switching folders', async () => {
    const folderA = createMockDirectoryHandle('FolderA', {
      'diary-2026-12-01.txt': 'Entry in A',
    })
    const folderB = createMockDirectoryHandle('FolderB', {
      'diary-2026-12-02.txt': 'Entry in B',
    })

    // Hold FolderA's write open until we switch to FolderB.
    let releaseFolderAWrite!: () => void
    const origGetFileHandle = folderA.handle.getFileHandle.bind(folderA.handle)
    folderA.handle.getFileHandle = async (name, options) => {
      const fh = await origGetFileHandle(name, options)
      if (!options?.create) return fh
      const origCreateWritable = fh.createWritable.bind(fh)
      return {
        ...fh,
        createWritable: async () => {
          const writable = await origCreateWritable()
          return {
            ...writable,
            close: async () => {
              await new Promise<void>(resolve => { releaseFolderAWrite = resolve })
              await writable.close()
            },
          }
        },
      } as unknown as FileSystemFileHandle
    }

    const { result, rerender } = renderHook(
      ({ handle }) => useLocalDiary({ handle }),
      { initialProps: { handle: folderA.handle } },
    )
    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
    expect(result.current.dates).toEqual(['2026-12-01'])

    // Start saving into FolderA, then switch to FolderB before FolderA's write finishes.
    const savePromise = result.current.save('2026-12-10', 'Late save to A', null)
    await waitFor(() => expect(releaseFolderAWrite).toBeTypeOf('function'))

    rerender({ handle: folderB.handle })
    await waitFor(() => expect(result.current.dates).toEqual(['2026-12-02']))

    releaseFolderAWrite()
    await savePromise

    // FolderA received the write on disk, but FolderB's in-memory state must stay unpolluted.
    expect(folderA.files.get('diary-2026-12-10.txt')?.content).toBe('Late save to A')
    expect(folderB.files.has('diary-2026-12-10.txt')).toBe(false)
    expect(result.current.dates).toEqual(['2026-12-02'])
  })

  test('serializes rapid settings.json writes in FIFO order so older writes cannot revert newer settings', async () => {
    const mock = createMockDirectoryHandle('OrderedSettings')
    const writeStarts: string[] = []
    const origGetFileHandle = mock.handle.getFileHandle.bind(mock.handle)
    let firstWrite = true
    mock.handle.getFileHandle = async (name, options) => {
      const fh = await origGetFileHandle(name, options)
      if (name !== 'settings.json' || !options?.create) return fh
      const origCreateWritable = fh.createWritable.bind(fh)
      const delayMs = firstWrite ? 40 : 5
      firstWrite = false
      return {
        ...fh,
        createWritable: async () => {
          const writable = await origCreateWritable()
          let writtenText = ''
          return {
            ...writable,
            write: async (data: string) => {
              writtenText = String(data)
              writeStarts.push(JSON.parse(writtenText).theme)
              await new Promise(resolve => setTimeout(resolve, delayMs))
              await writable.write(data)
            },
            close: async () => writable.close(),
          }
        },
      } as unknown as FileSystemFileHandle
    }

    const { result } = renderHook(() => useLocalDiary({ handle: mock.handle }))
    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))

    act(() => {
      result.current.updatePreferences({ theme: 'dark' })
      result.current.updatePreferences({ theme: 'light' })
    })

    await waitFor(() => {
      expect(writeStarts).toEqual(['dark', 'light'])
      const raw = mock.files.get('settings.json')?.content
      expect(raw && JSON.parse(raw).theme).toBe('light')
    })
  })
})

test('a removal in another same-named directory cannot evict an existing file', async () => {
  let receive!: (event: { data: unknown }) => void
  vi.stubGlobal('BroadcastChannel', class {
    addEventListener(_: string, fn: typeof receive) { receive = fn }
    removeEventListener() {}
    close() {}
  })
  const date = '2026-12-16'
  const mock = createMockDirectoryHandle('Diary', { [`diary-${date}.txt`]: 'present' })
  const { result, unmount } = renderHook(() => useLocalDiary({ handle: mock.handle }))
  try {
    await waitFor(() => expect(result.current.dates).toEqual([date]))
    const notify = () => act(async () => {
      receive({ data: { type: 'LOCAL_DIARY_REMOVED', folderName: 'Diary', date } })
      await new Promise(resolve => setTimeout(resolve, 10))
    })
    await notify()
    expect(result.current.dates).toEqual([date])
    mock.files.clear()
    await notify()
    expect(result.current.dates).toEqual([])
  } finally {
    unmount()
    vi.unstubAllGlobals()
  }
})

test('import reports a conflict if the file changes after the initial read', async () => {
  const date = '2026-12-16'
  const filename = `diary-${date}.txt`
  const mock = createMockDirectoryHandle('Diary', { [filename]: 'old' })
  const { result } = renderHook(() => useLocalDiary({ handle: mock.handle }))
  await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
  await result.current.search('old')
  const get = mock.handle.getFileHandle.bind(mock.handle)
  let reads = 0
  mock.handle.getFileHandle = async (name, options) => {
    if (name === filename && ++reads === 2) mock.writeExternal(name, 'concurrent edit')
    return get(name, options)
  }
  const report = await act(async () => result.current.importAll([{ date, content: 'imported' }]))
  expect(report).toEqual({ imported: [], skipped: [], failed: [date] })
  expect(mock.files.get(filename)?.content).toBe('concurrent edit')
})

test('export aborts when switching folders between reads, even with identical names', async () => {
  const dates = ['2026-12-15', '2026-12-16']
  const first = createMockDirectoryHandle('Diary', { 'diary-2026-12-15.txt': 'first' })
  const second = createMockDirectoryHandle('Diary', { 'diary-2026-12-16.txt': 'second' })
  const { result, rerender } = renderHook(handle => useLocalDiary({ handle }), { initialProps: first.handle })
  await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
  const progress = vi.fn(() => rerender(second.handle))
  await expect(result.current.exportAll(dates, progress)).rejects.toMatchObject({ name: 'AbortError' })
  expect(progress).toHaveBeenCalledTimes(1)
})

test('refreshing the same folder during an export keeps the session valid', async () => {
  const dates = ['2026-12-15', '2026-12-16']
  const mock = createMockDirectoryHandle('Diary', {
    'diary-2026-12-15.txt': 'first',
    'diary-2026-12-16.txt': 'second',
  })
  const { result } = renderHook(() => useLocalDiary({ handle: mock.handle }))
  await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
  const report = await act(async () => {
    let refresh: Promise<void> | undefined
    const exported = await result.current.exportAll(dates, done => {
      if (done === 1) refresh = result.current.refresh()
    })
    await refresh
    return exported
  })
  expect(report.entries.map(entry => entry.content)).toEqual(['first', 'second'])
})
