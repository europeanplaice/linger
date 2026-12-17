import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  UnsupportedDiaryFormatError,
  deleteLocalEntry,
  isNotFoundError,
  isPermissionError,
  listLocalEntries,
  readLocalEntry,
  readLocalMilestones,
  readLocalPreferences,
  saveLocalEntry,
  updateLocalPreferences,
  writeLocalMilestones,
  type LocalDirectoryHandle,
} from '../lib/localFolderStorage'
import { EntryConflictError } from '../lib/diaryErrors'
import type { LocalPreferences } from '../lib/preferencesSchema'
import { localMatchSnippet, rankSearchResults } from '../utils/diarySearch'
import { buildIndex, findSimilar, sharedTokens, updateIndex, type TfIdfDoc, type TfIdfIndex } from '../utils/tfidf'
import type { DiarySaveOptions, ImportResult, SearchResult } from './useDiary'
import {
  MAX_MILESTONE_BADGES,
  MAX_MILESTONES,
  type DiaryExportResult,
  type LoadedDiaryEntry,
  type Milestone,
} from '../types'

const LOCAL_SYNC_CHANNEL = 'linger_local_tab_sync'
const SCAN_BATCH_SIZE = 16

type LocalTabSyncEvent =
  | { type: 'LOCAL_DIARY_UPDATED'; folderName: string; date: string }
  | { type: 'LOCAL_DIARY_REMOVED'; folderName: string; date: string }
  | { type: 'LOCAL_MILESTONES_UPDATED'; folderName: string }
  | { type: 'LOCAL_PREFERENCES_UPDATED'; folderName: string }

interface WorkerBuildResponse {
  generation: number
  index: TfIdfIndex
}

function buildIndexInWorker(
  docs: TfIdfDoc[],
  generation: number,
  isCancelled: () => boolean,
): Promise<TfIdfIndex | null> {
  if (typeof Worker === 'undefined' || import.meta.env.MODE === 'test') {
    return Promise.resolve(buildIndex(docs))
  }
  return new Promise(resolve => {
    let worker: Worker
    try {
      worker = new Worker(new URL('../utils/tfidf.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      resolve(buildIndex(docs))
      return
    }
    const cleanup = () => {
      worker.onmessage = null
      worker.onerror = null
      worker.terminate()
    }
    worker.onmessage = (event: MessageEvent<WorkerBuildResponse>) => {
      cleanup()
      if (isCancelled() || event.data.generation !== generation) {
        resolve(null)
        return
      }
      resolve(event.data.index)
    }
    worker.onerror = () => {
      cleanup()
      if (isCancelled()) {
        resolve(null)
        return
      }
      resolve(buildIndex(docs))
    }
    worker.postMessage({ generation, docs })
  })
}

function generateMilestoneId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `local-ms-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export type LocalFolderIssue = 'permission' | 'not-found' | null

export interface UseLocalDiaryOptions {
  handle: LocalDirectoryHandle
  onExternalEntryChange?: (dates: string[]) => void
  onPreferencesLoaded?: (prefs: LocalPreferences) => void
}

export function useLocalDiary({ handle, onExternalEntryChange, onPreferencesLoaded }: UseLocalDiaryOptions) {
  const [loading, setLoading] = useState(true)
  const [freshListLoaded, setFreshListLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [unsupportedDates, setUnsupportedDates] = useState<string[]>([])
  const [folderIssue, setFolderIssue] = useState<LocalFolderIssue>(null)
  const [dates, setDates] = useState<string[]>([])
  const [entryLengths, setEntryLengths] = useState<Map<string, number>>(() => new Map())
  const [milestones, setMilestones] = useState<Milestone[]>([])
  const [preferences, setPreferences] = useState<LocalPreferences>({})
  const [preferencesLoaded, setPreferencesLoaded] = useState(false)
  const [preferencesFailed, setPreferencesFailed] = useState(false)
  const [tfidfVersion, setTfidfVersion] = useState(0)
  const [indexing, setIndexing] = useState(false)

  const handleRef = useRef(handle)
  handleRef.current = handle
  const onExternalEntryChangeRef = useRef(onExternalEntryChange)
  onExternalEntryChangeRef.current = onExternalEntryChange
  const onPreferencesLoadedRef = useRef(onPreferencesLoaded)
  onPreferencesLoadedRef.current = onPreferencesLoaded

  const datesRef = useRef<string[]>([])
  datesRef.current = dates
  const milestonesRef = useRef<Milestone[]>([])
  milestonesRef.current = milestones
  const preferencesRef = useRef<LocalPreferences>({})
  preferencesRef.current = preferences

  const contentMapRef = useRef<Map<string, string>>(new Map())
  const tfidfIndexRef = useRef<TfIdfIndex | null>(null)
  const generationRef = useRef(0)
  // A focus refresh replaces the scan, but keeps the same folder session.
  const folderSessionRef = useRef(0)
  const channelRef = useRef<BroadcastChannel | null>(null)
  const scanPromiseRef = useRef<Promise<void> | null>(null)
  const milestonesWriteQueueRef = useRef<Promise<void>>(Promise.resolve())
  const preferencesWriteQueueRef = useRef<Promise<void>>(Promise.resolve())

  const classifyFolderError = useCallback((err: unknown): boolean => {
    if (err instanceof UnsupportedDiaryFormatError) {
      setUnsupportedDates(prev => prev.includes(err.date) ? prev : [...prev, err.date])
      return true
    }
    if (isPermissionError(err)) {
      setFolderIssue('permission')
      return true
    }
    if (isNotFoundError(err)) {
      setFolderIssue('not-found')
      return true
    }
    return false
  }, [])

  const postLocalSync = useCallback((event: LocalTabSyncEvent) => {
    try {
      channelRef.current?.postMessage(event)
    } catch {
      // BroadcastChannel is best-effort.
    }
  }, [])

  const rebuildTfidf = useCallback(async (generation: number) => {
    const docs: TfIdfDoc[] = Array.from(contentMapRef.current, ([date, content]) => ({ date, content }))
    const built = await buildIndexInWorker(docs, generation, () => generation !== generationRef.current)
    if (!built || generation !== generationRef.current) return
    tfidfIndexRef.current = built
    setTfidfVersion(v => v + 1)
  }, [])

  const loadFolder = useCallback(async () => {
    const activeHandle = handleRef.current
    const generation = ++generationRef.current
    const isStale = () => generation !== generationRef.current || handleRef.current !== activeHandle

    setLoading(true)
    setError(null)
    setFolderIssue(null)
    setPreferencesFailed(false)
    contentMapRef.current = new Map()
    tfidfIndexRef.current = null

    try {
      const [listing, loadedMilestones, loadedPrefs] = await Promise.all([
        listLocalEntries(activeHandle),
        readLocalMilestones(activeHandle),
        readLocalPreferences(activeHandle),
      ])
      if (isStale()) return

      setUnsupportedDates(listing.unsupportedDates)
      setDates(listing.dates)
      datesRef.current = listing.dates
      setEntryLengths(new Map())
      setMilestones(loadedMilestones)
      milestonesRef.current = loadedMilestones
      const resolvedPrefs = loadedPrefs ?? {}
      setPreferences(resolvedPrefs)
      preferencesRef.current = resolvedPrefs
      setPreferencesLoaded(true)
      if (loadedPrefs) {
        onPreferencesLoadedRef.current?.(loadedPrefs)
      }
      setFreshListLoaded(true)
      setLoading(false)

      // Background scan of local files to hydrate character counts, full-text search, and TF-IDF similarity.
      setIndexing(listing.dates.length > 0)
      const scanTask = (async () => {
        const lengths = new Map<string, number>()
        for (let i = 0; i < listing.dates.length; i += SCAN_BATCH_SIZE) {
          if (isStale()) return
          const batch = listing.dates.slice(i, i + SCAN_BATCH_SIZE)
          const results = await Promise.all(
            batch.map(async date => {
              try {
                return await readLocalEntry(activeHandle, date)
              } catch {
                return null
              }
            }),
          )
          if (isStale()) return
          for (const loaded of results) {
            if (!loaded) continue
            const date = loaded.entry.date
            // Do not clobber a newer in-session edit made while the scan was running.
            if (!contentMapRef.current.has(date)) {
              contentMapRef.current.set(date, loaded.entry.content)
              lengths.set(date, loaded.entry.content.length)
            } else {
              lengths.set(date, contentMapRef.current.get(date)!.length)
            }
          }
          setEntryLengths(prev => {
            const next = new Map(prev)
            for (const [d, len] of lengths) next.set(d, len)
            return next
          })
        }
        if (isStale()) return
        await rebuildTfidf(generation)
        if (!isStale()) setIndexing(false)
      })()
      scanPromiseRef.current = scanTask
      void scanTask
    } catch (err) {
      if (isStale()) return
      classifyFolderError(err)
      setError(err instanceof Error ? err.message : 'Failed to read local folder')
      setLoading(false)
    }
  }, [classifyFolderError, rebuildTfidf])

  useEffect(() => {
    void loadFolder()
    return () => {
      generationRef.current += 1
      folderSessionRef.current += 1
    }
  }, [handle, loadFolder])

  // Keep sibling tabs pointing at the same local folder roughly in sync.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return
    let channel: BroadcastChannel
    try {
      channel = new BroadcastChannel(LOCAL_SYNC_CHANNEL)
    } catch {
      return
    }
    channelRef.current = channel
    const onMessage = (event: MessageEvent<LocalTabSyncEvent>) => {
      const data = event.data
      const activeHandle = handleRef.current
      const gen = generationRef.current
      const isCurrent = () => gen === generationRef.current && handleRef.current === activeHandle
      if (!data || typeof data !== 'object' || data.folderName !== activeHandle.name) return
      if (data.type === 'LOCAL_DIARY_UPDATED') {
        void (async () => {
          try {
            const loaded = await readLocalEntry(activeHandle, data.date)
            if (!loaded || !isCurrent()) return
            contentMapRef.current.set(data.date, loaded.entry.content)
            setDates(prev => prev.includes(data.date) ? prev : [...prev, data.date].sort().reverse())
            setEntryLengths(prev => {
              const next = new Map(prev)
              next.set(data.date, loaded.entry.content.length)
              return next
            })
            tfidfIndexRef.current = updateIndex(tfidfIndexRef.current ?? buildIndex([]), data.date, loaded.entry.content)
            setTfidfVersion(v => v + 1)
            onExternalEntryChangeRef.current?.([data.date])
          } catch {
            // Ignore transient read errors from sibling-tab refresh.
          }
        })()
      } else if (data.type === 'LOCAL_DIARY_REMOVED') {
        // A folder name is only a hint. Recheck our own disk before evicting.
        void readLocalEntry(activeHandle, data.date).then(loaded => {
          if (loaded || !isCurrent()) return
          contentMapRef.current.delete(data.date)
          setDates(prev => prev.filter(d => d !== data.date))
          setEntryLengths(prev => {
            const next = new Map(prev)
            next.delete(data.date)
            return next
          })
          void rebuildTfidf(gen)
          onExternalEntryChangeRef.current?.([data.date])
        }).catch(() => {})
      } else if (data.type === 'LOCAL_MILESTONES_UPDATED') {
        void readLocalMilestones(activeHandle).then(next => {
          if (!isCurrent()) return
          setMilestones(next)
          milestonesRef.current = next
        }).catch(() => {})
      } else if (data.type === 'LOCAL_PREFERENCES_UPDATED') {
        void readLocalPreferences(activeHandle).then(next => {
          if (!next || !isCurrent()) return
          setPreferences(next)
          preferencesRef.current = next
          onPreferencesLoadedRef.current?.(next)
        }).catch(() => {})
      }
    }
    channel.addEventListener('message', onMessage)
    return () => {
      channel.removeEventListener('message', onMessage)
      channel.close()
      if (channelRef.current === channel) channelRef.current = null
    }
  }, [rebuildTfidf])

  const getContent = useCallback(async (date: string): Promise<LoadedDiaryEntry | null> => {
    const activeHandle = handleRef.current
    const gen = generationRef.current
    const isCurrent = () => gen === generationRef.current && handleRef.current === activeHandle
    try {
      const loaded = await readLocalEntry(activeHandle, date)
      if (loaded && isCurrent()) {
        contentMapRef.current.set(date, loaded.entry.content)
        setEntryLengths(prev => {
          if (prev.get(date) === loaded.entry.content.length) return prev
          const next = new Map(prev)
          next.set(date, loaded.entry.content.length)
          return next
        })
      }
      return loaded
    } catch (err) {
      if (isCurrent()) classifyFolderError(err)
      throw err
    }
  }, [classifyFolderError])

  const checkEntryFreshness = useCallback(async (date: string, knownVersion: string | null): Promise<boolean> => {
    const activeHandle = handleRef.current
    const gen = generationRef.current
    const isCurrent = () => gen === generationRef.current && handleRef.current === activeHandle
    try {
      const loaded = await readLocalEntry(activeHandle, date)
      if (!isCurrent()) return false
      const currentVersion = loaded?.meta.version ?? null
      return currentVersion !== knownVersion
    } catch (err) {
      if (isCurrent()) classifyFolderError(err)
      throw err
    }
  }, [classifyFolderError])

  const save = useCallback(async (
    date: string,
    content: string,
    baseVersion: string | null,
    force = false,
    _baseContent?: string | null,
    _options?: DiarySaveOptions,
  ): Promise<LoadedDiaryEntry> => {
    const activeHandle = handleRef.current
    const gen = generationRef.current
    const isCurrent = () => gen === generationRef.current && handleRef.current === activeHandle
    try {
      const saved = await saveLocalEntry(activeHandle, date, content, baseVersion, force)
      if (isCurrent()) {
        contentMapRef.current.set(date, content)
        setDates(prev => prev.includes(date) ? prev : [...prev, date].sort().reverse())
        setEntryLengths(prev => {
          const next = new Map(prev)
          next.set(date, content.length)
          return next
        })
        tfidfIndexRef.current = updateIndex(tfidfIndexRef.current ?? buildIndex([]), date, content)
        setTfidfVersion(v => v + 1)
        setFolderIssue(null)
        postLocalSync({ type: 'LOCAL_DIARY_UPDATED', folderName: activeHandle.name, date })
      }
      return saved
    } catch (err) {
      if (!(err instanceof EntryConflictError) && isCurrent()) {
        classifyFolderError(err)
      }
      throw err
    }
  }, [classifyFolderError, postLocalSync])

  const remove = useCallback(async (date: string, target?: { fileId: string; baseVersion: string }): Promise<void> => {
    const activeHandle = handleRef.current
    const gen = generationRef.current
    const isCurrent = () => gen === generationRef.current && handleRef.current === activeHandle
    try {
      await deleteLocalEntry(activeHandle, date, target?.baseVersion, target?.fileId)
      if (isCurrent()) {
        contentMapRef.current.delete(date)
        setDates(prev => prev.filter(d => d !== date))
        setEntryLengths(prev => {
          const next = new Map(prev)
          next.delete(date)
          return next
        })
        await rebuildTfidf(gen)
        if (isCurrent()) {
          setFolderIssue(null)
          postLocalSync({ type: 'LOCAL_DIARY_REMOVED', folderName: activeHandle.name, date })
        }
      }
    } catch (err) {
      if (!(err instanceof EntryConflictError) && isCurrent()) {
        classifyFolderError(err)
      }
      throw err
    }
  }, [classifyFolderError, postLocalSync, rebuildTfidf])

  const search = useCallback(async (query: string): Promise<SearchResult> => {
    // Wait for initial scan if still running so every local entry is searched.
    if (scanPromiseRef.current) {
      await scanPromiseRef.current.catch(() => {})
    }
    const terms = query.trim().split(/\s+/).filter(Boolean)
    const found = new Map<string, { snippet: string; text: string }>()
    for (const date of datesRef.current) {
      let content = contentMapRef.current.get(date)
      if (content === undefined) {
        try {
          const loaded = await readLocalEntry(handleRef.current, date)
          if (loaded) {
            content = loaded.entry.content
            contentMapRef.current.set(date, content)
          }
        } catch (err) {
          classifyFolderError(err)
        }
      }
      if (content === undefined) continue
      const snippet = localMatchSnippet(content, terms)
      if (snippet !== null) found.set(date, { snippet, text: content })
    }
    return { ...rankSearchResults(found, terms, query), unindexedCount: 0 }
  }, [classifyFolderError])

  const exportAll = useCallback(async (
    exportDates: string[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<DiaryExportResult> => {
    const activeHandle = handleRef.current
    const session = folderSessionRef.current
    const checkSession = () => {
      if (session !== folderSessionRef.current || handleRef.current !== activeHandle) {
        throw new DOMException('Folder changed during export', 'AbortError')
      }
    }
    const entries: { date: string; content: string }[] = []
    const missing: string[] = []
    const failed: { date: string; error: string }[] = []
    let done = 0
    for (const date of exportDates) {
      checkSession()
      try {
        const loaded = await readLocalEntry(activeHandle, date)
        if (loaded) entries.push({ date, content: loaded.entry.content })
        else missing.push(date)
      } catch (err) {
        checkSession()
        classifyFolderError(err)
        failed.push({ date, error: err instanceof Error ? err.message : 'Read failed' })
      }
      checkSession()
      done += 1
      onProgress?.(done, exportDates.length)
    }
    checkSession()
    return { entries, missing, failed }
  }, [classifyFolderError])

  const importAll = useCallback(async (
    imported: { date: string; content: string }[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<ImportResult> => {
    const activeHandle = handleRef.current
    const gen = generationRef.current
    const isCurrent = () => gen === generationRef.current && handleRef.current === activeHandle
    const importedDates: string[] = []
    const skippedDates: string[] = []
    const failed: string[] = []
    let done = 0

    for (const { date, content } of imported) {
      if (!isCurrent()) break
      try {
        const existing = await readLocalEntry(activeHandle, date)
        if (!isCurrent()) break
        if (existing && existing.entry.content === content) {
          skippedDates.push(date)
        } else {
          await saveLocalEntry(activeHandle, date, content, existing?.meta.version ?? null)
          if (isCurrent()) contentMapRef.current.set(date, content)
          importedDates.push(date)
        }
      } catch (err) {
        if (isCurrent()) classifyFolderError(err)
        failed.push(date)
      }
      done += 1
      onProgress?.(done, imported.length)
    }

    if (importedDates.length > 0 && isCurrent()) {
      const nextDates = Array.from(new Set([...datesRef.current, ...importedDates])).sort().reverse()
      datesRef.current = nextDates
      setDates(nextDates)
      setEntryLengths(prev => {
        const next = new Map(prev)
        for (const d of importedDates) {
          const text = contentMapRef.current.get(d)
          if (text !== undefined) next.set(d, text.length)
        }
        return next
      })
      await rebuildTfidf(gen)
      if (isCurrent()) {
        onExternalEntryChangeRef.current?.(importedDates)
        for (const date of importedDates) {
          postLocalSync({ type: 'LOCAL_DIARY_UPDATED', folderName: activeHandle.name, date })
        }
      }
    }

    return { imported: importedDates, skipped: skippedDates, failed }
  }, [classifyFolderError, postLocalSync, rebuildTfidf])

  const persistMilestones = useCallback((updater: (current: Milestone[]) => Milestone[]) => {
    const activeHandle = handleRef.current
    const gen = generationRef.current
    const isCurrent = () => gen === generationRef.current && handleRef.current === activeHandle
    const next = updater(milestonesRef.current)
    milestonesRef.current = next
    setMilestones(next)
    // Serialize writes in FIFO order so rapid edits cannot revert milestones.json to an older snapshot.
    milestonesWriteQueueRef.current = milestonesWriteQueueRef.current
      .catch(() => {})
      .then(async () => {
        if (!isCurrent()) return
        try {
          await writeLocalMilestones(activeHandle, next)
          if (isCurrent()) {
            postLocalSync({ type: 'LOCAL_MILESTONES_UPDATED', folderName: activeHandle.name })
          }
        } catch (err) {
          if (isCurrent()) classifyFolderError(err)
        }
      })
  }, [classifyFolderError, postLocalSync])

  const addMilestone = useCallback((label: string, date: string, emoji?: string, recurring?: boolean) => {
    persistMilestones(current => {
      if (current.length >= MAX_MILESTONES) return current
      const enabled = current.filter(a => a.showBadge !== false).length
      return [
        ...current,
        {
          id: generateMilestoneId(),
          label,
          date,
          ...(enabled >= MAX_MILESTONE_BADGES ? { showBadge: false } : {}),
          ...(emoji ? { emoji } : {}),
          ...(recurring !== undefined ? { recurring } : {}),
        },
      ]
    })
  }, [persistMilestones])

  const updateMilestone = useCallback((id: string, label: string, date: string, emoji?: string, recurring?: boolean) => {
    persistMilestones(current =>
      current.map(a =>
        a.id === id
          ? { ...a, label, date, ...(emoji ? { emoji } : {}), ...(recurring !== undefined ? { recurring } : {}) }
          : a,
      ),
    )
  }, [persistMilestones])

  const removeMilestone = useCallback((id: string) => {
    persistMilestones(current => current.filter(a => a.id !== id))
  }, [persistMilestones])

  const toggleMilestoneBadge = useCallback((id: string) => {
    persistMilestones(current => {
      const target = current.find(a => a.id === id)
      if (!target || (target.showBadge === false && current.filter(a => a.showBadge !== false).length >= MAX_MILESTONE_BADGES)) {
        return current
      }
      return current.map(a => (a.id === id ? { ...a, showBadge: a.showBadge === false ? undefined : false } : a))
    })
  }, [persistMilestones])

  const updatePreferences = useCallback((edits: LocalPreferences, baseline: LocalPreferences = {}) => {
    const activeHandle = handleRef.current
    const gen = generationRef.current
    const isCurrent = () => gen === generationRef.current && handleRef.current === activeHandle
    const merged: LocalPreferences = { ...baseline, ...preferencesRef.current, ...edits }
    preferencesRef.current = merged
    setPreferences(merged)
    // Serialize writes in FIFO order so rapid preference toggles cannot revert settings.json.
    preferencesWriteQueueRef.current = preferencesWriteQueueRef.current
      .catch(() => {})
      .then(async () => {
        if (!isCurrent()) return
        try {
          const saved = await updateLocalPreferences(activeHandle, edits, baseline)
          if (isCurrent()) {
            preferencesRef.current = saved
            setPreferences(saved)
            setPreferencesFailed(false)
            postLocalSync({ type: 'LOCAL_PREFERENCES_UPDATED', folderName: activeHandle.name })
          }
        } catch (err) {
          if (isCurrent()) {
            classifyFolderError(err)
            setPreferencesFailed(true)
          }
        }
      })
  }, [classifyFolderError, postLocalSync])

  const getSimilar = useCallback((date: string, topN = 5): string[] => {
    if (!tfidfIndexRef.current) return []
    return findSimilar(tfidfIndexRef.current, date, topN)
  }, [])

  const getSharedTokens = useCallback((dateA: string, dateB: string, limit = 5): string[] => {
    if (!tfidfIndexRef.current) return []
    return sharedTokens(tfidfIndexRef.current, dateA, dateB, limit)
  }, [])

  const datesSet = useMemo(() => new Set(dates), [dates])

  return {
    loading,
    freshListLoaded,
    indexing,
    error,
    folderIssue,
    unsupportedDates,
    dates,
    datesSet,
    entryLengths,
    milestones,
    preferences,
    preferencesLoaded,
    preferencesFailed,
    tfidfVersion,
    getContent,
    checkEntryFreshness,
    save,
    remove,
    search,
    exportAll,
    importAll,
    addMilestone,
    updateMilestone,
    removeMilestone,
    toggleMilestoneBadge,
    updatePreferences,
    getSimilar,
    getSharedTokens,
    refresh: loadFolder,
  }
}
