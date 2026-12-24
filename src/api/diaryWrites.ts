import { outsideHistory, saveOperation } from '../lib/saveOperations'
import { matchesDeleteTarget, needsVersionCheck } from '../lib/entryWrites'
import { shouldUseKeepaliveForSave } from '../lib/localFirstSave'
import { ENTRY_BYTES } from './limitedResponse'
import { getAccountSnapshot } from '../lib/accountSession'
import { diaryCrypto } from '../lib/diaryCrypto'
import { isDiaryWriteSocketOpen, sendDiaryWriteViaSocket } from '../lib/diarySocketRpc'
import { deletionReceipt, WRITE_LEASE_MS, type WriteCommand, type WriteReply } from '../lib/diaryProtocol'
import { getVaultRevision, getVaultUserId } from '../lib/passkeyVault'
import { SecureLocalData } from '../lib/secureLocalData'
import type { DiaryEntry, DriveFileMeta } from '../types'
import {
  apiFetch, checkedUploadUrl, DIARY_SUMMARY_FIELDS, DRIVE_FILES_URL as FILES, DriveHttpError, driveFetch,
  SaveConflictError, TokenExpiredError, type SaveEntryOptions,
} from './driveClient'
import {
  clearCachedFolderId, findEntryMetaDirect, getCachedFolderId, getDiaryFileMetaDirect, readVerifiedEntry,
  rejectOnCallerAbort, resolveCurrentFolderId, syncCachedFolderId, verifyFolder,
} from './driveFiles'

const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files'
const FIELDS = DIARY_SUMMARY_FIELDS + ',sha256Checksum'
const ID = /^[\w-]{10,200}$/
const FOLDER_ID_RE = /^[\w-]{1,256}$/
const DIRECT_PATCH_SAFETY_MARGIN_MS = 10_000
const DIRECT_PATCH_MIN_TIMEOUT_MS = 5_000
const DIRECT_PATCH_MAX_TIMEOUT_MS = 20_000
const JSON_HEADERS = { 'Content-Type': 'application/json' }
type Upload = { date: string; fileId: string; url: string; bytes: number }
type Trash = { date: string; fileId: string; baseVersion: string }
type Pending = Upload | Trash
type DeletionAttempt = { generation: number } | { onGeneration: (generation: number) => void }

// The opaque record distinguishes two interrupted deletions of the same file.
// Keep it in memory and compare it again under a fresh lease on confirmation.
export interface DeletionReview {
  date: string
  fileId: string
  version: string
  pending: string
}

export class DeletionReviewRequired extends DriveHttpError {
  constructor(readonly review: DeletionReview) {
    super(409, 'The entry changed after an interrupted deletion')
  }
}

type Vault = ReturnType<typeof diaryCrypto>

interface PendingFinishEntry {
  promise: Promise<void>
  lease: string
  hint: string | null
  event: string | null
  rollover: boolean
}

const DELETION_GENERATION_STORE = 'deletion-generation'
const knownGenerations = new Map<string, number>()
const knownEpochs = new Map<string, number>()
const pendingCreateIds = new Map<string, { folderId: string; fileId: string }>()
const sameTabPendingFinishes = new Map<string, PendingFinishEntry>()

export async function flushPendingFinishes(): Promise<void> {
  await Promise.allSettled([...sameTabPendingFinishes.values()].map(entry => entry.promise))
}

function generationMemoryKey(entryKey: string): string {
  return `${getVaultUserId() ?? ''}:${getVaultRevision()}:${entryKey}`
}

function generationStore(): SecureLocalData<number> | null {
  if (typeof indexedDB === 'undefined') return null
  const account = getAccountSnapshot()
  if (!account.verifiedEmail || !getVaultUserId()) return null
  return new SecureLocalData<number>(DELETION_GENERATION_STORE, account.verifiedEmail)
}

function recordDeletionGenerationForKey(entryKey: string, generation: number | undefined): void {
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) return
  const key = generationMemoryKey(entryKey)
  const previous = knownGenerations.get(key)
  if (previous !== undefined && previous >= generation) return
  knownGenerations.set(key, generation)
  const store = generationStore()
  if (store && generation > 0) {
    void store.update(entryKey, current => Math.max(current ?? 0, generation)).catch(() => {})
  }
}

export async function getKnownDeletionGeneration(date: string): Promise<number | undefined> {
  try {
    const vault = diaryCrypto()
    const entryKey = await vault.entryKey(date)
    vault.assertCurrent()
    const cached = knownGenerations.get(generationMemoryKey(entryKey))
    if (cached !== undefined) return cached
    const store = generationStore()
    if (!store) return undefined
    const stored = await store.get(entryKey).catch(() => null)
    vault.assertCurrent()
    if (typeof stored === 'number' && Number.isSafeInteger(stored) && stored >= 0) {
      knownGenerations.set(generationMemoryKey(entryKey), stored)
      return stored
    }
    return undefined
  } catch {
    return undefined
  }
}

async function command(input: WriteCommand, signal?: AbortSignal, keepalive = false) {
  if (!keepalive) {
    const wsReply = await sendDiaryWriteViaSocket(input, signal)
    if (wsReply !== null) {
      if (wsReply.status === 'busy') throw new DriveHttpError(429, 'Diary writer busy')
      if (wsReply.status === 'stale') throw new DriveHttpError(409, 'Write lease expired')
      if (wsReply.status !== 'ok' && wsReply.status !== 'legacy') throw new DriveHttpError(503, 'Write not confirmed')
      return wsReply
    }
  }
  const { data } = await apiFetch<WriteReply>('/api/drive/upload', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(input), signal, keepalive,
  })
  if (data?.status !== 'ok' && data?.status !== 'legacy') throw new DriveHttpError(503, 'Write not confirmed')
  return data
}

export async function getEntryFileIdHint(date: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const vault = diaryCrypto()
    const entryKey = await vault.entryKey(date)
    vault.assertCurrent()
    const result = await command({ action: 'hint', entryKey }, signal)
    if (result.status === 'ok') {
      recordDeletionGenerationForKey(entryKey, result.deletionGeneration)
      const memKey = generationMemoryKey(entryKey)
      if (typeof result.writeEpoch === 'number') {
        knownEpochs.set(memKey, result.writeEpoch)
      } else {
        knownEpochs.delete(memKey)
      }
    }
    return result.status === 'ok' && result.hint ? await vault.open<string>('hint:' + entryKey, result.hint) : null
  } catch (error) {
    if (error instanceof TokenExpiredError || signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error
    return null
  }
}

function receipt(pending: Upload, meta: DriveFileMeta) {
  if (meta?.id !== pending.fileId || !meta.version ||
    !['txt', 'md'].some(ext => meta.name === `diary-${pending.date}.${ext}`)) {
    throw new DriveHttpError(502, 'Invalid upload receipt')
  }
  return meta
}

async function sessionRequest(upload: Upload, init: RequestInit, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(45_000)
  return fetch(checkedUploadUrl(upload.url), {
    ...init, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
}

async function settle(upload: Upload, signal?: AbortSignal): Promise<DriveFileMeta | null> {
  // Never release an incomplete session just because the lease expired.
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await sessionRequest(upload, {
      method: 'PUT', headers: { 'Content-Range': `bytes */${upload.bytes}` },
    }, signal)
    if (response.ok) return receipt(upload, await response.json())
    await response.body?.cancel()
    if ([404, 410, 499].includes(response.status)) return null
    if (response.status !== 308 || attempt) break
    const cancel = await sessionRequest(upload, { method: 'DELETE' }, signal)
    await cancel.body?.cancel()
  }
  throw new DriveHttpError(503, 'Could not confirm previous upload')
}

async function request(vault: Vault, input: WriteCommand, signal?: AbortSignal, keepalive = false) {
  for (let i = 0; i <= 32; i++) {
    vault.assertCurrent()
    const reply = await command(input, signal, keepalive)
    vault.assertCurrent()
    if (reply.status === 'ok') return reply
    // Pre-upgrade sessions are encrypted under the old metadata subkey.
    // Verify expiry or a receipt before retiring the exact legacy record.
    const { entryKey, pending } = reply
    const old = await vault.openServerRecord<Upload>('diary-writer:upload:pending:' + entryKey, pending)
    const result = await settle(old, signal)
    const newKey = await vault.entryKey(old.date)
    const hint = await vault.seal('hint:' + newKey, old.fileId)
    const event = result && await vault.seal('event', { type: 'DIARY_UPDATED', date: old.date, version: result.version })
    vault.assertCurrent()
    await command({ action: 'retire', entryKey, pending, newKey, hint, event }, signal)
  }
  throw new DriveHttpError(503, 'Pending writes remain')
}

async function existing(fileId: string, date: string, signal?: AbortSignal, verifiedFolder?: Promise<string>) {
  try {
    const meta = await getDiaryFileMetaDirect(fileId, date, signal, undefined, verifiedFolder)
    if (meta.id !== fileId) throw new DriveHttpError(409, 'Unexpected file identity')
    return meta
  } catch (error) {
    if (error instanceof DriveHttpError && error.status === 404) return null
    throw error
  }
}

type Recovery =
  | { drain: true; keep?: DeletionReview }
  | { drain?: false; retryTrash?: Trash; deletionAttempt?: DeletionAttempt; rolloverPrev?: { lease: string; hint: string | null; event: string | null } }

async function acquire(vault: Vault, entryKey: string, signal?: AbortSignal, recovery: Recovery = {}) {
  const { drain } = recovery
  const keep = drain ? recovery.keep : undefined
  const retryTrash = !drain ? recovery.retryTrash : undefined
  const deletionAttempt = !drain ? recovery.deletionAttempt : undefined
  const rolloverPrev = !drain ? recovery.rolloverPrev : undefined
  const check = () => {
    vault.assertCurrent()
    signal?.throwIfAborted()
  }
  let hadPending = false
  for (let i = 0; i < 3; i++) {
    check()
    const acquiredAt = Date.now()
    const acquireCmd: WriteCommand = i === 0 && rolloverPrev
      ? { action: 'rollover', entryKey, ...rolloverPrev }
      : { action: 'acquire', entryKey }
    const {
      lease, pending, hint, folder, directFinish, rollover, writeEpoch, deletionGeneration = 0, keptDeletion,
    } = await request(vault, acquireCmd, signal)
    if (!lease) throw new DriveHttpError(503, 'No write lease')
    if (pending) hadPending = true
    const prevEpoch = typeof writeEpoch === 'number' ? writeEpoch : undefined
    recordDeletionGenerationForKey(entryKey, deletionGeneration)
    const owner = { entryKey, lease }
    let finished = false
    let hasStaged = Boolean(pending)
    const sealFinishPayload = async (record: Pending, result: DriveFileMeta | 'removed' | null) => {
      const event = result === 'removed' ? { type: 'DIARY_REMOVED', date: record.date }
        : result ? { type: 'DIARY_UPDATED', date: record.date, version: result.version } : null
      const payload = event && await vault.seal('event', event)
      const next = result === 'removed' ? null : await vault.seal('hint:' + entryKey, record.fileId)
      return { payload, next }
    }
    const lock = {
      check,
      acquiredAt,
      directFinish: directFinish === true,
      rollover: rollover === true,
      prevEpoch,
      hadPending,
      isStaged: () => hasStaged,
      async stage(record: Pending, keepalive = false, existingEnvelope?: string) {
        const sealed = existingEnvelope ?? await vault.seal('pending:' + entryKey, record)
        check()
        hasStaged = true
        await request(vault, { ...owner, action: 'stage', pending: sealed }, signal, keepalive)
        check()
      },
      async finish(record: Pending, result: DriveFileMeta | 'removed' | null, kept = false) {
        const { payload, next } = await sealFinishPayload(record, result)
        check()
        const reply = await request(vault, {
          ...owner, action: 'finish', hint: next, event: payload, ...(kept ? { keep: true } : {}),
        }, signal, true)
        if (kept) {
          recordDeletionGenerationForKey(
            entryKey,
            reply.status === 'ok' && typeof reply.deletionGeneration === 'number'
              ? reply.deletionGeneration
              : deletionGeneration + 1,
          )
        }
        finished = true
      },
      async finishAsync(record: Pending, result: DriveFileMeta | 'removed' | null) {
        const { payload, next } = await sealFinishPayload(record, result)
        check()
        finished = true
        const memKey = generationMemoryKey(entryKey)
        const pendingEntry: PendingFinishEntry = {
          promise: Promise.resolve(),
          lease,
          hint: next,
          event: payload,
          rollover: rollover === true,
        }
        pendingEntry.promise = request(vault, {
          ...owner, action: 'finish', hint: next, event: payload,
        }, undefined, true).then(
          () => {},
          () => command({ action: 'release', ...owner }, undefined, true).then(() => {}, () => {}),
        ).finally(() => {
          if (sameTabPendingFinishes.get(memKey) === pendingEntry) sameTabPendingFinishes.delete(memKey)
        })
        sameTabPendingFinishes.set(memKey, pendingEntry)
      },
      async release() {
        if (finished) return
        // A lost response may have followed a successful stage. Release
        // relinquishes ownership only and can never erase pending state.
        try {
          vault.assertCurrent()
          await command({ action: 'release', ...owner }, undefined, true)
        } catch { /* a disconnected lease expires */ }
      },
    }
    try {
      check()
      if (deletionAttempt) {
        if ('generation' in deletionAttempt) {
          if (deletionAttempt.generation !== deletionGeneration) throw new DriveHttpError(409, 'Queued deletion was cancelled')
        } else {
          deletionAttempt.onGeneration(deletionGeneration)
        }
      }
      if (keep && pending !== keep.pending) {
        // An earlier Keep can have committed even if its response was lost.
        if (pending || !keptDeletion || keptDeletion !== await deletionReceipt(keep.pending)) {
          throw new DriveHttpError(409, 'Deletion record changed')
        }
        if (!await existing(keep.fileId, keep.date, signal)) throw new DriveHttpError(404, 'Entry no longer available')
      }
      let acquiredFolder: string | null | undefined
      if (typeof folder === 'string') {
        const opened = await vault.openServerRecord<string>('diary-writer:folder', folder)
        acquiredFolder = typeof opened === 'string' && FOLDER_ID_RE.test(opened) ? opened : null
      } else if (folder === null) {
        acquiredFolder = null
      }
      if (!pending) {
        const fileId = hint && await vault.open<string>('hint:' + entryKey, hint)
        if (drain) await lock.release()
        return { ...lock, fileId, folder: acquiredFolder, staged: undefined }
      }
      const record = await vault.open<Pending>('pending:' + entryKey, pending)
      if (await vault.entryKey(record.date) !== entryKey) throw new Error('Invalid recovery key')
      check()
      if (keep && ('url' in record || keep.date !== record.date || keep.fileId !== record.fileId)) {
        throw new DriveHttpError(409, 'Unexpected deletion record')
      }
      if ('url' in record) {
        await lock.finish(record, await settle(record, signal))
      } else {
        const target = await existing(record.fileId, record.date, signal)
        if (!target) {
          await lock.finish(record, 'removed')
          if (keep) throw new DriveHttpError(404, 'Entry no longer available')
        } else if (retryTrash?.fileId === record.fileId && retryTrash.baseVersion === record.baseVersion && target.version === record.baseVersion) {
          return { ...lock, fileId: record.fileId, folder: acquiredFolder, staged: pending }
        } else if (target.version && ((/^\d+$/.test(target.version) && /^\d+$/.test(record.baseVersion)
          && BigInt(target.version) >= BigInt(record.baseVersion)) || target.version === record.baseVersion)) {
          // Never replay the old trash request or silently discard it. Only
          // acknowledge the exact intact or newer version the user elected to keep.
          if (keep?.version !== target.version) {
            throw new DeletionReviewRequired({ date: record.date, fileId: target.id, version: target.version, pending })
          }
          await lock.finish(record, target, true)
        } else {
          throw new DriveHttpError(409, 'Previous trash request is unresolved. Check Drive before retrying deletion.')
        }
      }
      if (drain) return { ...lock, fileId: undefined, folder: acquiredFolder, staged: undefined }
    } catch (error) {
      await lock.release()
      throw error
    }
  }
  throw new DriveHttpError(429, 'Diary writer busy')
}

export async function recoverDiaryWrites(signal?: AbortSignal) {
  const vault = diaryCrypto()
  const { entries = [], active, generations } = await request(vault, { action: 'inspect' }, signal)
  if (generations) {
    for (const [entryKey, gen] of Object.entries(generations)) {
      recordDeletionGenerationForKey(entryKey, gen)
    }
  }
  let recovered = false
  const reviews: DeletionReview[] = []
  for (const entryKey of entries) {
    vault.assertCurrent()
    try {
      await acquire(vault, entryKey, signal, { drain: true })
      recovered = true
    } catch (error) {
      if (signal?.aborted || error instanceof TokenExpiredError) throw error
      if (error instanceof DeletionReviewRequired) reviews.push(error.review)
      // An unresolved operation must not strand unrelated dates. The
      // coordinator will still refuse a folder switch while it is pending.
    }
  }
  return { recovered, active, reviews }
}

export async function keepUpdatedEntry(review: DeletionReview, signal?: AbortSignal) {
  const vault = diaryCrypto()
  const key = await vault.entryKey(review.date)
  await acquire(vault, key, signal, { drain: true, keep: review })
}

interface PendingPoolFetch {
  promise: Promise<void>
  controller: AbortController
  waiters: number
}

const FILE_ID_POOL_SIZE = 5
const FILE_ID_POOL_REFILL_THRESHOLD = 1
let pooledFileIds: { key: string; ids: string[] } | null = null
let pendingPoolFetch: { key: string; fetch: PendingPoolFetch } | null = null
let poolGeneration = 0

function fileIdPoolKey(): string {
  const account = getAccountSnapshot()
  return `${account.account ?? ''}:${getVaultUserId() ?? ''}:${getVaultRevision()}`
}

/** Clears the in-memory pre-generated Drive file ID pool (primarily for tests). */
export function clearFileIdPool(): void {
  poolGeneration++
  pooledFileIds = null
  pendingPoolFetch?.fetch.controller.abort()
  pendingPoolFetch = null
  knownEpochs.clear()
  pendingCreateIds.clear()
}

function getSessionPool(key: string): string[] | null {
  return pooledFileIds && pooledFileIds.key === key && pooledFileIds.ids.length > 0
    ? pooledFileIds.ids
    : null
}

async function requestGeneratedIds(signal?: AbortSignal): Promise<string[]> {
  const res = await driveFetch(
    `${FILES}/generateIds?count=${FILE_ID_POOL_SIZE}&space=drive&type=files`,
    {},
    { signal },
  )
  const data = await res.json() as { ids?: unknown }
  return Array.isArray(data?.ids)
    ? data.ids.filter((id): id is string => typeof id === 'string' && ID.test(id))
    : []
}

function storePooledIds(key: string, generation: number, ids: string[]): void {
  if (ids.length === 0 || poolGeneration !== generation || fileIdPoolKey() !== key) return
  const current = pooledFileIds && pooledFileIds.key === key ? pooledFileIds.ids : []
  pooledFileIds = { key, ids: [...current, ...ids] }
}

async function fetchPoolForKey(key: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  let pending = pendingPoolFetch && pendingPoolFetch.key === key ? pendingPoolFetch.fetch : null
  if (!pending) {
    const generation = poolGeneration
    const controller = new AbortController()
    const entry: PendingPoolFetch = { promise: Promise.resolve(), controller, waiters: 0 }
    entry.promise = (async () => {
      try {
        const ids = await requestGeneratedIds(controller.signal)
        if (ids.length === 0) throw new DriveHttpError(502, 'Invalid Drive file ID')
        storePooledIds(key, generation, ids)
      } finally {
        if (pendingPoolFetch?.fetch === entry) pendingPoolFetch = null
      }
    })()
    // Prevent unhandled rejections if every caller aborts before the shared fetch settles.
    entry.promise.catch(() => {})
    pending = entry
    pendingPoolFetch = { key, fetch: entry }
  }
  pending.waiters++
  let released = false
  const release = (abortUnderlying: boolean) => {
    if (released) return
    released = true
    pending!.waiters--
    if (abortUnderlying && pending!.waiters <= 0) pending!.controller.abort()
  }
  try {
    await rejectOnCallerAbort(pending.promise, signal)
    release(false)
  } catch (error) {
    release(signal?.aborted === true)
    throw error
  }
}

async function takePooledFileId(signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const key = fileIdPoolKey()
  const existingPool = getSessionPool(key)
  if (existingPool) {
    const next = existingPool.shift()!
    if (existingPool.length === 0) pooledFileIds = null
    if (existingPool.length <= FILE_ID_POOL_REFILL_THRESHOLD) {
      void fetchPoolForKey(key).catch(() => {})
    }
    return next
  }
  await fetchPoolForKey(key, signal)
  signal?.throwIfAborted()
  if (fileIdPoolKey() !== key) throw new DOMException('Session changed', 'AbortError')
  const refilled = getSessionPool(key)
  if (refilled) {
    const next = refilled.shift()!
    if (refilled.length === 0) pooledFileIds = null
    return next
  }
  const generation = poolGeneration
  const ids = await requestGeneratedIds(signal)
  signal?.throwIfAborted()
  if (fileIdPoolKey() !== key) throw new DOMException('Session changed', 'AbortError')
  if (ids.length === 0) throw new DriveHttpError(502, 'Invalid Drive file ID')
  storePooledIds(key, generation, ids.slice(1))
  return ids[0]
}

/** Pre-fetches a small batch of Drive file IDs into the session-scoped pool. */
export async function prefetchFileIds(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const key = fileIdPoolKey()
  const existingPool = getSessionPool(key)
  if (existingPool && existingPool.length > FILE_ID_POOL_REFILL_THRESHOLD) return
  try {
    await fetchPoolForKey(key, signal)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
  }
}

/**
 * Write-ahead warm-up: ensures the diary folder ID is cached and, for new
 * entries, pre-populates the Drive file ID pool before saveEntry runs.
 */
export async function prepareEntryWrite(fileId?: string, signal?: AbortSignal, date?: string): Promise<void> {
  try {
    const tasks: Promise<unknown>[] = [resolveCurrentFolderId(signal, false, false)]
    if (!fileId) tasks.push(prefetchFileIds(signal))
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      tasks.push((async () => {
        try {
          const vault = diaryCrypto()
          const entryKey = await vault.entryKey(date)
          vault.assertCurrent()
          if (!knownEpochs.has(generationMemoryKey(entryKey))) {
            await getEntryFileIdHint(date, signal)
          }
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') throw error
        }
      })())
    }
    await Promise.all(tasks)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
  }
}

async function startWrite(
  vault: Vault, date: string, signal: AbortSignal | undefined,
  options: { trash?: Trash; deletionAttempt?: DeletionAttempt; saveFileId?: string; verifyFolder?: boolean; warmIds?: boolean; beforeAcquire?: () => Promise<void> },
) {
  const { trash, deletionAttempt, saveFileId, verifyFolder: forceVerify = Boolean(trash) } = options
  const key = await vault.entryKey(date)
  const memKey = generationMemoryKey(key)
  // Drive may have taken its snapshot before a delayed response.
  // Complete the draft before issuing any Drive request (warmIds or speculative GET).
  // When a WebSocket is open, DO acquire touches no Drive state and can overlap safely.
  let overlappedLock: Awaited<ReturnType<typeof acquire>> | undefined
  if (options.beforeAcquire) {
    const canOverlapWsAcquire = !trash && !deletionAttempt && !sameTabPendingFinishes.has(memKey) && isDiaryWriteSocketOpen()
    const pendingAcquire = canOverlapWsAcquire
      ? acquire(vault, key, signal, { retryTrash: trash, deletionAttempt })
      : undefined
    pendingAcquire?.catch(() => {})
    try {
      await options.beforeAcquire()
      signal?.throwIfAborted()
      vault.assertCurrent()
    } catch (error) {
      if (pendingAcquire) void pendingAcquire.then(lock => lock.release(), () => {})
      throw error
    }
    if (pendingAcquire) {
      overlappedLock = await pendingAcquire
      try {
        overlappedLock.check()
      } catch (error) {
        await overlappedLock.release()
        throw error
      }
    }
  }
  // Share the in-flight fetch with takePooledFileId. Never consume a retry ID here.
  if (options.warmIds && !pendingCreateIds.has(memKey) && !getSessionPool(fileIdPoolKey())) {
    void prefetchFileIds(signal).catch(() => {})
  }
  for (let attempt = 0; ; attempt++) {
    const pendingFinish = sameTabPendingFinishes.get(memKey)
    let rolloverPrev: { lease: string; hint: string | null; event: string | null } | undefined
    if (attempt === 0 && overlappedLock) {
      // Lock was already acquired over WS while beforeAcquire finished; no speculative Drive GET ran yet.
    } else if (pendingFinish) {
      if (attempt === 0 && pendingFinish.rollover && !trash && !deletionAttempt) {
        sameTabPendingFinishes.delete(memKey)
        rolloverPrev = { lease: pendingFinish.lease, hint: pendingFinish.hint, event: pendingFinish.event }
      } else {
        await rejectOnCallerAbort(pendingFinish.promise, signal)
        vault.assertCurrent()
      }
    }
    const shouldVerify = forceVerify || attempt > 0
    const cachedFolder = getCachedFolderId()
    const frozenKnownEpoch = knownEpochs.get(memKey)
    const preAcquired = attempt === 0 ? overlappedLock : undefined
    overlappedLock = undefined
    const canSpeculate = !preAcquired && !trash && !shouldVerify && Boolean(saveFileId) && cachedFolder !== null && frozenKnownEpoch !== undefined
    const speculative = canSpeculate
      ? Promise.allSettled([existing(saveFileId!, date, signal, Promise.resolve(cachedFolder))])
      : undefined
    const canSpeculateCreate = !preAcquired && !trash && !shouldVerify && !saveFileId && cachedFolder !== null && frozenKnownEpoch !== undefined
    const pendingCreateForSpec = canSpeculateCreate ? pendingCreateIds.get(memKey) : undefined
    const specPendingCreateId = pendingCreateForSpec?.folderId === cachedFolder ? pendingCreateForSpec.fileId : undefined
    const speculativeCreate = canSpeculateCreate
      ? Promise.allSettled([
          currentFile(date, undefined, specPendingCreateId, signal, cachedFolder!),
          verifyFolder(cachedFolder!, signal),
        ])
      : undefined
    // Acquire the DO lease first so folder pointer reads are strictly serialized
    // with swapPointer (which refuses folder switches while any lease is active).
    const lock = preAcquired ?? await acquire(vault, key, signal, { retryTrash: trash, deletionAttempt, rolloverPrev })
    try {
      const id = lock.fileId || saveFileId
      if (typeof lock.folder === 'string') {
        const folderId = lock.folder
        syncCachedFolderId(folderId)
        const acceptSpeculative = Boolean(speculative) && !shouldVerify && !lock.hadPending &&
          typeof lock.prevEpoch === 'number' && lock.prevEpoch === frozenKnownEpoch &&
          folderId === cachedFolder && (!lock.fileId || lock.fileId === saveFileId)
        const acceptSpeculativeCreate = Boolean(speculativeCreate) && !shouldVerify && !lock.hadPending &&
          typeof lock.prevEpoch === 'number' && lock.prevEpoch === frozenKnownEpoch &&
          folderId === cachedFolder && !lock.fileId
        const lookup = acceptSpeculative
          ? speculative
          : !trash && id
            ? Promise.allSettled([existing(id, date, signal, Promise.resolve(folderId))])
            : undefined
        const createLookup = acceptSpeculativeCreate ? speculativeCreate : undefined
        if (shouldVerify) {
          const valid = await verifyFolder(folderId, signal)
          if (!valid) throw new DriveHttpError(409, 'Diary folder is no longer available')
        }
        lock.check()
        return { lock, folderId, lookup, createLookup, verifiedFolder: shouldVerify, entryKey: key }
      }
      // Folder not yet claimed on DO, or talking to an older DO without folder in acquire.
      const folder = resolveCurrentFolderId(signal, true, true)
      const lookup = !trash && id
        ? Promise.allSettled([existing(id, date, signal, folder)])
        : undefined
      const folderId = await folder
      lock.check()
      return { lock, folderId, lookup, createLookup: undefined, verifiedFolder: true, entryKey: key }
    } catch (error) {
      await lock.release()
      // Invalidating a trashed folder requires an empty writer queue.
      // Release our unstaged lease before trying folder recovery, then
      // verify the selected folder again under a fresh lease.
      if (attempt || lock.isStaged() || !(error instanceof DriveHttpError && error.status === 409)) throw error
      lock.check()
      clearCachedFolderId()
      await resolveCurrentFolderId(signal, true, true)
    }
  }
}

async function currentFile(date: string, hint?: string, fileId?: string, signal?: AbortSignal, folderId?: string) {
  const verifiedFolder = folderId ? Promise.resolve(folderId) : undefined
  for (const id of new Set([hint, fileId])) {
    if (!id) continue
    const meta = await existing(id, date, signal, verifiedFolder)
    if (meta) return meta
  }
  return findEntryMetaDirect(date, signal, undefined, folderId)
}

function buildMultipart(
  meta: object,
  body: string,
  bodyBytes: number,
  encoder: TextEncoder,
  bodyMimeType = 'text/plain; charset=UTF-8',
): { contentType: string; data: string; byteLength: number } {
  const metaJson = JSON.stringify(meta)
  let boundary: string
  do {
    boundary = `linger_boundary_${crypto.randomUUID().replace(/-/g, '')}`
  } while (metaJson.includes(boundary) || body.includes(boundary))
  const prefix = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    metaJson,
    `--${boundary}`,
    `Content-Type: ${bodyMimeType}`,
    '',
    '',
  ].join('\r\n')
  const suffix = `\r\n--${boundary}--`
  const data = `${prefix}${body}${suffix}`
  const byteLength = encoder.encode(prefix).byteLength + bodyBytes + suffix.length
  return { contentType: `multipart/related; boundary=${boundary}`, data, byteLength }
}

async function begin(
  date: string, folderId: string, meta: DriveFileMeta | null, bytes: number, signal?: AbortSignal, existingFileId?: string, appProperties?: Record<string, string>,
): Promise<Upload> {
  const fileId = meta?.id ?? existingFileId ?? await takePooledFileId(signal)
  if (!fileId || !ID.test(fileId)) throw new DriveHttpError(502, 'Invalid Drive file ID')
  const response = await driveFetch(UPLOAD + (meta ? '/' + fileId : '') + '?uploadType=resumable&fields=' + FIELDS, {
    method: meta ? 'PATCH' : 'POST',
    headers: { ...JSON_HEADERS, 'X-Upload-Content-Type': 'text/plain; charset=UTF-8', 'X-Upload-Content-Length': String(bytes) },
    body: JSON.stringify(meta ? { appProperties } : { appProperties, id: fileId, name: `diary-${date}.txt`, mimeType: 'text/plain', parents: [folderId] }),
  }, { signal })
  const url = response.headers.get('Location')
  if (!url) throw new DriveHttpError(502, 'Missing upload session')
  return { date, fileId, bytes, url: checkedUploadUrl(url) }
}

export async function saveEntry(date: string, entry: DiaryEntry, optionsOrFileId: SaveEntryOptions | string = {}): Promise<DriveFileMeta> {
  const options = typeof optionsOrFileId === 'string' ? { fileId: optionsOrFileId } : optionsOrFileId
  const { signal, keepalive, controlKeepalive = keepalive } = options
  const encoder = new TextEncoder()
  const bytes = encoder.encode(entry.content).byteLength
  if (entry.content.length > 500_000 || bytes > ENTRY_BYTES) throw new DriveHttpError(413, 'Entry is too large')
  const vault = diaryCrypto()
  for (let folderAttempt = 0; ; folderAttempt++) {
    const { lock, folderId, lookup, createLookup, verifiedFolder, entryKey } = await startWrite(vault, date, signal, {
      saveFileId: options.fileId,
      warmIds: folderAttempt === 0 && !options.fileId && options.baseVersion == null && !controlKeepalive,
      beforeAcquire: folderAttempt === 0 ? options.beforeAcquire : undefined,
      verifyFolder: folderAttempt > 0,
    })
    const memKey = generationMemoryKey(entryKey)
    const updateKnownEpoch = () => {
      if (typeof lock.prevEpoch === 'number') knownEpochs.set(memKey, lock.prevEpoch + 1)
    }
    try {
      const first = lookup && (await lookup)[0]
      if (first?.status === 'rejected') throw first.reason
      const alternate = lock.fileId && lock.fileId !== options.fileId ? options.fileId : undefined
      const pendingCreate = pendingCreateIds.get(memKey)
      const pendingCreateFileId = pendingCreate?.folderId === folderId ? pendingCreate.fileId : undefined
      let meta = first?.value ?? null
      if (!meta) {
        if (createLookup) {
          const [foundRes, folderValidRes] = await createLookup
          if (foundRes.status === 'rejected') throw foundRes.reason
          if (folderValidRes.status === 'rejected') throw folderValidRes.reason
          if (!folderValidRes.value) throw new DriveHttpError(404, 'Diary folder is no longer available')
          meta = foundRes.value
        } else {
          // On creates or missing entries, verify the folder is not trashed in Drive
          // in parallel with finding the entry so we never create a file in a trashed folder.
          const [found, folderValid] = await Promise.all([
            currentFile(date, alternate, pendingCreateFileId, signal, folderId),
            verifiedFolder ? Promise.resolve(true) : verifyFolder(folderId, signal),
          ])
          if (!folderValid) throw new DriveHttpError(404, 'Diary folder is no longer available')
          meta = found
        }
      }
      if (meta && pendingCreateFileId) pendingCreateIds.delete(memKey)
      const mismatch = !!options.fileId && options.fileId !== meta?.id
      const operation = options.operationId ? saveOperation(meta?.appProperties, options.operationId) : null
      const appProperties = operation?.appProperties
      const uncertain = operation?.full && !options.force && outsideHistory(options.baseVersion, meta?.version)
      if (meta && (operation?.replay || uncertain)) {
        const remote = await readVerifiedEntry(meta, date, signal)
        lock.check()
        if (!mismatch && remote?.meta.version && remote.entry.content === entry.content) return remote.meta
        // Never re-merge an acknowledged edit over a subsequent revision.
        throw new SaveConflictError(remote, true)
      }
      const check = mismatch || needsVersionCheck(meta, options.baseVersion, options.force)
      if (!meta && check) throw new SaveConflictError(null)
      if (meta && check) {
        let matchedLocalChecksum = false
        const remote = await readVerifiedEntry(meta, date, signal, undefined, {
          baseContent: mismatch ? undefined : options.baseContent,
          onLocalChecksumMatch: () => { matchedLocalChecksum = true },
        })
        lock.check()
        if (mismatch || !remote?.meta.version) throw new SaveConflictError(remote)
        if (remote.entry.content === entry.content) return remote.meta
        if (remote.meta.version !== meta.version || remote.entry.content !== options.baseContent) throw new SaveConflictError(remote)
        if (!matchedLocalChecksum) {
          const latest = await existing(meta.id, date, signal, Promise.resolve(folderId))
          if (latest?.version !== meta.version) {
            throw new SaveConflictError(latest && await readVerifiedEntry(latest, date, signal))
          }
        }
      }
      lock.check()
      const elapsedMs = Math.max(0, Date.now() - lock.acquiredAt)
      const remainingDirectBudget = WRITE_LEASE_MS - DIRECT_PATCH_SAFETY_MARGIN_MS - elapsedMs
      const useDirectWrite = lock.directFinish && remainingDirectBudget >= DIRECT_PATCH_MIN_TIMEOUT_MS
      if (meta && useDirectWrite) {
        // Existing entry with sufficient lease budget on a directFinish-capable DO:
        // direct 1-RTT PATCH bounded strictly within the active lease window.
        const patchTimeoutMs = Math.min(DIRECT_PATCH_MAX_TIMEOUT_MS, remainingDirectBudget)
        const patch = appProperties ? buildMultipart({ appProperties }, entry.content, bytes, encoder)
          : { data: entry.content, contentType: 'text/plain; charset=UTF-8', byteLength: bytes }
        const url = `${UPLOAD}/${encodeURIComponent(meta.id)}?uploadType=${appProperties ? 'multipart' : 'media'}&fields=${FIELDS}`
        const response = await driveFetch(url, {
          method: 'PATCH',
          body: patch.data,
          headers: { 'Content-Type': patch.contentType },
          keepalive: shouldUseKeepaliveForSave(patch.byteLength, keepalive),
        }, { signal, retry: false, timeoutMs: patchTimeoutMs, acceptStatuses: [404], errorMessage: 'Drive upload failed' })
        if (response.status === 404) {
          await response.body?.cancel()
          throw new DriveHttpError(404, 'Drive file or folder not found')
        }
        const result = receipt({ date, fileId: meta.id, url, bytes }, await response.json())
        updateKnownEpoch()
        if (options.asyncFinish) await lock.finishAsync({ date, fileId: meta.id, url, bytes }, result)
        else await lock.finish({ date, fileId: meta.id, url, bytes }, result)
        return result
      }
      let reservedFileId: string | undefined = !meta ? pendingCreateFileId : undefined
      if (!meta && useDirectWrite) {
        reservedFileId = reservedFileId ?? await takePooledFileId(signal)
        if (!reservedFileId || !ID.test(reservedFileId)) throw new DriveHttpError(502, 'Invalid Drive file ID')
        lock.check()
        const remainingAfterId = WRITE_LEASE_MS - DIRECT_PATCH_SAFETY_MARGIN_MS - Math.max(0, Date.now() - lock.acquiredAt)
        if (remainingAfterId >= DIRECT_PATCH_MIN_TIMEOUT_MS) {
          const postTimeoutMs = Math.min(DIRECT_PATCH_MAX_TIMEOUT_MS, remainingAfterId)
          const { contentType, data, byteLength: multipartBytes } = buildMultipart(
            { appProperties, id: reservedFileId, name: `diary-${date}.txt`, mimeType: 'text/plain', parents: [folderId] },
            entry.content,
            bytes,
            encoder,
          )
          const url = `${UPLOAD}?uploadType=multipart&fields=${FIELDS}`
          pendingCreateIds.set(memKey, { folderId, fileId: reservedFileId })
          const response = await driveFetch(url, {
            method: 'POST',
            body: data,
            headers: { 'Content-Type': contentType },
            keepalive: shouldUseKeepaliveForSave(multipartBytes, keepalive),
          }, { signal, retry: false, timeoutMs: postTimeoutMs, acceptStatuses: [404], errorMessage: 'Drive upload failed' })
          if (response.status === 404) {
            pendingCreateIds.delete(memKey)
            await response.body?.cancel()
            throw new DriveHttpError(404, 'Drive file or folder not found')
          }
          const result = receipt({ date, fileId: reservedFileId, url, bytes }, await response.json())
          pendingCreateIds.delete(memKey)
          updateKnownEpoch()
          if (options.asyncFinish) await lock.finishAsync({ date, fileId: reservedFileId, url, bytes }, result)
          else await lock.finish({ date, fileId: reservedFileId, url, bytes }, result)
          return result
        }
      }
      // Legacy DOs or leases near/past expiry use resumable + lock.stage()
      // to fence stale leases before sending entry bytes and renew the lease window.
      const upload = await begin(date, folderId, meta, bytes, signal, reservedFileId, appProperties)
      await lock.stage(upload, controlKeepalive)
      let result: DriveFileMeta | null
      try {
        const response = await sessionRequest(upload, {
          method: 'PUT', body: entry.content, headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
          keepalive: shouldUseKeepaliveForSave(bytes, keepalive),
        }, signal)
        if (!response.ok) throw new DriveHttpError(response.status, 'Drive upload failed')
        result = receipt(upload, await response.json())
      } catch {
        lock.check()
        result = await settle(upload, signal)
      }
      await lock.finish(upload, result)
      if (!result) throw new DriveHttpError(503, 'Upload expired without confirmation')
      pendingCreateIds.delete(memKey)
      updateKnownEpoch()
      return result
    } catch (error) {
      if (!(!verifiedFolder && folderAttempt === 0 && !lock.isStaged() && error instanceof DriveHttpError && error.status === 404)) {
        throw error
      }
    } finally {
      await lock.release()
    }
    clearCachedFolderId()
    await resolveCurrentFolderId(signal, true, true)
  }
}

export async function deleteEntry(
  date: string, signal?: AbortSignal, target?: { fileId: string; baseVersion: string }, attempt?: DeletionAttempt,
): Promise<void> {
  if (!target?.fileId || !target.baseVersion || !ID.test(target.fileId)) throw new DriveHttpError(428, 'Reload the entry before deleting it')
  const vault = diaryCrypto()
  const record = { date, fileId: target.fileId, baseVersion: target.baseVersion }
  const { lock, folderId, entryKey } = await startWrite(vault, date, signal, { trash: record, deletionAttempt: attempt })
  // Any earlier unconfirmed multipart create for this date is now settled or
  // superseded; never reuse that file ID for a future create after deletion.
  pendingCreateIds.delete(generationMemoryKey(entryKey))
  try {
    const meta = await currentFile(date, lock.fileId, target.fileId, signal, folderId)
    if (!meta) {
      if (lock.staged) await lock.finish(record, 'removed')
      return
    }
    if (!matchesDeleteTarget(meta, target.fileId, target.baseVersion)) {
      throw new SaveConflictError(await readVerifiedEntry(meta, date, signal))
    }
    // Refresh the lease immediately before dispatch, including a retry of an existing record.
    const stageStartedAt = Date.now()
    await lock.stage(record, false, lock.staged)
    lock.check()
    if (Date.now() - stageStartedAt >= WRITE_LEASE_MS) {
      throw new DriveHttpError(503, 'Deletion lease may have expired')
    }
    const response = await driveFetch(FILES + '/' + meta.id + '?fields=id,trashed', {
      method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ trashed: true }),
    }, { signal, acceptStatuses: [400, 401, 403, 404, 412], retry: false })
    if (!response.ok && response.status !== 404) {
      // A definitive rejection cannot commit later. An interrupted response
      // remains staged until another device confirms the trash operation.
      if (!lock.staged || response.status !== 401) await lock.finish(record, null)
      if (response.status === 401) throw new TokenExpiredError()
      throw new DriveHttpError(response.status, 'Drive refused deletion')
    }
    if (response.ok) {
      const result = await response.json() as DriveFileMeta
      if (result.id !== meta.id || result.trashed !== true) throw new DriveHttpError(502, 'Unconfirmed deletion')
    }
    await lock.finish(record, 'removed')
  } finally { await lock.release() }
}
