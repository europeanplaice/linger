import { withDiaryLock } from '../lib/entryWrites'
import { logClientError } from '../lib/clientLog'
import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import type { DiaryEntry, DiaryExportResult, DriveFileMeta, LoadedDiaryEntry } from '../types'
import { listEntries, searchEntries, getEntryByDate, checkEntryMetadata, saveEntry, deleteEntry, getChanges, TokenExpiredError, SaveConflictError } from '../api/driveEntries'
import { DeletionReviewRequired, getKnownDeletionGeneration, type DeletionReview } from '../api/diaryWrites'
import { prefetchS3EntryStatuses, rememberSavedEntryForS3, retryS3EntrySync } from '../api/s3Settings'
import { localMatchSnippet, rankSearchResults } from '../utils/diarySearch'
import { getAllCached, getCached, getCachedMany, putCached, deleteCached, clearCache, syncCachedBatch, updateCachedMeta } from '../lib/secureCache'
import { assignDraftOperation } from '../lib/secureDrafts'
import { getAllDrafts, getDraft, putDraft, deleteDraft, markDraftConflicted, nextDraftCheckpointTime, reportDraftStorageError, subscribeDraftChanges } from '../lib/draftStorage'
import type { CachedEntry, DraftEntry } from '../lib/diaryCache'
import { LocalStorageAdapter } from '../lib/storageAdapter'
import { isTransientDriveError, replaySyncQueue } from '../lib/replaySyncQueue'
import { SyncQueueManager } from '../lib/syncQueue'
import { useDiaryRetry } from './useDiaryRetry'
import { preserveConflict } from '../lib/conflictBackup'
import { mergeConflictTexts } from '../utils/conflictDiff'
import { broadcastMessage } from '../utils/tabSync'
import { ACCOUNT_INVALIDATED_EVENT, AUTH_EVENT_KEY, accountIdentity, getAccountSnapshot, matchesAuthEventAccount, readAuthEvent } from '../lib/accountSession'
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

function sharedFile(meta: DriveFileMeta): boolean {
  return meta.shared === true || meta.ownedByMe === false || Boolean(meta.driveId)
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
  operationId?: string
  baseFileId?: string | null
  keepalive?: boolean
  controlKeepalive?: boolean
  mergeOnConflict?: boolean
  preserveConflict?: boolean
  skipDraftCheckpoint?: boolean
  beforeAcquire?: () => Promise<void>
}

interface SaveOptions extends DiarySaveOptions {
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
  sharedEntryId: string | null
  entryLengths: ReadonlyMap<string, number>
  localDraftDates: string[]
  conflictedDates: string[]                            // sorted desc; offline drafts that hit a conflict
  hasLegacyMdFiles: boolean                            // any entry still stored as .md (pre-.txt migration)
  peekCachedEntry: (date: string) => LoadedDiaryEntry | null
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

export class QueuedDeletionError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Deletion queued', { cause })
    this.name = 'QueuedDeletionError'
  }
}

import { EntryConflictError } from '../lib/diaryErrors'
export { EntryConflictError }

type PendingSave = { operationId: string; date: string; content: string; baseFileId: string | null; baseVersion: string | null; baseContent?: string | null; draftSavedAt?: number; preserveConflict?: boolean }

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

export function useDiary(
  authStatus: AuthStatus,
  email: string | null,
  onExpired: () => void,
  onEntriesEvicted?: (dates: string[]) => void,
  selectedDate?: string,
  googleSub: string | null = null,
  externalEditingDates?: readonly string[],
  s3BackupEnabled?: boolean | null,
  onDeletionReview?: (review: DeletionReview) => void,
): DiaryState {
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
  const reviewRef = useLatestRef(onDeletionReview)
  const onEvictedRef = useLatestRef(onEntriesEvicted)

  const storageAdapter = useMemo(() => new LocalStorageAdapter(), [])
  const syncQueue = useMemo(() => new SyncQueueManager(email ?? undefined), [email])
  const scopeRef = useRef<DiaryScope | null>(null)
  const [signedOutSyncTick, setSignedOutSyncTick] = useState(0)

  // A sibling tab can be locked and signed out via VAULT_LOCKED before the
  // initiating tab finishes /auth/logout and announces account: null. Re-run
  // signed-out cleanup once the cleared auth event arrives.
  useEffect(() => {
    if (authStatus !== 'signedOut') return
    const refresh = () => {
      if (readAuthEvent()?.account === null && readSessionOwner() !== null) {
        setSignedOutSyncTick(tick => tick + 1)
      }
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === AUTH_EVENT_KEY || event.key === null) refresh()
    }
    window.addEventListener(ACCOUNT_INVALIDATED_EVENT, refresh)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(ACCOUNT_INVALIDATED_EVENT, refresh)
      window.removeEventListener('storage', onStorage)
    }
  }, [authStatus])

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
  const queueMirrorRef = useLatestRef(async (date: string, remove: boolean, fileId: string, saved?: { version?: string; content: string }) => {
    const scope = getScope()
    if (!scope || s3BackupEnabled === undefined || (!remove && s3BackupEnabled === false)) return
    const account = getAccountSnapshot()
    const key = `s3:${remove}:${date}:${fileId}`
    if (!remove && saved?.version) rememberSavedEntryForS3(date, fileId, saved.version, saved.content)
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

  // Keep drafts and pending changes for the next login to the same account.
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
    const sharingUpdates: Array<{ date: string; meta: DriveFileMeta }> = []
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
      if (syncPersistentCache) {
        if (!metaUnchanged) {
          toUpsert.push(canReuseContent && existing?.content
            ? { date, meta: f, content: existing.content, snippet: existing.snippet }
            : { date, meta: f })
        } else if (existing && sharedFile(existing.meta) !== sharedFile(f)) {
          if (canReuseContent && existing.content) {
            toUpsert.push({ date, meta: f, content: existing.content, snippet: existing.snippet })
          } else {
            sharingUpdates.push({ date, meta: f })
          }
        }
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

    if (syncPersistentCache && (toUpsert.length > 0 || toDelete.length > 0 || sharingUpdates.length > 0)) {
      // Background IDB sync — non-blocking, batched in one transaction.
      const owner = scope.email ?? undefined
      const ownedUpserts = toUpsert.map(e => ({ ...e, owner }))
      const syncing = Promise.all([
        ownedUpserts.length > 0 || toDelete.length > 0 ? syncCachedBatch(ownedUpserts, toDelete).catch(() => {}) : undefined,
        ...(owner ? sharingUpdates.map(u => updateCachedMeta(owner, u.date, u.meta).catch(() => {})) : []),
      ])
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

  const peekCachedEntry = useCallback((date: string): LoadedDiaryEntry | null => {
    const cached = getScope() ? cacheRef.current.get(date) : undefined
    return cached?.content ? { entry: cached.content, meta: cached.meta } : null
  }, [getScope])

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
            if (sharedFile(meta) !== sharedFile(idbEntry.meta)) {
              void putCached({ owner: email, date, meta, content: idbEntry.content, snippet: idbEntry.snippet }).catch(() => {})
            }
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
      (account.clearSharedData && (!authEvent || matchesAuthEventAccount(authEvent.account, accountIdentity({ email, googleSub })))))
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
        logClientError('entries_load', e)
        setError(String(e))
        setFreshListLoaded(false)
      } finally {
        scope.releaseCache()
        if (scope.active) setLoading(false)
      }
    })()
  }, [authStatus, isSignedIn, email, googleSub, signedOutSyncTick, loadEntryList, updateCache, getContent, clearLocalData, getScope])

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
      const sharingUpdates: Array<{ date: string; meta: DriveFileMeta }> = []
      const evicted: string[] = []

      // Permission-only changes update the warning but must not reload the editor.
      let contentChanged = false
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
          shared: change.file!.shared,
          ownedByMe: change.file!.ownedByMe,
          driveId: change.file!.driveId,
        }
        const existing = next.get(date)
        if (existing) {
          // Version changed → evict content so it is re-fetched on next access.
          if (existing.meta.id !== meta.id || existing.meta.version !== meta.version) {
            contentChanged = true
            if (existing.content) evicted.push(date)
            next.set(date, { meta })
            toUpsert.push({ date, meta })
          } else {
            if (sharedFile(existing.meta) !== sharedFile(meta)) {
              if (existing.content) {
                toUpsert.push({ date, meta, content: existing.content, snippet: existing.snippet })
              } else if (syncPersistentCache) {
                sharingUpdates.push({ date, meta })
              }
            }
            next.set(date, { ...existing, meta })
          }
        } else {
          // New file added on another device.
          contentChanged = true
          next.set(date, { meta })
          toUpsert.push({ date, meta })
        }
      }

      updateCache(() => next)
      if (evicted.length) onEvictedRef.current?.(evicted)
      if (syncPersistentCache && (toUpsert.length > 0 || toDelete.length > 0 || sharingUpdates.length > 0)) {
        const owner = scope.email ?? undefined
        if (toUpsert.length > 0 || toDelete.length > 0) {
          const ownedUpserts = toUpsert.map(e => ({ ...e, owner }))
          syncCachedBatch(ownedUpserts, toDelete).catch(() => {})
        }
        if (owner) {
          for (const u of sharingUpdates) void updateCachedMeta(owner, u.date, u.meta).catch(() => {})
        }
      }
      return contentChanged || toDelete.length > 0
    } catch (e) {
      if (!scope.active) return false
      if (e instanceof TokenExpiredError) { onExpiredRef.current(); return false }
      throw e
    }
  }, [isSignedIn, email, loadEntryList, updateCache, getScope])

  // Drive can change permissions without changing the text. Keep the
  // verified content paired with its version when updating the warning.
  const refreshSharing = useCallback((date: string, meta: DriveFileMeta) => {
    const current = cacheRef.current.get(date)
    if (!current || current.meta.id !== meta.id || current.meta.version !== meta.version ||
        sharedFile(current.meta) === sharedFile(meta)) return
    const entry = { ...current, meta: { ...current.meta, shared: meta.shared, ownedByMe: meta.ownedByMe, driveId: meta.driveId } }
    updateCache(previous => new Map(previous).set(date, entry))
    if (email) {
      if (entry.content) void putCached({ owner: email, date, ...entry }).catch(() => {})
      else void updateCachedMeta(email, date, entry.meta).catch(() => {})
    }
  }, [email, updateCache])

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
      if (meta && latest?.meta.id === meta.id && latest.meta.version === meta.version) {
        if (latest === before) refreshSharing(date, meta)
        return
      }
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
  }, [getScope, isSignedIn, loadEntryList, updateCache, refreshSharing, onExpiredRef])

  const save = useCallback(async (date: string, content: string, baseVersion: string | null, force = false, baseContent?: string | null, options?: SaveOptions): Promise<LoadedDiaryEntry> => {
    const scope = getScope()
    if (!isSignedIn || !scope) throw new Error('Not signed in')
    const baseFileId = options?.baseFileId === undefined ? cacheRef.current.get(date)?.meta.id ?? null : options.baseFileId

    // Dispatch the checkpoint at call time, before this operation can wait behind
    // another save for the same date. Later typing checkpoints are therefore
    // ordered after this captured snapshot.
    const operationId = options?.operationId ?? crypto.randomUUID()
    const checkpointTime = email !== null && !options?.skipDraftCheckpoint ? nextDraftCheckpointTime() : options?.draftSavedAt
    const checkpointDraft = email !== null && !options?.skipDraftCheckpoint && checkpointTime !== undefined
      ? {
          owner: email,
          date,
          content,
          baseFileId,
          baseVersion,
          baseContent: baseContent ?? null,
          operationId,
          savedAt: checkpointTime,
          recoveryOnly: false,
          ...(options?.preserveConflict ? { conflicted: true } : {}),
        }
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
        const waitForDraft = async () => {
          const checkpointResult = await checkpoint
          if (!checkpointResult.ok) throw checkpointResult.error ?? new Error('Could not save recovery draft')
        }
        // Overlap entry key derivation with IndexedDB, keeping Drive reads behind the checkpoint.
        const legacyDraft = options?.baseFileId === null && baseVersion !== null && !force
        const callerBeforeAcquire = options?.beforeAcquire
        const beforeAcquire = callerBeforeAcquire
          ? (!legacyDraft ? callerBeforeAcquire : undefined)
          : (!options?.keepalive && checkpointDraft && !legacyDraft ? waitForDraft : undefined)
        if (!options?.keepalive && !beforeAcquire) {
          if (callerBeforeAcquire) await callerBeforeAcquire()
          else await waitForDraft()
        }
        let fileId = baseFileId ?? undefined
        let version = baseVersion
        const requestOptions = {
          operationId,
          signal: scope.controller.signal,
          keepalive: options?.keepalive,
          ...(options?.controlKeepalive !== undefined ? { controlKeepalive: options.controlKeepalive } : {}),
        }
        let meta: DriveFileMeta
        // Old drafts have no file identity. Confirm their base text before
        // associating them with a current file and using its version.
        if (legacyDraft) {
          const remote = await getContent(date, { forceNetwork: true, skipSaveWait: true })
          if (!scope.active) throw new DOMException('Diary session changed', 'AbortError')
          if (!remote?.meta.version || remote.entry.content !== baseContent) throw new SaveConflictError(remote)
          fileId = remote.meta.id
          version = remote.meta.version
        }
        try {
          meta = await saveEntry(date, entry, { ...requestOptions, ...(beforeAcquire && { beforeAcquire }), fileId, baseVersion: version, baseContent, force, asyncFinish: true })
        } catch (error) {
          if (!scope.active || !options?.mergeOnConflict || force || !(error instanceof SaveConflictError) || error.replay) throw error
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
            ...requestOptions, fileId: remote.meta.id, baseVersion: remote.meta.version, baseContent: remote.entry.content, force: false, asyncFinish: true,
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
        broadcastMessage({ type: 'DIARY_UPDATED', date })
        if (options?.keepalive) {
          const checkpointResult = await checkpoint
          if (!checkpointResult.ok) reportDraftStorageError()
        }
        // Persist the S3 retry before releasing the recovery draft.
        if (scope.active) await queueMirrorRef.current(date, false, meta.id, { version: meta.version, content: entry.content })
        // A successful merge consumes the original checkpoint. Keep a newer
        // draft if the user typed during either request.
        await deleteDraft(date, email ?? undefined, content, checkpointTime).catch(reportDraftStorageError)
        return { entry, meta }
      } catch (e) {
        if (!scope.active) throw new DOMException('Diary session changed', 'AbortError')
        if (e instanceof TokenExpiredError) {
          pendingSaveRef.current = { operationId, date, content, baseFileId, baseVersion, baseContent, draftSavedAt: checkpointTime, preserveConflict: options?.preserveConflict }
          setPendingSaveDate(date)
          onExpiredRef.current()
          throw e
        }
        if (e instanceof DeletionReviewRequired) reviewRef.current?.(e.review)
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
          if ((options?.mergeOnConflict || options?.preserveConflict) && checkpointDraft) {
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
  }, [isSignedIn, email, updateCache, touchContentLru, getContent, getScope])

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

  const applyRemoval = useCallback(async (scope: DiaryScope, date: string, fileId: string) => {
    resolveWrite(`remove:${date}:${fileId}`)
    await queueMirrorRef.current(date, true, fileId)
    if (!scope.active) return
    const current = cacheRef.current.get(date)
    if (current && current.meta.id !== fileId) return
    updateCache(prev => {
      const next = new Map(prev)
      next.delete(date)
      return next
    })
    storageAdapter.deleteEntry(date).catch(() => {})
    deleteCached(date).catch(() => {})
    broadcastMessage({ type: 'DIARY_REMOVED', date })
  }, [resolveWrite, queueMirrorRef, cacheRef, updateCache, storageAdapter])

  // Push drafts persisted while offline back to Drive. Runs after the initial
  // Drive sync and whenever connectivity returns. The date open in the editor
  // (here or in another open tab) is skipped — that editor owns the draft.
  const replayDrafts = useCallback(async (): Promise<void> => {
    const scope = getScope()
    if (!isSignedIn || !scope?.ready || replayingDraftsRef.current) return
    if (typeof navigator !== 'undefined' && !navigator.onLine) return
    replayingDraftsRef.current = true
    const runReplay = async () => {
      const result = await replaySyncQueue(syncQueue, {
        owner: scope.email,
        signal: scope.controller.signal,
        onDeleted: async (date, id, deletedAt) => {
          if (scope.email) {
            const superseded = await getDraft(date, scope.email).catch(() => undefined)
            if (superseded && superseded.savedAt <= deletedAt && (!superseded.baseFileId || superseded.baseFileId === id)) {
              await deleteDraft(date, scope.email, superseded.content, superseded.savedAt).catch(() => {})
            }
          }
          await applyRemoval(scope, date, id)
          // The originating tab does not receive its own broadcast.
          if (scope.active) onEvictedRef.current?.([date])
        },
        onReview: reviewRef.current,
      })
      if (!scope.active) return
      if (result.deletionCancelled) setDeletionCancelled(true)
      if (result.s3DeletionCancelled) setS3DeletionCancelled(true)
      if (result.storageFailed || !result.expired) setQueueError(result.storageFailed)
      if (result.s3Failed || (!result.expired && !result.storageFailed)) setS3QueueError(result.s3Failed)
      if (result.expired) {
        onExpiredRef.current()
        return
      }

      const [drafts, pendingItems] = await Promise.all([
        getAllDrafts(scope.email ?? undefined).catch(() => [] as DraftEntry[]),
        syncQueue.getPending().catch(() => []),
      ])
      const pendingRemoves = pendingItems.filter(item => item.type === 'REMOVE')
      for (const draft of drafts) {
        if (!scope.active) return
        if (draft.owner !== undefined && draft.owner !== scope.email) continue
        if (draft.conflicted || isRecoveryOnly(draft)) continue
        if (pendingRemoves.some(item => item.date === draft.date && draft.savedAt <= item.timestamp)) continue
        if (draft.date === selectedDateRef.current || saveQueueRef.current.has(draft.date)) continue
        if (await isEditingInSiblingTab(scope.email, draft.date)) continue
        const latestDraft = await getDraft(draft.date, scope.email ?? undefined).catch(() => undefined)
        if (!scope.active) return
        if (!latestDraft || latestDraft.conflicted || isRecoveryOnly(latestDraft) || latestDraft.content !== draft.content || latestDraft.savedAt !== draft.savedAt ||
          latestDraft.baseFileId !== draft.baseFileId || latestDraft.baseVersion !== draft.baseVersion || latestDraft.baseContent !== draft.baseContent) continue
        // A sibling can revert to our stale cached text. Only the versioned save
        // can confirm the submitted draft before releasing its recovery checkpoint.
        try {
          const operationId = latestDraft.operationId ?? crypto.randomUUID()
          if (!latestDraft.operationId && !await assignDraftOperation(latestDraft, operationId)) continue
          if (!scope.active) return
          await save(draft.date, draft.content, draft.baseVersion, false, draft.baseContent, {
            baseFileId: draft.baseFileId ?? null, skipDraftCheckpoint: true, operationId, draftSavedAt: draft.savedAt, mergeOnConflict: true,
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
      await withDiaryLock(`linger-draft-replay:${scope.email ?? ''}`, runReplay)
    } finally {
      if (scope.active) replayingDraftsRef.current = false
    }
  }, [isSignedIn, save, syncQueue, applyRemoval, getScope, isEditingInSiblingTab])

  useDiaryRetry({ isSignedIn, freshListLoaded, email, syncQueue, replayDrafts, setQueueError, setS3QueueError })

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
    let deletionGeneration: number | undefined
    try {
      await deleteEntry(date, scope.controller.signal, expected, {
        onGeneration: generation => { deletionGeneration ??= generation },
      })
      if (!scope.active) return
      await applyRemoval(scope, date, expected.fileId)
      if (scope.active && draft) await deleteDraft(date, scope.email ?? undefined, draft.content, draft.savedAt).catch(reportDraftStorageError)
    } catch (e) {
      if (!scope.active) return
      if (e instanceof TokenExpiredError) { onExpiredRef.current(); throw e }
      if (e instanceof DeletionReviewRequired) {
        reviewRef.current?.(e.review)
        throw e
      }
      if (e instanceof SaveConflictError) throw new EntryConflictError(e.remote)
      if (isTransientDriveError(e)) {
        const queuedGeneration = deletionGeneration ?? await getKnownDeletionGeneration(date).catch(() => undefined)
        const queuedAt = Math.max(nextDraftCheckpointTime(), draft?.savedAt ?? 0)
        try {
          await syncQueue.enqueue({
            id: crypto.randomUUID(), type: 'REMOVE', date, timestamp: queuedAt,
            fileId: expected.fileId, baseVersion: expected.baseVersion,
            deletionGeneration: queuedGeneration,
          })
        } catch {
          if (scope.active) setFailedWrites(previous => new Set(previous).add(writeKey))
          throw e
        }
        if (scope.active) resolveWrite(writeKey)
        throw new QueuedDeletionError(e)
      }
      throw e
    }
  }, [isSignedIn, applyRemoval, syncQueue, getScope, resolveWrite])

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
            // A search hit is not an authoritative list refresh. Only fill
            // an empty slot for the exact file revision we just read.
            const ex = prev.get(date)
            if (!ex || ex.content || !loaded.meta.version || ex.meta.id !== loaded.meta.id ||
                ex.meta.version !== loaded.meta.version) return prev
            const next = new Map(prev)
            next.set(date, { ...ex, content: loaded.entry, snippet })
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
        const entries = await getCachedMany(missing).catch(() => new Map<string, CachedEntry>())
        if (scope.active) {
          for (const date of missing) {
            const e = entries.get(date)
            const mem = cached.get(date)
            if (!mem || mem.content || !e?.content) continue
            if (e.owner !== undefined && e.owner !== email) continue
            if (mem.meta.id !== e.meta.id || mem.meta.version !== e.meta.version) continue
            stillUncached--
            const snippet = localMatchSnippet(e.content.content, terms)
            if (snippet !== null) found.set(date, { snippet, text: e.content.content })
          }
        }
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
      baseFileId: pending.baseFileId, skipDraftCheckpoint: true, operationId: pending.operationId, draftSavedAt: pending.draftSavedAt, preserveConflict: pending.preserveConflict,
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
    const controller = new AbortController()
    let s3Timer: ReturnType<typeof setTimeout> | undefined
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
      const s3Targets = s3BackupEnabled === true
        ? [prev[0], next[0]].filter((d): d is string => Boolean(d))
        : []
      const s3TargetSet = new Set(s3Targets)
      const pendingS3Drive: Promise<unknown>[] = []
      for (const d of neighbours) {
        if (!cacheRef.current.get(d)?.content) {
          const p = getContentRef.current(d, { background: true }).catch(() => {})
          if (s3TargetSet.has(d)) pendingS3Drive.push(p)
        }
      }
      if (s3Targets.length > 0) {
        void Promise.allSettled(pendingS3Drive).then(() => {
          if (controller.signal.aborted) return
          // Wait briefly past Drive prefetch so rapid paging does not trigger STS exchanges.
          s3Timer = setTimeout(() => {
            if (controller.signal.aborted) return
            const entries = s3Targets.flatMap(d => {
              const meta = cacheRef.current.get(d)?.meta
              return meta?.id && meta.version ? [{ date: d, fileId: meta.id, version: meta.version }] : []
            })
            if (entries.length > 0) {
              void prefetchS3EntryStatuses(entries, controller.signal)
            }
          }, 400)
        })
      }
    }, 300)
    return () => {
      clearTimeout(id)
      clearTimeout(s3Timer)
      controller.abort()
    }
  }, [isSignedIn, selectedDate, freshListLoaded, s3BackupEnabled, touchContentLru])

  const checkEntryFreshness = useCallback(async (date: string, knownVersion: string | null): Promise<boolean> => {
    const scope = getScope()
    if (!isSignedIn || !scope) return false
    if (typeof navigator !== 'undefined' && !navigator.onLine) return false
    const cached = cacheRef.current.get(date)
    const revision = scope.folderRevision
    try {
      const result = await checkEntryMetadata(date, undefined, cached?.meta.id, scope.controller.signal)
      if (!scope.active || scope.folderRevision !== revision || cacheRef.current.get(date) !== cached) return false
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
      if (result.version !== knownVersion || (cached && result.id !== cached.meta.id)) {
        updateCache(prev => {
          const next = new Map(prev)
          next.set(date, { meta: result })
          return next
        })
        return true
      }
      refreshSharing(date, result)
      return false
    } catch (e) {
      if (!scope.active) return false
      if (e instanceof TokenExpiredError) onExpiredRef.current()
      return false
    }
  }, [isSignedIn, getScope, updateCache, refreshSharing])

  // Surface drafts that need user action even when the date has no Drive file.
  useEffect(() => {
    const scope = getScope()
    if (!isSignedIn || !email || !scope) {
      setConflictedDates([])
      setLocalDraftDates([])
      return
    }
    let cancelled = false
    let initialized = false
    let needsRefresh = false
    const applyDate = (date: string, present: boolean) => (prev: string[]) => {
      const has = prev.includes(date)
      if (present === has) return prev
      if (!present) return prev.filter(d => d !== date)
      return [...prev, date].sort((a, b) => b.localeCompare(a))
    }
    const refresh = () => {
      needsRefresh = false
      void getAllDrafts(email)
        .then(drafts => {
          if (cancelled || !scope.active) return
          if (needsRefresh) {
            refresh()
            return
          }
          const owned = drafts.filter(d => d.owner === undefined || d.owner === email)
          const updateDates = (matches: DraftEntry[]) => {
            const next = matches.map(d => d.date).sort((a, b) => b.localeCompare(a))
            return (prev: string[]) => prev.length === next.length && prev.every((v, idx) => v === next[idx]) ? prev : next
          }
          setConflictedDates(updateDates(owned.filter(d => d.conflicted)))
          setLocalDraftDates(updateDates(owned.filter(d => !d.conflicted && isRecoveryOnly(d))))
          initialized = true
        })
        .catch(() => {})
    }
    refresh()
    const unsubscribe = subscribeDraftChanges(event => {
      if (cancelled || !scope.active) return
      if (!event) {
        needsRefresh = true
        refresh()
        return
      }
      if (!initialized) {
        needsRefresh = true
        return
      }
      if (event.kind === 'put') {
        const draft = event.draft
        if (draft.owner !== undefined && draft.owner !== email) return
        setConflictedDates(applyDate(draft.date, Boolean(draft.conflicted)))
        setLocalDraftDates(applyDate(draft.date, !draft.conflicted && isRecoveryOnly(draft)))
        return
      }
      if (event.owner !== email) return
      setConflictedDates(applyDate(event.date, false))
      setLocalDraftDates(applyDate(event.date, false))
    })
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

  const selected = selectedDate && getScope() ? cache.get(selectedDate)?.meta : undefined
  const sharedEntryId = selected && sharedFile(selected) ? selected.id : null
  return { sharedEntryId, loading, freshListLoaded, error, deletionCancelled, s3DeletionCancelled, queueError: queueError || failedWrites.size > 0, s3QueueError, dates, entryLengths, localDraftDates, conflictedDates, hasLegacyMdFiles, getContent, peekCachedEntry, checkEntryFreshness, save, remove, search, refreshEntries, refreshSocketEntries, prefetch, savingCount, pendingSaveDate, retryPendingSave, exportAll, importAll }
}
