import { ENTRY_BYTES } from './limitedResponse'
import { getAccountSnapshot } from '../lib/accountSession'
import { diaryCrypto } from '../lib/diaryCrypto'
import { deletionReceipt, WRITE_LEASE_MS, type WriteCommand, type WriteReply } from '../lib/diaryProtocol'
import { getVaultRevision, getVaultUserId } from '../lib/passkeyVault'
import { SecureLocalData } from '../lib/secureLocalData'
import type { DiaryEntry, DriveFileMeta } from '../types'
import {
  apiFetch, checkedUploadUrl, DIARY_SUMMARY_FIELDS, DRIVE_FILES_URL as FILES, DriveHttpError, driveFetch,
  SaveConflictError, TokenExpiredError, type SaveEntryOptions,
} from './driveClient'
import { clearCachedFolderId, findEntryMetaDirect, getDiaryFileMetaDirect, readVerifiedEntry, resolveCurrentFolderId } from './driveFiles'

const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files'
const FIELDS = DIARY_SUMMARY_FIELDS + ',sha256Checksum'
const ID = /^[\w-]{10,200}$/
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

const DELETION_GENERATION_STORE = 'deletion-generation'
const knownGenerations = new Map<string, number>()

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
    if (result.status === 'ok') recordDeletionGenerationForKey(entryKey, result.deletionGeneration)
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
  | { drain?: false; retryTrash?: Trash; deletionAttempt?: DeletionAttempt }

async function acquire(vault: Vault, entryKey: string, signal?: AbortSignal, recovery: Recovery = {}) {
  const { drain } = recovery
  const keep = drain ? recovery.keep : undefined
  const retryTrash = !drain ? recovery.retryTrash : undefined
  const deletionAttempt = !drain ? recovery.deletionAttempt : undefined
  const check = () => {
    vault.assertCurrent()
    signal?.throwIfAborted()
  }
  for (let i = 0; i < 3; i++) {
    check()
    const { lease, pending, hint, deletionGeneration = 0, keptDeletion } = await request(vault, { action: 'acquire', entryKey }, signal)
    if (!lease) throw new DriveHttpError(503, 'No write lease')
    recordDeletionGenerationForKey(entryKey, deletionGeneration)
    const owner = { entryKey, lease }
    let finished = false
    const lock = {
      check,
      async stage(record: Pending, keepalive = false, existingEnvelope?: string) {
        const sealed = existingEnvelope ?? await vault.seal('pending:' + entryKey, record)
        check()
        await request(vault, { ...owner, action: 'stage', pending: sealed }, signal, keepalive)
        check()
      },
      async finish(record: Pending, result: DriveFileMeta | 'removed' | null, kept = false) {
        const event = result === 'removed' ? { type: 'DIARY_REMOVED', date: record.date }
          : result ? { type: 'DIARY_UPDATED', date: record.date, version: result.version } : null
        const payload = event && await vault.seal('event', event)
        const next = result === 'removed' ? null : await vault.seal('hint:' + entryKey, record.fileId)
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
      if (!pending) {
        const fileId = hint && await vault.open<string>('hint:' + entryKey, hint)
        if (drain) await lock.release()
        return { ...lock, fileId, staged: undefined, settled: i > 0 }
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
          return { ...lock, fileId: record.fileId, staged: pending, settled: false }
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
      if (drain) return { ...lock, fileId: undefined, staged: undefined, settled: true }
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

const FILE_ID_POOL_SIZE = 5
const fileIdPools = new Map<string, string[]>()
const pendingPoolFetches = new Map<string, Promise<void>>()
let poolGeneration = 0

function fileIdPoolKey(): string {
  const account = getAccountSnapshot()
  return `${account.account ?? ''}:${getVaultUserId() ?? ''}:${getVaultRevision()}`
}

/** Clears the in-memory pre-generated Drive file ID pool (primarily for tests). */
export function clearFileIdPool(): void {
  poolGeneration++
  fileIdPools.clear()
  pendingPoolFetches.clear()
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
  const current = fileIdPools.get(key) ?? []
  fileIdPools.set(key, [...current, ...ids])
}

async function takePooledFileId(signal?: AbortSignal): Promise<string> {
  const key = fileIdPoolKey()
  const inFlight = pendingPoolFetches.get(key)
  if (inFlight) await inFlight.catch(() => {})
  const pool = fileIdPools.get(key)
  if (pool && pool.length > 0) {
    const next = pool.shift()!
    if (pool.length === 0) fileIdPools.delete(key)
    return next
  }
  const generation = poolGeneration
  const ids = await requestGeneratedIds(signal)
  if (ids.length === 0) throw new DriveHttpError(502, 'Invalid Drive file ID')
  storePooledIds(key, generation, ids.slice(1))
  return ids[0]
}

/** Pre-fetches a small batch of Drive file IDs into the session-scoped pool. */
export async function prefetchFileIds(signal?: AbortSignal): Promise<void> {
  const key = fileIdPoolKey()
  const pool = fileIdPools.get(key)
  if (pool && pool.length > 0) return
  const inFlight = pendingPoolFetches.get(key)
  if (inFlight) return inFlight
  const generation = poolGeneration
  const task = (async () => {
    try {
      const ids = await requestGeneratedIds(signal)
      storePooledIds(key, generation, ids)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
    } finally {
      if (pendingPoolFetches.get(key) === task) pendingPoolFetches.delete(key)
    }
  })()
  pendingPoolFetches.set(key, task)
  return task
}

/**
 * Write-ahead warm-up: ensures the diary folder ID is cached and, for new
 * entries, pre-populates the Drive file ID pool before saveEntry runs.
 */
export async function prepareEntryWrite(_date: string, fileId?: string, signal?: AbortSignal): Promise<void> {
  try {
    const tasks: Promise<unknown>[] = [resolveCurrentFolderId(signal, false, false)]
    if (!fileId) tasks.push(prefetchFileIds(signal))
    await Promise.all(tasks)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
  }
}

async function startWrite(
  vault: Vault, date: string, signal: AbortSignal | undefined,
  options: { trash?: Trash; deletionAttempt?: DeletionAttempt; saveFileId?: string; verifyFolder?: boolean },
) {
  const { trash, deletionAttempt, saveFileId, verifyFolder = Boolean(trash) } = options
  const key = await vault.entryKey(date)
  for (let attempt = 0; ; attempt++) {
    const shouldVerify = verifyFolder || attempt > 0
    // Start folder resolution in parallel with acquiring the DO write lease;
    // attach a no-op catch so an acquire failure never leaks an unhandled rejection.
    const folder = !trash ? resolveCurrentFolderId(signal, shouldVerify, shouldVerify) : undefined
    folder?.catch(() => {})
    const lock = await acquire(vault, key, signal, { retryTrash: trash, deletionAttempt })
    try {
      // Read the known file only after holding the lease to preserve linearizability
      // with concurrent writers, and only pass verifiedFolder when shouldVerify is true
      // so stale-cache fallback remains active on unverified lookups.
      const resolvedFolder = folder ?? resolveCurrentFolderId(signal, true, true)
      const id = lock.fileId || saveFileId
      const lookup = !trash && id
        ? Promise.allSettled([existing(id, date, signal, shouldVerify ? resolvedFolder : undefined)])
        : undefined
      const folderId = await resolvedFolder
      lock.check()
      return { lock, folderId, lookup, verifiedFolder: shouldVerify }
    } catch (error) {
      await lock.release()
      // Invalidating a trashed folder requires an empty writer queue.
      // Release our unstaged lease before trying folder recovery, then
      // verify the selected folder again under a fresh lease.
      if (attempt || lock.staged || !(error instanceof DriveHttpError && error.status === 409)) throw error
      lock.check()
      clearCachedFolderId()
      await resolveCurrentFolderId(signal, true, true)
    }
  }
}

async function currentFile(date: string, hint?: string, fileId?: string, signal?: AbortSignal) {
  for (const id of new Set([hint, fileId])) {
    if (!id) continue
    const meta = await existing(id, date, signal)
    if (meta) return meta
  }
  return findEntryMetaDirect(date, signal)
}

async function begin(date: string, folderId: string, meta: DriveFileMeta | null, bytes: number, signal?: AbortSignal): Promise<Upload> {
  const fileId = meta?.id ?? await takePooledFileId(signal)
  if (!fileId || !ID.test(fileId)) throw new DriveHttpError(502, 'Invalid Drive file ID')
  const response = await driveFetch(UPLOAD + (meta ? '/' + fileId : '') + '?uploadType=resumable&fields=' + FIELDS, {
    method: meta ? 'PATCH' : 'POST',
    headers: { ...JSON_HEADERS, 'X-Upload-Content-Type': 'text/plain; charset=UTF-8', 'X-Upload-Content-Length': String(bytes) },
    body: JSON.stringify(meta ? {} : { id: fileId, name: `diary-${date}.txt`, mimeType: 'text/plain', parents: [folderId] }),
  }, { signal })
  const url = response.headers.get('Location')
  if (!url) throw new DriveHttpError(502, 'Missing upload session')
  return { date, fileId, bytes, url: checkedUploadUrl(url) }
}

export async function saveEntry(date: string, entry: DiaryEntry, optionsOrFileId: SaveEntryOptions | string = {}): Promise<DriveFileMeta> {
  const options = typeof optionsOrFileId === 'string' ? { fileId: optionsOrFileId } : optionsOrFileId
  const { signal, keepalive } = options
  const bytes = new TextEncoder().encode(entry.content).byteLength
  if (entry.content.length > 500_000 || bytes > ENTRY_BYTES) throw new DriveHttpError(413, 'Entry is too large')
  const vault = diaryCrypto()
  for (let folderAttempt = 0; ; folderAttempt++) {
    const { lock, folderId, lookup, verifiedFolder } = await startWrite(vault, date, signal, {
      saveFileId: options.fileId,
      verifyFolder: folderAttempt > 0,
    })
    let shouldRetryFolder = false
    try {
      const first = lookup && (await lookup)[0]
      if (first?.status === 'rejected') throw first.reason
      const alternate = lock.fileId && lock.fileId !== options.fileId ? options.fileId : undefined
      const meta = first?.value ?? await currentFile(date, alternate, undefined, signal)
      const mismatch = !!options.fileId && options.fileId !== meta?.id
      if (!meta && (mismatch || (!options.force && options.baseVersion != null))) throw new SaveConflictError(null)
      if (meta && (mismatch || (!options.force && (!meta.version || meta.version !== options.baseVersion)))) {
        const remote = await readVerifiedEntry(meta, date, signal, undefined, {
          baseContent: mismatch ? undefined : options.baseContent,
        })
        lock.check()
        if (mismatch || !remote?.meta.version) throw new SaveConflictError(remote)
        if (remote.entry.content === entry.content) return remote.meta
        if (remote.meta.version !== meta.version || remote.entry.content !== options.baseContent) throw new SaveConflictError(remote)
        const latest = await existing(meta.id, date, signal)
        if (latest?.version !== meta.version) {
          throw new SaveConflictError(latest && await readVerifiedEntry(latest, date, signal))
        }
      }
      lock.check()
      if (meta) {
        // Existing entry: direct 1-RTT media PATCH skips begin (resumable session) + lock.stage.
        const url = `${UPLOAD}/${encodeURIComponent(meta.id)}?uploadType=media&fields=${FIELDS}`
        const response = await driveFetch(url, {
          method: 'PATCH',
          body: entry.content,
          headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
          keepalive: Boolean(keepalive && bytes <= 60_000),
        }, { signal, retry: false, acceptStatuses: [404], errorMessage: 'Drive upload failed' })
        if (response.status === 404) {
          await response.body?.cancel()
          throw new DriveHttpError(404, 'Drive file or folder not found')
        }
        const result = receipt({ date, fileId: meta.id, url, bytes }, await response.json())
        await lock.finish({ date, fileId: meta.id, url, bytes }, result)
        return result
      }
      const upload = await begin(date, folderId, null, bytes, signal)
      await lock.stage(upload, keepalive)
      let result: DriveFileMeta | null
      try {
        const response = await sessionRequest(upload, {
          method: 'PUT', body: entry.content, headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
          keepalive: Boolean(keepalive && bytes <= 60_000),
        }, signal)
        if (!response.ok) throw new DriveHttpError(response.status, 'Drive upload failed')
        result = receipt(upload, await response.json())
      } catch {
        lock.check()
        result = await settle(upload, signal)
      }
      await lock.finish(upload, result)
      if (!result) throw new DriveHttpError(503, 'Upload expired without confirmation')
      return result
    } catch (error) {
      if (!verifiedFolder && folderAttempt === 0 && !lock.staged && error instanceof DriveHttpError && error.status === 404) {
        shouldRetryFolder = true
      } else {
        throw error
      }
    } finally {
      await lock.release()
    }
    if (shouldRetryFolder) {
      clearCachedFolderId()
    }
  }
}

export async function deleteEntry(
  date: string, signal?: AbortSignal, target?: { fileId: string; baseVersion: string }, attempt?: DeletionAttempt,
): Promise<void> {
  if (!target?.fileId || !target.baseVersion || !ID.test(target.fileId)) throw new DriveHttpError(428, 'Reload the entry before deleting it')
  const vault = diaryCrypto()
  const record = { date, fileId: target.fileId, baseVersion: target.baseVersion }
  const { lock } = await startWrite(vault, date, signal, { trash: record, deletionAttempt: attempt })
  try {
    const meta = await currentFile(date, lock.fileId, target.fileId, signal)
    if (!meta) {
      if (lock.staged) await lock.finish(record, 'removed')
      return
    }
    if (meta.id !== target.fileId || meta.version !== target.baseVersion) {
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
