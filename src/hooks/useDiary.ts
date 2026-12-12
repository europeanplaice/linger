import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import type { DiaryEntry, DiaryExportResult, DriveFileMeta, LoadedDiaryEntry } from '../types'
import { listEntries, searchEntries, getEntryByDate, checkEntryMetadata, saveEntry, deleteEntry, getChanges, TokenExpiredError, SaveConflictError, DriveHttpError } from '../api/driveEntries'
import { retryS3EntrySync, S3TransferBusyError } from '../api/s3Settings'
import { localMatchSnippet, rankSearchResults } from '../utils/diarySearch'
import { getAllCached, getCached, putCached, deleteCached, clearCache, syncCachedBatch } from '../lib/secureCache'
import { getAllDrafts, getDraft, putDraft, deleteDraft, markDraftConflicted, nextDraftCheckpointTime, reportDraftStorageError, subscribeDraftChanges } from '../lib/draftStorage'
import type { CachedEntry, DraftEntry } from '../lib/diaryCache'
import { LocalStorageAdapter } from '../lib/storageAdapter'
import { SyncQueueManager, subscribeSyncQueueChanges } from '../lib/syncQueue'
import { preserveConflict } from '../lib/conflictBackup'
import { mergeConflictTexts } from '../utils/conflictDiff'
import { broadcastMessage } from '../utils/tabSync'
import { accountIdentity, getAccountSnapshot, readAuthEvent } from '../lib/accountSession'
import { matchesLocalSessionOwner, readSessionOwner, updateLocalSessionOwner } from '../lib/localSessionOwner'
import type { AuthStatus } from './useAuth'
import { findAdjacentEntryDates, todayYmd } from '../utils/date'
import { isRecoveryOnly } from './useAutoSave'
import { useLatestRef } from './useEvent'

interface EntryCache {
  meta: DriveFileMeta
  content?: DiaryEntry
  // Keep the count after the body leaves the in-memory LRU.
  charCount?: number
  snippet?: string
}

interface DiaryScope {
  active: boolean
  ready: boolean
  cacheReady: Promise<void>
  releaseCache: () => void
  controller: AbortController
  initialLoad?: Promise<void>
  socketRefresh: Promise<void>
  folderRevision: number
  changesPageToken: string | null
  authStatus: AuthStatus
  email: string | null
  googleSub: string | null
}

export interface DiarySaveOptions {
  baseFileId?: string | null
  keepalive?: boolean
  mergeOnConflict?: boolean
}

interface SaveOptions extends DiarySaveOptions {
  skipDraftCheckpoint?: boolean
  draftSavedAt?: number
}

export interface DiaryState {
  loading: boolean
  freshListLoaded: boolean
  error: string | null
  deletionCancelled: boolean
  s3DeletionCancelled: boolean
  queueError: boolean
  s3QueueError: boolean
  dates: string[]                                      // sorted desc
  entryLengths: ReadonlyMap<string, number>
  localDraftDates: string[]
  conflictedDates: string[]                            // sorted desc; offline drafts that hit a conflict
  hasLegacyMdFiles: boolean                            // any entry still stored as .md (pre-.txt migration)
  getContent: (date: string, options?: { forceNetwork?: boolean; background?: boolean }) => Promise<LoadedDiaryEntry | null>
  checkEntryFreshness: (date: string, knownVersion: string | null) => Promise<boolean>
  save: (date: string, content: string, baseVersion: string | null, force?: boolean, baseContent?: string | null, options?: SaveOptions) => Promise<LoadedDiaryEntry>
  remove: (date: string, target?: { fileId: string; baseVersion: string }) => Promise<void>
  search: (query: string) => Promise<SearchResult>
  refreshEntries: () => Promise<boolean>
  refreshSocketEntries: (date?: string, currentFolder?: boolean) => Promise<void>
  prefetch: (dates: string[], concurrency?: number) => Promise<void>
  savingCount: number
  pendingSaveDate: string | null
  retryPendingSave: () => Promise<LoadedDiaryEntry | null>
  exportAll: (dates: string[], onProgress?: (done: number, total: number) => void) => Promise<DiaryExportResult>
  importAll: (entries: { date: string; content: string }[], onProgress?: (done: number, total: number) => void) => Promise<ImportResult>
}

export interface ImportResult {
  imported: string[]
  skipped: string[]
  failed: string[]
}

export interface SearchResult {
  results: { date: string; snippet: string }[]
  unindexedCount: number
  totalCount: number
}

export class EntryConflictError extends Error {
  remote: LoadedDiaryEntry | null

  constructor(remote: LoadedDiaryEntry | null, options?: ErrorOptions) {
    super('Entry was changed on another device', options)
    this.name = 'EntryConflictError'
    this.remote = remote
  }
}

type PendingSave = { date: string; content: string; baseFileId: string | null; baseVersion: string | null; baseContent?: string | null; draftSavedAt?: number }

// Cadence for the while-online draft replay poll (see the poll effect below).
const DRAFT_RETRY_INTERVAL_MS = 5_000
// Cap for the exponential backoff applied while an S3 backup operation
// keeps failing, so a persistently broken backup does not hammer the
// server every poll tick.
const S3_RETRY_MAX_MS = 300_000
const SEARCH_REMOTE_FETCH_LIMIT = 30
const MAX_IN_MEMORY_CONTENT = 16
const NEIGHBOURS_PER_DIRECTION = 3

// All prefetch traffic (month warmup, neighbours, recollection, recent entries)
// shares this budget so bursts can't pile up and rate-limit Drive while the
// user is waiting on an entry they actually opened.
const BG_FETCH_CONCURRENCY = 2

function headSnippet(text: string): string {
  return text.slice(0, 120).replace(/\n/g, ' ')
}

// A failure worth keeping the edit as a durable local draft: the device is offline
// or the request died at the network layer (no HTTP response ever came back), or
// our own proxy answered 5xx — meaning the server-side token refresh failed
// transiently (see functions/api/_middleware.ts) and the session is still alive,
// so the save is worth replaying once the blip passes, exactly like offline.
function isNetworkFailure(e: unknown): boolean {
  return (typeof navigator !== 'undefined' && !navigator.onLine) || e instanceof TypeError || (e instanceof DriveHttpError && e.status >= 500)
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0

  async function worker() {
    for (;;) {
      const index = nextIndex++
      if (index >= items.length) return
      results[index] = await mapper(items[index], index)
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  )
  return results
}

export function useDiary(authStatus: AuthStatus, email: string | null, onExpired: () => void, onEntriesEvicted?: (dates: string[]) => void, selectedDate?: string, googleSub: string | null = null, externalEditingDates?: readonly string[], s3BackupEnabled?: boolean | null): DiaryState {
  const isSignedIn = authStatus === 'signedIn'
  const [loading, setLoading] = useState(false)
  const [freshListLoaded, setFreshListLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [deletionCancelled, setDeletionCancelled] = useState(false)
  const [s3DeletionCancelled, setS3DeletionCancelled] = useState(false)
  const [queueError, setQueueError] = useState(false)
  // A successful read cannot resolve an operation that was never persisted.
  const [failedWrites, setFailedWrites] = useState<Set<string>>(() => new Set())
  const [s3QueueError, setS3QueueError] = useState(false)
  const [localDraftDates, setLocalDraftDates] = useState<string[]>([])
  const [conflictedDates, setConflictedDates] = useState<string[]>([])
  const [cache, setCache] = useState<Map<string, EntryCache>>(new Map())
  const cacheRef = useLatestRef(cache)
  const contentLruRef = useRef<string[]>([])
  const saveQueueRef = useRef<Map<string, Promise<unknown>>>(new Map())
  const inflightRef = useRef<Map<string, Promise<LoadedDiaryEntry | null>>>(new Map())
  // Low-priority fetch scheduler: queued background tasks, a promote handle per
  // queued date (so a user navigation jumps the queue), and active counters.
  const bgQueueRef = useRef<{ date: string; start: () => void; cancel: () => void }[]>([])
  const bgPromoteRef = useRef<Map<string, () => void>>(new Map())
  const bgActiveRef = useRef(0)
  const fgActiveRef = useRef(0)
  const pendingSaveRef = useRef<PendingSave | null>(null)
  const [pendingSaveDate, setPendingSaveDate] = useState<string | null>(null)
  const [savingCount, setSavingCount] = useState(0)
  const replayingDraftsRef = useRef(false)
  const onExpiredRef = useLatestRef(onExpired)
  const onEvictedRef = useLatestRef(onEntriesEvicted)

  const storageAdapter = useMemo(() => new LocalStorageAdapter(), [])
  const syncQueue = useMemo(() => new SyncQueueManager(email ?? undefined), [email])
  const scopeRef = useRef<DiaryScope | null>(null)

  // Each committed authentication state owns its asynchronous work. Keep the
  // captured scope invalid even if the same account later signs back in.
  useEffect(() => {
    let releaseCache!: () => void
    const cacheReady = new Promise<void>(resolve => { releaseCache = resolve })
    const scope: DiaryScope = { active: true, ready: false, cacheReady, releaseCache, controller: new AbortController(), socketRefresh: Promise.resolve(), folderRevision: 0, changesPageToken: null, authStatus, email, googleSub }
    scopeRef.current = scope
    contentLruRef.current = []
    cacheRef.current = new Map()
    setCache(new Map())
    setDeletionCancelled(false)
    setS3DeletionCancelled(false)
    setQueueError(false)
    setFailedWrites(new Set())
    setS3QueueError(false)
    setConflictedDates([])
    setLocalDraftDates([])
    inflightRef.current.clear()
    saveQueueRef.current.clear()
    pendingSaveRef.current = null
    setPendingSaveDate(null)
    setSavingCount(0)
    replayingDraftsRef.current = false
    bgQueueRef.current.splice(0).forEach(task => task.cancel())
    bgActiveRef.current = 0
    fgActiveRef.current = 0
    return () => { scope.active = false; scope.releaseCache(); scope.controller.abort() }
  }, [authStatus, email, googleSub])

  const getScope = useCallback(() => {
    const scope = scopeRef.current
    return scope?.active && scope.authStatus === authStatus && scope.email === email && scope.googleSub === googleSub ? scope : null
  }, [authStatus, email, googleSub])

  const resolveWrite = useCallback((key: string) => {
    setFailedWrites(previous => {
      if (!previous.has(key)) return previous
      const next = new Set(previous)
      next.delete(key)
      return next
    })
  }, [])

  // Persist before releasing the recovery draft. The queue listener wakes
  // the same serialized processor used for retries, including in other tabs
  // sharing the account lock. Never race it with an independent first send.
  const queueMirrorRef = useLatestRef(async (date: string, remove: boolean, fileId: string) => {
    const scope = getScope()
    if (!scope || s3BackupEnabled === undefined || (!remove && s3BackupEnabled === false)) return
    const account = getAccountSnapshot()
    const key = `s3:${remove}:${date}:${fileId}`
    try {
      await syncQueue.enqueue({ id: crypto.randomUUID(), type: remove ? 'S3_REMOVE' : 'S3_SAVE', date, fileId, timestamp: Date.now() })
      if (scope.active) resolveWrite(key)
    } catch {
      if (!scope.active || account !== getAccountSnapshot()) return
      // No durable retry could be recorded. Still try once while the page is open.
      setFailedWrites(previous => new Set(previous).add(key))
      void retryS3EntrySync(date, remove, fileId).then(() => {
        if (scope.active) resolveWrite(key)
      }).catch(error => {
        if (scope.active && error instanceof TokenExpiredError) onExpiredRef.current()
      })
    }
  })

  // Wipes shared entry cache, the local entry mirror, and this account's offline
  // sync queue. Durable drafts are owner-partitioned and retained for restoration
  // only after that same account is authenticated again.
  const clearLocalData = useCallback(async (): Promise<void> => {
    await Promise.all([
      clearCache(),
      storageAdapter.clearAll().catch(() => {}),
    ])
  }, [storageAdapter])

  const touchContentLru = useCallback((date: string) => {
    const lru = contentLruRef.current
    const idx = lru.indexOf(date)
    if (idx !== -1) lru.splice(idx, 1)
    lru.push(date)
  }, [])

  const updateCache = useCallback((updater: (prev: Map<string, EntryCache>) => Map<string, EntryCache>) => {
    const scope = getScope()
    if (!scope) return
    // Async completions must see the latest cache before React commits a render.
    let next = updater(cacheRef.current)
    const lru = contentLruRef.current.filter(d => next.get(d)?.content !== undefined)
    for (const [d, entry] of next) {
      if (entry.content !== undefined && !lru.includes(d)) lru.push(d)
    }
    if (lru.length > MAX_IN_MEMORY_CONTENT) {
      const pruned = new Map(next)
      while (lru.length > MAX_IN_MEMORY_CONTENT) {
        const oldest = lru.shift()!
        const entry = pruned.get(oldest)
        if (entry?.content !== undefined) {
          pruned.set(oldest, { meta: entry.meta, charCount: entry.content.content.length })
        }
      }
      next = pruned
    }
    contentLruRef.current = lru
    cacheRef.current = next
    setCache(next)
  }, [getScope])

  const loadEntryList = useCallback(async (syncPersistentCache: boolean, trackChanges = true, currentFolder = false): Promise<Map<string, EntryCache>> => {
    const scope = getScope()
    if (!scope) return new Map()
    const folderRevision = scope.folderRevision
    const before = cacheRef.current
    const onStartPageToken = trackChanges
      ? (token: string) => {
          if (scope.active && scope.folderRevision === folderRevision) scope.changesPageToken = token
        }
      : undefined
    const files = currentFolder
      ? await listEntries(scope.controller.signal, trackChanges, true, onStartPageToken)
      : await listEntries(scope.controller.signal, trackChanges, false, onStartPageToken)
    if (!scope.active || scope.folderRevision !== folderRevision) return new Map()

    // Compute new state and IDB diff using the current cache snapshot
    const prev = cacheRef.current
    const next = new Map<string, EntryCache>()
    const toUpsert: CachedEntry[] = []
    const toDelete: string[] = []
    const prevDates = new Set(prev.keys())
    const evicted: string[] = []

    for (const f of files) {
      const date = f.name.replace('diary-', '').replace(/\.(json|md|txt)$/, '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
      prevDates.delete(date)

      const existing = prev.get(date)
      if (!trackChanges && before.get(date) !== existing) {
        if (existing) next.set(date, existing)
        continue
      }
      const canReuseContent = Boolean(
        existing?.content &&
        existing.meta.id === f.id &&
        existing.meta.version === f.version,
      )
      const metaUnchanged = Boolean(
        existing &&
        existing.meta.id === f.id &&
        existing.meta.version === f.version &&
        existing.meta.modifiedTime === f.modifiedTime &&
        existing.meta.name === f.name,
      )
      if (!canReuseContent && existing?.content) evicted.push(date)
      next.set(date, canReuseContent || metaUnchanged ? { ...existing!, meta: f } : { meta: f })
      if (syncPersistentCache && !metaUnchanged) {
        toUpsert.push(canReuseContent && existing?.content
          ? { date, meta: f, content: existing.content, snippet: existing.snippet }
          : { date, meta: f })
      }
    }

    for (const [date, existing] of prev) {
      if (!prevDates.has(date)) continue
      if (!trackChanges && before.get(date) !== existing) {
        next.set(date, existing)
        continue
      }
      if (existing.content) evicted.push(date)
      if (syncPersistentCache) toDelete.push(date)
    }

    updateCache(() => next)
    if (evicted.length) onEvictedRef.current?.(evicted)

    if (syncPersistentCache && (toUpsert.length > 0 || toDelete.length > 0)) {
      // Background IDB sync — non-blocking, batched in one transaction.
      const owner = scope.email ?? undefined
      const ownedUpserts = toUpsert.map(e => ({ ...e, owner }))
      const syncing = syncCachedBatch(ownedUpserts, toDelete).catch(() => {})
      if (currentFolder) await syncing
    }

    return next
  }, [updateCache, getScope])

  // Starts queued background fetches while no user-initiated load is running
  // and the background budget has room.
  const pumpBgQueue = useCallback(() => {
    while (fgActiveRef.current === 0 && bgActiveRef.current < BG_FETCH_CONCURRENCY) {
      const task = bgQueueRef.current.shift()
      if (!task) return
      task.start()
    }
  }, [])

  const getContent = useCallback(async (date: string, options: { forceNetwork?: boolean; background?: boolean; skipSaveWait?: boolean } = {}): Promise<LoadedDiaryEntry | null> => {
    // Child editor effects run before this hook's parent effects on sign-in.
    // Let the committed account scope initialize, then wait only for its local
    // cache, so a cached entry never flashes as empty or waits for Drive sync.
    await Promise.resolve()
    const scope = getScope()
    if (!isSignedIn || !scope) return null
    await scope.cacheReady
    if (!scope.active) return null
    if (!options.background && !options.skipSaveWait) {
      let pendingSave = saveQueueRef.current.get(date)
      while (pendingSave) {
        await pendingSave.catch(() => {})
        if (!scope.active) return null
        const nextPendingSave = saveQueueRef.current.get(date)
        pendingSave = nextPendingSave && nextPendingSave !== pendingSave ? nextPendingSave : undefined
      }
    }
    const folderRevision = scope.folderRevision

    const cached = cacheRef.current.get(date)
    // Content is already in memory (verified by listEntries version check or saved this session)
    if (cached?.content && !options.forceNetwork) {
      touchContentLru(date)
      return { entry: cached.content, meta: cached.meta }
    }

    // Dedupe concurrent fetches of the same entry — hover-intent, adjacent-day,
    // and month prefetch can all race for one date.
    if (!options.forceNetwork) {
      // A user-initiated load of a date that is still waiting in the background
      // queue starts it right now instead of behind the rest of the queue.
      if (!options.background) bgPromoteRef.current.get(date)?.()
      const inflight = inflightRef.current.get(date)
      if (inflight) return inflight
    }

    const doFetch = async (priority: RequestPriority): Promise<LoadedDiaryEntry | null> => {
      if (!scope.active || scope.folderRevision !== folderRevision) return null
      try {
        let current = cacheRef.current.get(date)
        // After the initial list is authoritative, a date missing from the cache
        // is not an entry, so there is nothing to recover from IndexedDB. Skip
        // the decrypt (and its awaits) in that case. Before the list is ready the
        // local cache is still a useful startup preview.
        if (!options.forceNetwork && email !== null && (current !== undefined || !scope.ready)) {
          const idbEntry = await getCached(date).catch(() => null)
          if (!scope.active || scope.folderRevision !== folderRevision) return null
          const latestBeforeNet = cacheRef.current.get(date)
          if (idbEntry?.content && (idbEntry.owner === undefined || idbEntry.owner === email) &&
              (!latestBeforeNet ? !scope.ready : (latestBeforeNet.meta.id === idbEntry.meta.id && latestBeforeNet.meta.version === idbEntry.meta.version))) {
            const meta = latestBeforeNet?.meta ?? idbEntry.meta
            touchContentLru(date)
            updateCache(prev => {
              const next = new Map(prev)
              next.set(date, { meta, content: idbEntry.content, snippet: idbEntry.snippet })
              return next
            })
            return { entry: idbEntry.content, meta }
          }
        }
        const signal = scope.controller.signal
        let loaded = await getEntryByDate(date, undefined, current?.meta.id, signal, priority)
        if (!scope.active || scope.folderRevision !== folderRevision) return null
        if (options.forceNetwork && loaded === null && current?.meta.id) {
          const afterLookup = cacheRef.current.get(date)
          // A missing file ID can mean the entry was replaced. A list refresh
          // can copy the cached content, while a save or read replaces it.
          if (afterLookup && (!afterLookup.content || afterLookup.content === current.content)) {
            current = afterLookup
            loaded = await getEntryByDate(date, undefined, undefined, signal, priority)
          }
        }
        if (!scope.active || scope.folderRevision !== folderRevision) return null
        const latest = cacheRef.current.get(date)
        // A read started before a completed deletion must not recreate it.
        if (current && !latest) return null
        if (!loaded || loaded === 'not-modified') {
          if (latest !== current) {
            if (latest?.content) return { entry: latest.content, meta: latest.meta }
            throw new Error('Diary entry changed while loading')
          }
          if (options.forceNetwork && current) {
            updateCache(prev => {
              const next = new Map(prev)
              next.delete(date)
              return next
            })
            if (email !== null) deleteCached(date).catch(() => {})
          }
          return null
        }
        const { entry: content, meta } = loaded
        if (latest && (
          (latest.meta.id === meta.id && Number(latest.meta.version ?? 0) > Number(meta.version ?? 0)) ||
          (latest !== current && latest.meta.id !== meta.id)
        )) {
          // Keep content and version together, including the caller's result
          // and persistent cache, when a save or newer read finished first.
          if (latest.content) return { entry: latest.content, meta: latest.meta }
          throw new Error('Diary entry changed while loading')
        }
        touchContentLru(date)
        updateCache(prev => {
          const next = new Map(prev)
          next.set(date, { meta, content, snippet: content.content.slice(0, 500) })
          return next
        })
        if (email !== null) putCached({ owner: email, date, meta, content, snippet: content.content.slice(0, 500) }).catch(() => {})
        return { entry: content, meta }
      } catch (e) {
        if (!scope.active || scope.folderRevision !== folderRevision) return null
        if (e instanceof TokenExpiredError) { onExpiredRef.current(); throw e }
        throw e
      }
    }

    let fetchPromise: Promise<LoadedDiaryEntry | null>
    if (options.background && !options.forceNetwork) {
      fetchPromise = new Promise<LoadedDiaryEntry | null>((resolve, reject) => {
        const start = (foreground: boolean) => {
          bgPromoteRef.current.delete(date)
          const queued = bgQueueRef.current.findIndex(t => t.date === date)
          if (queued !== -1) bgQueueRef.current.splice(queued, 1)
          if (foreground) fgActiveRef.current++
          else bgActiveRef.current++
          doFetch(foreground ? 'high' : 'low').then(resolve, reject).finally(() => {
            if (!scope.active) return
            if (foreground) fgActiveRef.current--
            else bgActiveRef.current--
            pumpBgQueue()
          })
        }
        bgQueueRef.current.push({ date, start: () => start(false), cancel: () => { bgPromoteRef.current.delete(date); resolve(null) } })
        bgPromoteRef.current.set(date, () => start(true))
      })
    } else {
      fgActiveRef.current++
      fetchPromise = doFetch('high').finally(() => {
        if (!scope.active) return
        fgActiveRef.current--
        pumpBgQueue()
      })
    }

    if (!options.forceNetwork) {
      inflightRef.current.set(date, fetchPromise)
      fetchPromise
        .catch(() => {})
        .finally(() => {
          if (inflightRef.current.get(date) === fetchPromise) inflightRef.current.delete(date)
        })
    }
    if (options.background) pumpBgQueue()
    return fetchPromise
  }, [isSignedIn, email, updateCache, touchContentLru, pumpBgQueue, getScope])

  // Load entry list when signed in
  useEffect(() => {
    const scope = getScope()
    if (!scope) return
    const account = getAccountSnapshot()
    const authEvent = readAuthEvent()
    // A stale tab must preserve the shared marker of a newer signed-in account.
    const clearSessionOwner = authStatus === 'signedOut' && (authEvent?.account === null ||
      (account.clearSharedData && (!authEvent || authEvent.account === accountIdentity({ email, googleSub }))))
    const isCurrent = () => {
      if (!scope.active || getAccountSnapshot() !== account) return false
      const latest = readAuthEvent()
      return latest?.id === authEvent?.id || (clearSessionOwner && latest?.account === null)
    }
    const sessionEmail = isSignedIn ? email : clearSessionOwner ? null : undefined

    if (!isSignedIn) {
      scope.releaseCache()
      setFreshListLoaded(false)
      setLoading(false)
      void (async () => {
        // Only wipe the persistent cache once the session is known to be gone;
        // while auth is still restoring ('initializing') the cache must survive
        // so the IDB preload below has data after a reload.
        const storedUser = readSessionOwner()
        const shouldClearLocalData = clearSessionOwner && account.clearSharedData &&
          (!storedUser || (email !== null && await matchesLocalSessionOwner(storedUser, email)))
        await updateLocalSessionOwner(sessionEmail, isCurrent)
        if (shouldClearLocalData && isCurrent()) await clearLocalData()
      })().catch(() => {})
      return
    }
    void updateLocalSessionOwner(sessionEmail, isCurrent).catch(() => {})
    setFreshListLoaded(false)
    setLoading(true)
    setError(null)
    scope.initialLoad = (async () => {
      try {
        const canUsePersistentCache = email !== null

        // Preload from IDB immediately so the sidebar and previously-opened entries
        // appear without waiting for the Drive network round trip.
        const idbEntries = canUsePersistentCache ? (await getAllCached().catch(() => [] as CachedEntry[])).filter(e => e.owner === undefined || e.owner === email) : []
        if (!scope.active) return
        if (idbEntries.length > 0) {
          const hydrated = new Map<string, EntryCache>()
          for (const e of idbEntries) hydrated.set(e.date, { meta: e.meta, charCount: e.content?.content.length })
          const recentWithContent = idbEntries
            .filter(e => e.content)
            .sort((a, b) => a.date.localeCompare(b.date))
            .slice(-MAX_IN_MEMORY_CONTENT)
          contentLruRef.current = recentWithContent.map(e => e.date)
          for (const e of recentWithContent) {
            hydrated.set(e.date, { meta: e.meta, content: e.content, snippet: e.snippet })
          }
          cacheRef.current = hydrated
          updateCache(() => hydrated)
          setLoading(false)
        }
        scope.releaseCache()
        // Always sync with Drive to pick up remote changes and evict stale content.
        // Share the normal in-flight read with the editor, and publish its
        // result as soon as it arrives rather than waiting for the full list.
        const today = todayYmd()
        void getContent(today).catch(() => {})
        const freshCache = await loadEntryList(canUsePersistentCache)
        if (!scope.active) return
        scope.ready = true
        setFreshListLoaded(true)

        // Prefetch the 3 most recent entries that aren't already in memory,
        // excluding today (already pre-fetched above).
        const recentDates = Array.from(freshCache.keys())
          .sort((a, b) => b.localeCompare(a))
          .filter(d => d !== today)
          .slice(0, 3)
          .filter(d => !freshCache.get(d)?.content)
        for (const d of recentDates) {
          getContent(d, { background: true }).catch(() => {})
        }
      } catch (e) {
        if (!scope.active) return
        if (e instanceof TokenExpiredError) { onExpiredRef.current(); return }
        console.error('Failed to load diary entries:', e)
        setError(String(e))
        setFreshListLoaded(false)
      } finally {
        scope.releaseCache()
        if (scope.active) setLoading(false)
      }
    })()
  }, [authStatus, isSignedIn, email, googleSub, loadEntryList, updateCache, getContent, clearLocalData, getScope])

  const refreshEntries = useCallback(async (): Promise<boolean> => {
    const scope = getScope()
    if (!isSignedIn || !scope) return false
    const folderRevision = scope.folderRevision
    try {
      const { changes, newStartPageToken, reset } = await getChanges(scope.controller.signal, scope.changesPageToken)
      if (!scope.active || scope.folderRevision !== folderRevision) return false
      if (newStartPageToken) scope.changesPageToken = newStartPageToken
      if (reset) {
        const before = cacheRef.current
        const next = await loadEntryList(email !== null, true)
        if (!scope.active || scope.folderRevision !== folderRevision) return false
        if (next.size !== before.size) return true
        for (const [date, entry] of next) {
          const prev = before.get(date)
          if (!prev || prev.meta.id !== entry.meta.id || prev.meta.version !== entry.meta.version) return true
        }
        return false
      }
      if (changes.length === 0) {
        // First-time token initialisation — the full list already ran on sign-in.
        return false
      }

      const syncPersistentCache = email !== null
      const toUpsert: CachedEntry[] = []
      const toDelete: string[] = []
      const evicted: string[] = []

      // Compute the next cache from the current snapshot (side-effect-free updater).
      const next = new Map(cacheRef.current)
      for (const change of changes) {
        if (change.removed || change.file?.trashed) {
          // Removed changes typically omit the file object — match by fileId.
          for (const [date, entry] of next) {
            if (entry.meta.id === change.fileId) {
              if (entry.content) evicted.push(date)
              next.delete(date)
              toDelete.push(date)
              break
            }
          }
          continue
        }

        const name = change.file?.name ?? ''
        const date = name.replace('diary-', '').replace(/\.(json|md|txt)$/, '')
        // Only act on diary files matching the expected pattern.
        if (!/^diary-\d{4}-\d{2}-\d{2}\.(md|txt)$/.test(name) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue

        const meta: DriveFileMeta = {
          id: change.file!.id,
          name: change.file!.name,
          modifiedTime: change.file!.modifiedTime,
          version: change.file!.version,
        }
        const existing = next.get(date)
        if (existing) {
          // Version changed → evict content so it is re-fetched on next access.
          if (existing.meta.id !== meta.id || existing.meta.version !== meta.version) {
            if (existing.content) evicted.push(date)
            next.set(date, { meta })
            toUpsert.push({ date, meta })
          } else {
            next.set(date, { ...existing, meta })
          }
        } else {
          // New file added on another device.
          next.set(date, { meta })
          toUpsert.push({ date, meta })
        }
      }

      updateCache(() => next)
      if (evicted.length) onEvictedRef.current?.(evicted)
      if (syncPersistentCache && (toUpsert.length > 0 || toDelete.length > 0)) {
        const owner = scope.email ?? undefined
        const ownedUpserts = toUpsert.map(e => ({ ...e, owner }))
        syncCachedBatch(ownedUpserts, toDelete).catch(() => {})
      }
      return toUpsert.length > 0 || toDelete.length > 0 || evicted.length > 0
    } catch (e) {
      if (!scope.active) return false
      if (e instanceof TokenExpiredError) { onExpiredRef.current(); return false }
      throw e
    }
  }, [isSignedIn, email, loadEntryList, updateCache, getScope])

  const refreshSocketEntries = useCallback((date?: string, currentFolder = false): Promise<void> => {
    const scope = getScope()
    if (!isSignedIn || !scope) return Promise.resolve()
    if (currentFolder) {
      scope.folderRevision++
      scope.changesPageToken = null
      inflightRef.current.clear()
    }
    const folderRevision = scope.folderRevision
    const refresh = scope.socketRefresh.then(async () => {
      await scope.initialLoad
      if (!scope.active || scope.folderRevision !== folderRevision) return
      if (!date) {
        await loadEntryList(scope.email !== null, currentFolder, currentFolder)
        if (scope.active) {
          scope.ready = true
          setFreshListLoaded(true)
          setError(null)
        }
        return
      }

      const before = cacheRef.current.get(date)
      const meta = await checkEntryMetadata(date, undefined, undefined, scope.controller.signal, true)
      if (!scope.active || scope.folderRevision !== folderRevision || meta === 'not-modified') return
      const latest = cacheRef.current.get(date)
      // Preserve a save or deletion that completed while this read was pending.
      if (latest !== before && (!latest || !meta || latest.meta.id !== meta.id
        || Number(latest.meta.version ?? 0) > Number(meta.version ?? 0))) return
      if (meta && latest?.meta.id === meta.id && latest.meta.version === meta.version) return
      if (!meta && !latest) return

      updateCache(previous => {
        const next = new Map(previous)
        if (meta) next.set(date, { meta })
        else next.delete(date)
        return next
      })
      if (scope.email !== null) {
        if (meta) void putCached({ owner: scope.email, date, meta }).catch(() => {})
        else void deleteCached(date, scope.email).catch(() => {})
      }
    }).catch(error => {
      if (scope.active && error instanceof TokenExpiredError) onExpiredRef.current()
      throw error
    })
    scope.socketRefresh = refresh.catch(() => {})
    return refresh
  }, [getScope, isSignedIn, loadEntryList, updateCache, onExpiredRef])

  const save = useCallback(async (date: string, content: string, baseVersion: string | null, force = false, baseContent?: string | null, options?: SaveOptions): Promise<LoadedDiaryEntry> => {
    const scope = getScope()
    if (!isSignedIn || !scope) throw new Error('Not signed in')
    const baseFileId = options?.baseFileId === undefined ? cacheRef.current.get(date)?.meta.id ?? null : options.baseFileId

    // Dispatch the checkpoint at call time, before this operation can wait behind
    // another save for the same date. Later typing checkpoints are therefore
    // ordered after this captured snapshot.
    const checkpointTime = email !== null && !options?.skipDraftCheckpoint ? nextDraftCheckpointTime() : options?.draftSavedAt
    const checkpointDraft = email !== null && !options?.skipDraftCheckpoint && checkpointTime !== undefined
      ? { owner: email, date, content, baseFileId, baseVersion, baseContent: baseContent ?? null, savedAt: checkpointTime, recoveryOnly: false }
      : null
    const checkpoint = checkpointDraft
      ? putDraft(checkpointDraft).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      : Promise.resolve({ ok: true as const })
    const prev = saveQueueRef.current.get(date) ?? Promise.resolve()
    setSavingCount(c => c + 1)
    const run = prev.catch(() => {}).then(async (): Promise<LoadedDiaryEntry> => {
      if (!scope.active) throw new DOMException('Diary session changed', 'AbortError')
      let entry: DiaryEntry = { date, content }
      try {
        // On pagehide/tab-hide keepalive flushes, don't block the fetch behind
        // async IndexedDB/WebCrypto I/O or the browser may unload before the
        // request is dispatched; the checkpoint still runs concurrently and is
        // awaited before cleanup below if the page stays alive.
        if (!options?.keepalive) {
          const checkpointResult = await checkpoint
          if (!checkpointResult.ok) throw checkpointResult.error ?? new Error('Could not save recovery draft')
        }
        let fileId = baseFileId ?? undefined
        let version = baseVersion
        const requestOptions = { signal: scope.controller.signal, keepalive: options?.keepalive }
        let meta: DriveFileMeta
        // Old drafts have no file identity. Confirm their base text before
        // associating them with a current file and using its version.
        if (options?.baseFileId === null && baseVersion !== null && !force) {
          const remote = await getContent(date, { forceNetwork: true, skipSaveWait: true })
          if (!scope.active) throw new DOMException('Diary session changed', 'AbortError')
          if (!remote?.meta.version || remote.entry.content !== baseContent) throw new SaveConflictError(remote)
          fileId = remote.meta.id
          version = remote.meta.version
        }
        try {
          meta = await saveEntry(date, entry, { ...requestOptions, fileId, baseVersion: version, baseContent, force })
        } catch (error) {
          if (!scope.active || !options?.mergeOnConflict || force || !(error instanceof SaveConflictError)) throw error
          const remote = error.remote
          if (!remote?.meta.version || (fileId && fileId !== remote.meta.id)) throw error
          const merged = mergeConflictTexts(content, remote.entry.content, baseContent)
          if (merged.kind === 'combined') throw error

          if (email && content !== remote.entry.content) {
            await preserveConflict(email, date, content, remote.entry.content)
            if (!scope.active) throw new DOMException('Diary session changed', 'AbortError')
          }
          entry = { date, content: merged.text }
          meta = await saveEntry(date, entry, {
            ...requestOptions, fileId: remote.meta.id, baseVersion: remote.meta.version, baseContent: remote.entry.content, force: false,
          })
        }
        if (!scope.active) throw new DOMException('Diary session changed', 'AbortError')
        touchContentLru(date)
        updateCache(p => {
          const next = new Map(p)
          next.set(date, { meta, content: entry, snippet: entry.content.slice(0, 500) })
          return next
        })
        if (email !== null) putCached({ owner: email, date, meta, content: entry, snippet: entry.content.slice(0, 500) }).catch(() => {})
        storageAdapter.saveEntry(date, entry.content).catch(() => {})
        broadcastMessage({ type: 'DIARY_UPDATED', date })
        if (options?.keepalive) {
          const checkpointResult = await checkpoint
          if (!checkpointResult.ok) reportDraftStorageError()
        }
        // Persist the S3 retry before releasing the recovery draft.
        if (scope.active) await queueMirrorRef.current(date, false, meta.id)
        // A successful merge consumes the original checkpoint. Keep a newer
        // draft if the user typed during either request.
        await deleteDraft(date, email ?? undefined, content, checkpointTime).catch(reportDraftStorageError)
        return { entry, meta }
      } catch (e) {
        if (!scope.active) throw new DOMException('Diary session changed', 'AbortError')
        if (e instanceof TokenExpiredError) {
          pendingSaveRef.current = { date, content, baseFileId, baseVersion, baseContent, draftSavedAt: checkpointTime }
          setPendingSaveDate(date)
          onExpiredRef.current()
          throw e
        }
        if (email !== null && !(e instanceof SaveConflictError) && isNetworkFailure(e)) {
          // The save never reached Drive — keep the edit as a durable local
          // draft so it survives a reload and is synced once back online.
          // Replay is handled solely by the drafts loop below (it knows how
          // to skip the date open in the editor and mark conflicts) — do not
          // also enqueue this in syncQueue, which would replay it a second time.
          // The pre-request checkpoint already preserves this exact snapshot.
        }
        if (e instanceof SaveConflictError) {
          if (e.remote) {
            updateCache(p => {
              const next = new Map(p)
              next.set(date, { meta: e.remote!.meta, content: e.remote!.entry, snippet: e.remote!.entry.content.slice(0, 500) })
              return next
            })
          } else {
            updateCache(p => {
              const next = new Map(p)
              next.delete(date)
              return next
            })
          }
          if (options?.mergeOnConflict && checkpointDraft) {
            await checkpoint
            await markDraftConflicted(checkpointDraft).catch(reportDraftStorageError)
          }
          throw new EntryConflictError(e.remote, { cause: e })
        }
        throw e
      } finally {
        if (saveQueueRef.current.get(date) === run) saveQueueRef.current.delete(date)
        if (scope.active) setSavingCount(c => Math.max(0, c - 1))
      }
    })
    saveQueueRef.current.set(date, run)
    return run
  }, [isSignedIn, email, updateCache, touchContentLru, storageAdapter, getContent, getScope])

  const selectedDateRef = useLatestRef(selectedDate)
  const externalEditingDatesRef = useLatestRef(externalEditingDates)

  const isEditingInSiblingTab = useCallback(async (owner: string | null, date: string): Promise<boolean> => {
    if (externalEditingDatesRef.current?.includes(date)) return true
    if (typeof navigator !== 'undefined' && navigator.locks) {
      try {
        return await navigator.locks.request(
          `linger-editing:${owner ?? ''}:${date}`,
          { ifAvailable: true },
          lock => Promise.resolve(lock === null),
        )
      } catch {
        return false
      }
    }
    return false
  }, [externalEditingDatesRef])

  // Push drafts persisted while offline back to Drive. Runs after the initial
  // Drive sync and whenever connectivity returns. The date open in the editor
  // (here or in another open tab) is skipped — that editor owns the draft.
  const replayDrafts = useCallback(async (): Promise<void> => {
    const scope = getScope()
    if (!isSignedIn || !scope?.ready || replayingDraftsRef.current) return
    if (typeof navigator !== 'undefined' && !navigator.onLine) return
    replayingDraftsRef.current = true
    const runReplay = async () => {
      let storageFailed = false
      let s3Failed = false
      let paused = false
      await syncQueue.process(async (item) => {
        if (!scope.active) return false
        // Legacy S3 retries only recorded a date. Retire the request without
        // touching the current bucket, which may now hold a different file.
        if (item.type === 'S3_REMOVE' && (typeof item.fileId !== 'string' || !item.fileId.trim())) {
          setS3DeletionCancelled(true)
          return true
        }
        if (item.type === 'S3_REMOVE' || item.type === 'S3_SAVE') {
          // Drive already succeeded. S3 failures must never masquerade
          // as errors reading or writing the encrypted local queue.
          try {
            await retryS3EntrySync(item.date, item.type === 'S3_REMOVE', item.fileId)
          } catch (error) {
            if (error instanceof TokenExpiredError) {
              if (scope.active) onExpiredRef.current()
              paused = true
              return false
            }
            // The coordinator rejects overlapping transfers with HTTP 409.
            // Keep the item for the next pass without warning about storage.
            if (!(error instanceof S3TransferBusyError)) s3Failed = true
            return 'retry' as const
          }
          return scope.active
        }
        try {
          if (item.type === 'SAVE') {
            // Old queues can contain unsynced text. Preserve it as a draft for
            // review instead of acknowledging a SAVE without applying it.
            try {
              if (typeof item.content !== 'string' || !scope.email) throw new Error('Legacy queued save cannot be recovered')
              const existing = await getDraft(item.date, scope.email)
              if (!scope.active) return false
              if (existing && existing.content !== item.content) throw new Error('Queued save conflicts with an existing draft')
              if (!existing) await putDraft({ owner: scope.email, date: item.date, content: item.content,
                baseVersion: item.baseVersion ?? null, baseContent: null, savedAt: item.timestamp, conflicted: true })
              return scope.active
            } catch {
              storageFailed = true
              return false
            }
          }
          if (item.type === 'REMOVE') {
            // Legacy queues lack an identity/version precondition. Cancel them
            // rather than apply an old intention to a newly created entry.
            if (!item.fileId || !item.baseVersion) { setDeletionCancelled(true); return true }
            await deleteEntry(item.date, scope.controller.signal, { fileId: item.fileId, baseVersion: item.baseVersion })
            if (!scope.active) return false
            await queueMirrorRef.current(item.date, true, item.fileId)
            if (!scope.active) return false
            updateCache(prev => {
              const next = new Map(prev)
              next.delete(item.date)
              return next
            })
            storageAdapter.deleteEntry(item.date).catch(() => {})
            deleteCached(item.date).catch(() => {})
            broadcastMessage({ type: 'DIARY_REMOVED', date: item.date })
          }
          return true
        } catch (e) {
          if (e instanceof SaveConflictError) {
            if (!scope.active) return false
            setDeletionCancelled(true)
            return true
          }
          paused = true
          return false
        }
      }).catch(() => { storageFailed = true })
      if (!scope.active) return
      if (storageFailed || !paused) setQueueError(storageFailed)
      if (s3Failed || (!paused && !storageFailed)) setS3QueueError(s3Failed)

      const drafts = await getAllDrafts(scope.email ?? undefined).catch(() => [] as DraftEntry[])
      for (const draft of drafts) {
        if (!scope.active) return
        if (draft.owner !== undefined && draft.owner !== scope.email) continue
        if (draft.conflicted || isRecoveryOnly(draft)) continue
        if (draft.date === selectedDateRef.current || saveQueueRef.current.has(draft.date)) continue
        if (await isEditingInSiblingTab(scope.email, draft.date)) continue
        const latestDraft = await getDraft(draft.date, scope.email ?? undefined).catch(() => undefined)
        if (!scope.active) return
        if (!latestDraft || latestDraft.conflicted || isRecoveryOnly(latestDraft) || latestDraft.content !== draft.content || latestDraft.savedAt !== draft.savedAt ||
          latestDraft.baseFileId !== draft.baseFileId || latestDraft.baseVersion !== draft.baseVersion || latestDraft.baseContent !== draft.baseContent) continue
        const cached = cacheRef.current.get(draft.date)
        if (cached?.content?.content === draft.content && (!draft.baseFileId || draft.baseFileId === cached.meta.id)) {
          await queueMirrorRef.current(draft.date, false, cached.meta.id)
          if (!scope.active) return
          deleteDraft(draft.date, scope.email ?? undefined, draft.content, draft.savedAt).catch(() => {})
          continue
        }
        try {
          await save(draft.date, draft.content, draft.baseVersion, false, draft.baseContent, {
            baseFileId: draft.baseFileId ?? null, skipDraftCheckpoint: true, draftSavedAt: draft.savedAt, mergeOnConflict: true,
          })
        } catch (e) {
          if (!scope.active) return
          if (e instanceof TokenExpiredError) return
          if (e instanceof EntryConflictError) {
            // Leave overlapping/deletion conflicts for review in the editor; stop auto-retrying.
            await markDraftConflicted(draft).catch(() => false)
          }
          // Network failures: the draft stays for the next replay.
        }
      }
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.locks) {
        await navigator.locks.request(`linger-draft-replay:${scope.email ?? ''}`, runReplay)
      } else {
        await runReplay()
      }
    } finally {
      if (scope.active) replayingDraftsRef.current = false
    }
  }, [isSignedIn, save, syncQueue, storageAdapter, updateCache, getScope, isEditingInSiblingTab])

  const replayDraftsRef = useLatestRef(replayDrafts)

  useEffect(() => {
    if (!freshListLoaded) return
    replayDraftsRef.current().catch(() => {})
  }, [freshListLoaded])

  useEffect(() => {
    if (!isSignedIn) return
    const onOnline = () => { replayDraftsRef.current().catch(() => {}) }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [isSignedIn])

  // Drafts also appear while the browser stays online — a save that exhausted its
  // retries on a transient 5xx (see isNetworkFailure). No 'online' event fires for
  // that, so the listener above alone would leave them unreplayed until the next
  // page load. Poll while any submitted draft lingers instead: it replays the
  // moment the blip passes, and catches the open date's draft once the user
  // navigates away from it (replayDrafts deliberately skips the open date — the
  // editor owns it). Stops as soon as nothing is left to replay.
  useEffect(() => {
    if (!isSignedIn) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let s3RetryDelay = DRAFT_RETRY_INTERVAL_MS
    const schedule = (delay: number = DRAFT_RETRY_INTERVAL_MS) => {
      if (!stopped && timer === undefined) timer = setTimeout(poll, delay)
    }
    // New drafts, queue changes, and reconnects restart polling promptly
    // and reset any S3 backoff earned so far.
    const scheduleFromChange = () => {
      s3RetryDelay = DRAFT_RETRY_INTERVAL_MS
      schedule()
    }
    const readPending = async () => {
      try {
        const items = await syncQueue.getPending()
        if (stopped) return
        if (!items.length) setQueueError(false)
        const hasMirror = items.some(item => item.type === 'S3_REMOVE' || item.type === 'S3_SAVE')
        if (!hasMirror) setS3QueueError(false)
        return hasMirror
      } catch {
        if (!stopped) {
          setQueueError(true)
          schedule()
        }
      }
    }
    const poll = async () => {
      timer = undefined
      if (stopped || (typeof navigator !== 'undefined' && !navigator.onLine)) return
      const drafts = await getAllDrafts(email ?? undefined).catch(() => [] as DraftEntry[])
      if (stopped) return
      if (!drafts.some(d => !d.conflicted && !isRecoveryOnly(d))) {
        // A completed Drive mutation no longer has a draft to trigger replay.
        if (!await readPending()) return
      }
      await replayDraftsRef.current().catch(() => {})
      if (stopped) return
      const pendingAfter = await readPending()
      if (pendingAfter === undefined) return
      if (pendingAfter) {
        // Still failing: back off exponentially instead of hammering the
        // server every tick. Queue changes / reconnects reset the delay
        // via scheduleFromChange, and a successful pass resets it here.
        s3RetryDelay = Math.min(s3RetryDelay * 2, S3_RETRY_MAX_MS)
        schedule(s3RetryDelay)
      } else {
        s3RetryDelay = DRAFT_RETRY_INTERVAL_MS
        schedule()
      }
    }
    schedule()
    const unsubscribe = subscribeDraftChanges(scheduleFromChange)
    const unsubscribeQueue = subscribeSyncQueueChanges(added => {
      if (added === 'S3_SAVE' || added === 'S3_REMOVE') {
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        s3RetryDelay = DRAFT_RETRY_INTERVAL_MS
        schedule(0)
      } else {
        scheduleFromChange()
      }
    })
    window.addEventListener('online', scheduleFromChange)
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      unsubscribe()
      unsubscribeQueue()
      window.removeEventListener('online', scheduleFromChange)
    }
  }, [isSignedIn, email, syncQueue])

  const remove = useCallback(async (date: string, target?: { fileId: string; baseVersion: string }): Promise<void> => {
    const scope = getScope()
    if (!isSignedIn || !scope) throw new Error('Not signed in')
    const draft = scope.email ? await getDraft(date, scope.email) : undefined
    if (!scope.active) return
    const existing = cacheRef.current.get(date)
    if (!existing && !target) {
      if (draft) await deleteDraft(date, scope.email ?? undefined, draft.content, draft.savedAt)
      return
    }
    const expected = target ?? (existing?.meta.version ? { fileId: existing.meta.id, baseVersion: existing.meta.version } : undefined)
    if (!expected) throw new EntryConflictError(null)
    const writeKey = `remove:${date}:${expected.fileId}`
    try {
      await deleteEntry(date, scope.controller.signal, expected)
      if (!scope.active) return
      resolveWrite(writeKey)
      await queueMirrorRef.current(date, true, expected.fileId)
      if (!scope.active) return
      updateCache(prev => {
        const next = new Map(prev)
        next.delete(date)
        return next
      })
      storageAdapter.deleteEntry(date).catch(() => {})
      deleteCached(date).catch(() => {})
      if (draft) await deleteDraft(date, scope.email ?? undefined, draft.content, draft.savedAt).catch(reportDraftStorageError)
      broadcastMessage({ type: 'DIARY_REMOVED', date })
    } catch (e) {
      if (!scope.active) return
      if (e instanceof TokenExpiredError) { onExpiredRef.current(); throw e }
      if (e instanceof SaveConflictError) throw new EntryConflictError(e.remote)
      if (isNetworkFailure(e)) {
        await syncQueue.enqueue({
          id: `remove-${date}-${Date.now()}`,
          type: 'REMOVE',
          date,
          timestamp: Date.now(),
          fileId: expected.fileId,
          baseVersion: expected.baseVersion,
        }).then(() => {
          if (scope.active) resolveWrite(writeKey)
        }).catch(() => {
          if (scope.active) setFailedWrites(previous => new Set(previous).add(writeKey))
        })
      }
      throw e
    }
  }, [isSignedIn, updateCache, storageAdapter, syncQueue, getScope, resolveWrite])

  const search = useCallback(async (query: string): Promise<SearchResult> => {
    const scope = getScope()
    if (!isSignedIn || !scope || !query.trim()) return { results: [], unindexedCount: 0, totalCount: 0 }

    const terms = query.trim().split(/\s+/).filter(Boolean)
    const cached = cacheRef.current

    // Local pass: substring-match entries whose content is already cached.
    // This works offline and catches CJK text that Drive's fullText tokenizer
    // misses.
    const found = new Map<string, { snippet: string; text?: string }>()
    let uncachedCount = 0
    for (const [date, entry] of cached) {
      if (!entry.content) {
        uncachedCount++
        continue
      }
      const snippet = localMatchSnippet(entry.content.content, terms)
      if (snippet !== null) found.set(date, { snippet, text: entry.content.content })
    }

    // Remote pass: Drive fullText search covers entries without local content,
    // plus tokenizer matches that substring search can't reproduce.
    let failedCount = 0
    let unfetchedMatches = 0
    try {
      const files = await searchEntries(query, scope.controller.signal)
      if (!scope.active) return { results: [], unindexedCount: 0, totalCount: 0 }
      const candidates = files
        .map(f => ({ date: f.name.replace('diary-', '').replace(/\.(json|md|txt)$/, ''), fileId: f.id }))
        .filter(({ date }) => /^\d{4}-\d{2}-\d{2}$/.test(date) && !found.has(date))

      const toFetch: { date: string; fileId: string }[] = []
      for (const c of candidates) {
        const text = cached.get(c.date)?.content?.content
        if (text !== undefined) {
          // Content is cached but the substring pass missed it — Drive matched
          // via tokenization, so include it with a leading snippet.
          found.set(c.date, { snippet: headSnippet(text), text })
        } else {
          toFetch.push(c)
        }
      }

      toFetch.sort((a, b) => b.date.localeCompare(a.date))
      const limited = toFetch.slice(0, SEARCH_REMOTE_FETCH_LIMIT)
      unfetchedMatches = toFetch.length - limited.length

      await mapWithConcurrency(limited, 5, async ({ date, fileId }) => {
        if (!scope.active) return
        try {
          const loaded = await getEntryByDate(date, undefined, fileId, scope.controller.signal)
          if (!scope.active) return
          if (!loaded || loaded === 'not-modified') return
          const text = loaded.entry.content
          const snippet = localMatchSnippet(text, terms) ?? headSnippet(text)
          updateCache(prev => {
            const next = new Map(prev)
            const ex = next.get(date)
            if (ex) next.set(date, { ...ex, content: loaded.entry, snippet })
            return next
          })
          found.set(date, { snippet, text })
        } catch {
          failedCount++
        }
      })
    } catch {
      // Drive search unavailable (offline or API error) — fall back to the local
      // encrypted cache for entries evicted from the in-memory LRU. Decrypt only
      // the missing dates (bounded concurrency) instead of every cached body.
      let stillUncached = uncachedCount
      const missing = Array.from(cached.entries()).filter(([, entry]) => !entry.content).map(([date]) => date)
      if (missing.length > 0 && email !== null) {
        await mapWithConcurrency(missing, 4, async (date) => {
          if (!scope.active) return
          const e = await getCached(date).catch(() => null)
          if (!scope.active) return
          const mem = cached.get(date)
          if (!mem || mem.content || !e?.content) return
          if (e.owner !== undefined && e.owner !== email) return
          if (mem.meta.id !== e.meta.id || mem.meta.version !== e.meta.version) return
          stillUncached--
          const snippet = localMatchSnippet(e.content.content, terms)
          if (snippet !== null) found.set(date, { snippet, text: e.content.content })
        })
      }
      failedCount = Math.max(0, stillUncached)
    }

    if (!scope.active) return { results: [], unindexedCount: 0, totalCount: 0 }
    return { ...rankSearchResults(found, terms, query, unfetchedMatches), unindexedCount: failedCount }
  }, [isSignedIn, email, updateCache, getScope])

  const retryPendingSave = useCallback(async (): Promise<LoadedDiaryEntry | null> => {
    const pending = pendingSaveRef.current
    if (!pending) return null
    pendingSaveRef.current = null
    setPendingSaveDate(null)
    return save(pending.date, pending.content, pending.baseVersion, false, pending.baseContent, {
      baseFileId: pending.baseFileId, skipDraftCheckpoint: true, draftSavedAt: pending.draftSavedAt,
    })
  }, [save])

  const exportAll = useCallback(async (requestedDates: string[], onProgress?: (done: number, total: number) => void): Promise<DiaryExportResult> => {
    const scope = getScope()
    if (!isSignedIn || !scope) throw new Error('Not signed in')

    const folderRevision = scope.folderRevision
    const dates = [...new Set(requestedDates)].sort((a, b) => a.localeCompare(b))
    const total = dates.length
    let done = 0
    const entries: DiaryEntry[] = []
    const missing: string[] = []
    const failed: { date: string; error: string }[] = []
    await mapWithConcurrency(dates, 4, async (date) => {
      if (!scope.active || scope.folderRevision !== folderRevision) throw new DOMException('Diary session or folder changed', 'AbortError')
      try {
        const loaded = await getContent(date)
        if (!scope.active || scope.folderRevision !== folderRevision) throw new DOMException('Diary session or folder changed', 'AbortError')
        if (!loaded) missing.push(date)
        else entries.push({ date, content: loaded.entry.content })
      } catch (e) {
        if (!scope.active || scope.folderRevision !== folderRevision || (e instanceof DOMException && e.name === 'AbortError')) throw e
        failed.push({ date, error: e instanceof Error ? e.message : String(e) })
      }
      done += 1
      onProgress?.(done, total)
    })

    entries.sort((a, b) => a.date.localeCompare(b.date))
    missing.sort()
    failed.sort((a, b) => a.date.localeCompare(b.date))
    return { entries, missing, failed }
  }, [isSignedIn, getContent, getScope])

  // Imports previously-exported entries. Dates that already exist locally (or
  // that the server reports as a conflict, e.g. a stale cache snapshot) are
  // skipped rather than overwritten, so a re-run or a partial migration can
  // never clobber an entry written after the export was taken.
  const importAll = useCallback(async (
    entries: { date: string; content: string }[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<ImportResult> => {
    const scope = getScope()
    if (!isSignedIn || !scope) throw new Error('Not signed in')

    const total = entries.length
    let done = 0
    const imported: string[] = []
    const skipped: string[] = []
    const failed: string[] = []
    let interrupted: TokenExpiredError | DOMException | null = null

    await mapWithConcurrency(entries, 4, async ({ date, content }) => {
      if (interrupted) return
      if (!scope.active) {
        interrupted = new DOMException('Diary session changed', 'AbortError')
        return
      }
      try {
        if (cacheRef.current.has(date)) {
          skipped.push(date)
        } else {
          await save(date, content, null)
          imported.push(date)
        }
      } catch (e) {
        if (!scope.active) {
          interrupted = new DOMException('Diary session changed', 'AbortError')
        } else if (e instanceof TokenExpiredError) {
          interrupted = e
        } else if (e instanceof EntryConflictError) {
          skipped.push(date)
        } else {
          failed.push(date)
        }
      } finally {
        done += 1
        if (scope.active) onProgress?.(done, total)
      }
    })

    if (interrupted) throw interrupted
    return { imported, skipped, failed }
  }, [isSignedIn, save, getScope])

  // Prefetch a set of dates with bounded concurrency. Skips dates that have no
  // entry or whose content is already loaded; in-flight dedup in getContent
  // prevents racing with other prefetch paths.
  const prefetch = useCallback(async (dates: string[], concurrency = 3): Promise<void> => {
    const scope = getScope()
    if (!isSignedIn || !scope) return
    const targets = dates.filter(d => cacheRef.current.has(d) && !cacheRef.current.get(d)?.content)
    if (targets.length === 0) return
    await mapWithConcurrency(targets, Math.max(1, concurrency), async (d) => {
      if (!scope.active) return
      await getContent(d, { background: true }).catch(() => {})
    })
  }, [isSignedIn, getContent, getScope])

  const getContentRef = useLatestRef(getContent)

  // Interleave both directions, skipping days with no entry.
  useEffect(() => {
    if (!isSignedIn || !selectedDate || !freshListLoaded) return
    const id = setTimeout(() => {
      const prev = findAdjacentEntryDates(cacheRef.current.keys(), selectedDate, 'prev', NEIGHBOURS_PER_DIRECTION)
      const next = findAdjacentEntryDates(cacheRef.current.keys(), selectedDate, 'next', NEIGHBOURS_PER_DIRECTION)
      const neighbours: string[] = []
      for (let i = 0; i < NEIGHBOURS_PER_DIRECTION; i++) {
        if (prev[i]) neighbours.push(prev[i])
        if (next[i]) neighbours.push(next[i])
      }
      // Touch outer entries first to keep the closest pair newest in the LRU.
      for (const d of [...neighbours].reverse()) {
        if (cacheRef.current.get(d)?.content) touchContentLru(d)
      }
      for (const d of neighbours) {
        if (!cacheRef.current.get(d)?.content) void getContentRef.current(d, { background: true }).catch(() => {})
      }
    }, 300)
    return () => clearTimeout(id)
  }, [isSignedIn, selectedDate, freshListLoaded, touchContentLru])

  const checkEntryFreshness = useCallback(async (date: string, knownVersion: string | null): Promise<boolean> => {
    const scope = getScope()
    if (!isSignedIn || !scope) return false
    if (typeof navigator !== 'undefined' && !navigator.onLine) return false
    const cached = cacheRef.current.get(date)
    try {
      const result = await checkEntryMetadata(date, knownVersion ?? undefined, cached?.meta.id, scope.controller.signal)
      if (!scope.active) return false
      if (result === 'not-modified') return false
      if (result === null) {
        if (knownVersion !== null) {
          updateCache(prev => {
            if (!prev.has(date)) return prev
            const next = new Map(prev)
            next.delete(date)
            return next
          })
          return true
        }
        return false
      }
      if (result.version !== knownVersion) {
        updateCache(prev => {
          const next = new Map(prev)
          next.set(date, { meta: result })
          return next
        })
        return true
      }
      return false
    } catch (e) {
      if (!scope.active) return false
      if (e instanceof TokenExpiredError) onExpiredRef.current()
      return false
    }
  }, [isSignedIn, getScope, updateCache])

  // Surface drafts that need user action even when the date has no Drive file.
  useEffect(() => {
    const scope = getScope()
    if (!isSignedIn || !email || !scope) {
      setConflictedDates([])
      setLocalDraftDates([])
      return
    }
    let cancelled = false
    const refresh = () => {
      void getAllDrafts(email)
        .then(drafts => {
          if (cancelled || !scope.active) return
          const owned = drafts.filter(d => d.owner === undefined || d.owner === email)
          const updateDates = (matches: DraftEntry[]) => {
            const next = matches.map(d => d.date).sort((a, b) => b.localeCompare(a))
            return (prev: string[]) => prev.length === next.length && prev.every((v, idx) => v === next[idx]) ? prev : next
          }
          setConflictedDates(updateDates(owned.filter(d => d.conflicted)))
          setLocalDraftDates(updateDates(owned.filter(d => !d.conflicted && isRecoveryOnly(d))))
        })
        .catch(() => {})
    }
    refresh()
    const unsubscribe = subscribeDraftChanges(refresh)
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [isSignedIn, email, freshListLoaded, getScope])

  const dates = useMemo(() => getScope() ? Array.from(cache.keys()).sort((a, b) => b.localeCompare(a)) : [], [cache, getScope])
  const entryLengths = useMemo(() => {
    const lengths = new Map<string, number>()
    if (getScope()) {
      for (const [date, entry] of cache) {
        const length = entry.content?.content.length ?? entry.charCount
        if (length !== undefined) lengths.set(date, length)
      }
    }
    return lengths
  }, [cache, getScope])
  const hasLegacyMdFiles = useMemo(() => Boolean(getScope()) && Array.from(cache.values()).some(e => /\.md$/.test(e.meta.name)), [cache, getScope])

  return { loading, freshListLoaded, error, deletionCancelled, s3DeletionCancelled, queueError: queueError || failedWrites.size > 0, s3QueueError, dates, entryLengths, localDraftDates, conflictedDates, hasLegacyMdFiles, getContent, checkEntryFreshness, save, remove, search, refreshEntries, refreshSocketEntries, prefetch, savingCount, pendingSaveDate, retryPendingSave, exportAll, importAll }
}
