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
})
