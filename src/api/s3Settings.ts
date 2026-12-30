import { compareNumericVersions, isBackfillRunActive, isSha256Hex, driveDiaryName, S3Error, type S3Failure } from '../../functions/_shared/s3'
import { s3Failure, S3TransferBusyError, S3TransferError } from './s3Errors'
import type { BackfillProgress, S3Settings, S3EntryStatusResult } from '../types'
import { accountRequest, getAccountSnapshot } from '../lib/accountSession'
import { getIdToken } from '../lib/oauthCredentials'
import { apiFetch, checkEntryMetadata, DriveHttpError, getEntryByDate, listEntries, resolveCurrentFolderId, saveEntry, SaveConflictError, TokenExpiredError } from './driveEntries'
import {
  assumeRoleWithWebIdentity, deleteObject, getObjectContent, headObject,
  listObjectKeys, listObjectVersions, type S3Version, putObject, putObjectIfNewer, type AssumedCredentials,
} from './s3Client'

export { TokenExpiredError }
export { S3TransferBusyError }
export interface S3TestResult { ok: boolean; error?: string }
export interface S3PrecheckResult extends S3TestResult { collisions?: string[] }
export type S3RestoreResult = S3TestResult
type Target = Pick<S3Settings, 'roleArn' | 'bucket' | 'region'>
type Transfer = { repairOnly?: boolean; id: string; dates: string[]; config: S3Settings; folderId: string }
const diaryName = /^diary-(\d{4}-\d{2}-\d{2})\.txt$/
const datePattern = /^\d{4}-\d{2}-\d{2}$/
const json = { 'Content-Type': 'application/json' }
const S3_SETTINGS_CACHE_TTL_MS = 60_000
const S3_STATUS_CACHE_TTL_MS = 60_000
const SAVED_CONTENT_CACHE_TTL_MS = 60_000

type AccountSnapshot = ReturnType<typeof getAccountSnapshot>
interface SavedEntrySnapshot { fileId: string; version: string; content: string; expiresAt: number }
const settingsCache = new WeakMap<AccountSnapshot, { data: S3Settings | null; expiresAt: number }>()
const settingsInflight = new WeakMap<AccountSnapshot, Promise<S3Settings | null>>()
const statusCache = new WeakMap<AccountSnapshot, Map<string, number>>()
const savedContentCache = new WeakMap<AccountSnapshot, Map<string, SavedEntrySnapshot>>()

/** Stores recently saved entry text in memory only so immediate S3 backup skips re-downloading it from Drive. */
export function rememberSavedEntryForS3(date: string, fileId: string, version: string, content: string): void {
  if (!datePattern.test(date) || !fileId || !version) return
  const account = getAccountSnapshot()
  let cache = savedContentCache.get(account)
  if (!cache) savedContentCache.set(account, cache = new Map())
  cache.set(date, { fileId, version, content, expiresAt: Date.now() + SAVED_CONTENT_CACHE_TTL_MS })
}

function consumeSavedEntryForS3(account: AccountSnapshot, date: string, fileId: string, version?: string): string | null {
  const cache = savedContentCache.get(account)
  const saved = cache?.get(date)
  if (!saved) return null
  cache!.delete(date)
  if (!version || saved.expiresAt <= Date.now() || saved.fileId !== fileId || saved.version !== version) return null
  return saved.content
}

function statusCacheKey(date: string, fileId: string, version: string) {
  return JSON.stringify([date, fileId, version])
}

function invalidateSettingsCache(account: AccountSnapshot) {
  settingsCache.delete(account)
  settingsInflight.delete(account)
}

const statusCacheEpoch = new WeakMap<AccountSnapshot, { all: number; dates: Map<string, number> }>()

function getStatusEpochState(account: AccountSnapshot) {
  let state = statusCacheEpoch.get(account)
  if (!state) statusCacheEpoch.set(account, state = { all: 0, dates: new Map() })
  return state
}

function captureStatusEpoch(account: AccountSnapshot, date: string) {
  const state = getStatusEpochState(account)
  return { all: state.all, date: state.dates.get(date) ?? 0 }
}

function isStatusEpochCurrent(account: AccountSnapshot, date: string, captured: { all: number; date: number }) {
  const state = statusCacheEpoch.get(account)
  if (!state) return captured.all === 0 && captured.date === 0
  return state.all === captured.all && (state.dates.get(date) ?? 0) === captured.date
}

function invalidateStatusCache(account: AccountSnapshot, date?: string) {
  const state = getStatusEpochState(account)
  if (!date) {
    state.all++
    state.dates.clear()
    statusCache.delete(account)
    return
  }
  state.dates.set(date, (state.dates.get(date) ?? 0) + 1)
  const cache = statusCache.get(account)
  if (!cache) return
  const prefix = JSON.stringify([date]).slice(0, -1) + ','
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key)
  }
}

function entryKey(date: string) {
  if (!datePattern.test(date)) throw new Error('Invalid backup date')
  return `diary-${date}.txt`
}

async function credentials(target: Target, assertCurrent: () => void): Promise<AssumedCredentials> {
  assertCurrent()
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(target.bucket)) throw new Error('Invalid S3 bucket')
  const token = getIdToken()
  if (!token) throw new TokenExpiredError()
  const creds = await assumeRoleWithWebIdentity(token, target.roleArn, target.region)
  assertCurrent()
  return { ...creds, assertCurrent }
}

function failure(error: unknown): S3TestResult {
  if (error instanceof TokenExpiredError || (error instanceof DOMException && error.name === 'AbortError')) throw error
  return { ok: false, error: s3Failure(error) }
}

export async function loadS3Settings(): Promise<S3Settings | null> {
  return (await apiFetch<S3Settings | null>('/api/s3/settings')).data
}

async function loadCachedS3Settings(): Promise<S3Settings | null> {
  const account = getAccountSnapshot()
  const cached = settingsCache.get(account)
  if (cached && cached.expiresAt > Date.now()) return cached.data
  const inflight = settingsInflight.get(account)
  if (inflight) return inflight
  const pending = loadS3Settings().then(data => {
    if (getAccountSnapshot() === account && settingsInflight.get(account) === pending) {
      settingsCache.set(account, { data, expiresAt: Date.now() + S3_SETTINGS_CACHE_TTL_MS })
    }
    return data
  }).finally(() => {
    if (settingsInflight.get(account) === pending) settingsInflight.delete(account)
  })
  settingsInflight.set(account, pending)
  return pending
}

export async function saveS3Settings({ enabled, roleArn, bucket, region }: S3Settings): Promise<void> {
  const account = getAccountSnapshot()
  await apiFetch('/api/s3/settings', {
    method: 'PUT', headers: { ...json, 'X-Request-ID': crypto.randomUUID() },
    body: JSON.stringify({ enabled, roleArn, bucket, region }),
  })
  invalidateSettingsCache(account)
  invalidateStatusCache(account)
}

export async function testS3Settings(target: Target): Promise<S3TestResult> {
  const { bucket, region } = target
  try {
    const creds = await credentials(target, accountRequest().assertCurrent)
    const key = `_linger_connection_test_${crypto.randomUUID()}.txt`
    await putObject(creds, bucket, region, key, 'linger connection test', undefined, '1', { ifNoneMatch: '*', fileId: 'test' })
    try {
      const meta = await headObject(creds, bucket, region, key)
      if (!meta?.etag || meta.fileId !== 'test' || meta.version !== '1') {
        return { ok: false, error: 'Check S3 CORS ExposeHeaders' }
      }
    } finally {
      await deleteObject(creds, bucket, region, key)
    }
    return { ok: true }
  } catch (error) { return failure(error) }
}

async function inventory(target: Target, assertCurrent: () => void) {
  const creds = await credentials(target, assertCurrent)
  const [keys, files] = await Promise.all([
    listObjectKeys(creds, target.bucket, target.region, 'diary-'), listEntries(undefined, false, true),
  ])
  assertCurrent()
  const dates = new Set(files.flatMap(file => driveDiaryName.exec(file.name)?.[1] ?? []))
  return { keys: keys.filter(key => diaryName.test(key)), dates }
}

export async function precheckS3Settings(target: Target): Promise<S3PrecheckResult> {
  try {
    const { keys, dates } = await inventory(target, accountRequest().assertCurrent)
    return { ok: true, collisions: keys.filter(key => dates.has(key.slice(6, 16))).sort() }
  } catch (error) { return failure(error) }
}

export async function retryS3Backfill(): Promise<void> {
  const account = getAccountSnapshot()
  await apiFetch('/api/s3/backfill-retry', { method: 'POST', headers: { 'X-Request-ID': crypto.randomUUID() } })
  invalidateSettingsCache(account)
}

export async function resyncS3Backfill(): Promise<void> {
  const account = getAccountSnapshot()
  await apiFetch('/api/s3/resync', { method: 'POST', headers: { 'X-Request-ID': crypto.randomUUID() } })
  invalidateSettingsCache(account)
}

async function currentEntry(date: string, allowHint = true, signal?: AbortSignal, fileId?: string) {
  const meta = await checkEntryMetadata(date, undefined, fileId, signal, allowHint)
  if (meta === 'not-modified') throw new Error('Missing Drive metadata')
  return meta
}

async function sha256Hex(content: string): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return undefined
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(content))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

export type BackupConflictReason =
  | 'duplicate_drive'
  | 'invalid_drive_meta'
  | 'file_id_mismatch'
  | 'invalid_s3_meta'
  | 's3_newer'
  | 'digest_mismatch'

export type BackupClassification =
  | { state: 'missing' | 'synced' | 'stale' }
  | { state: 'conflict'; reason: BackupConflictReason }

export function classifyBackupDetail(
  file: { id: string; version?: string; sha256Checksum?: string },
  head: Awaited<ReturnType<typeof headObject>>,
): BackupClassification {
  if (!file.id || !file.version || !/^\d+$/.test(file.version)) {
    return { state: 'conflict', reason: 'invalid_drive_meta' }
  }
  if (!head) return { state: 'missing' }
  if (!head.fileId || !head.version) {
    return { state: 'conflict', reason: 'invalid_s3_meta' }
  }
  if (head.fileId !== file.id) {
    return { state: 'conflict', reason: 'file_id_mismatch' }
  }
  const cmp = compareNumericVersions(head.version, file.version)
  if (cmp === null) return { state: 'conflict', reason: 'invalid_s3_meta' }
  if (cmp === 0) {
    if (isSha256Hex(file.sha256Checksum) && isSha256Hex(head.sha256)) {
      if (file.sha256Checksum.toLowerCase() !== head.sha256.toLowerCase()) {
        return { state: 'conflict', reason: 'digest_mismatch' }
      }
    }
    return { state: 'synced' }
  }
  return cmp > 0 ? { state: 'conflict', reason: 's3_newer' } : { state: 'stale' }
}

export function classifyBackup(
  file: { id: string; version?: string; sha256Checksum?: string },
  head: Awaited<ReturnType<typeof headObject>>,
) {
  return classifyBackupDetail(file, head).state
}

export interface BackupConflictSnapshot {
  reason: BackupConflictReason
  driveFileId: string
  driveVersion: string
  s3Etag: string
}

const REPLACEABLE_CONFLICT_REASONS: ReadonlySet<BackupConflictReason> = new Set([
  'file_id_mismatch',
  'invalid_s3_meta',
  's3_newer',
  'digest_mismatch',
])

export function isReplaceableConflictReason(reason: BackupConflictReason | undefined): boolean {
  return reason !== undefined && REPLACEABLE_CONFLICT_REASONS.has(reason)
}

/**
 * Guard for explicit user-confirmed Drive -> S3 overwrite of a conflicted entry.
 * Only permits overwriting when the reason is replaceable and both Drive and S3
 * still match the exact snapshot shown to the user during the integrity check.
 */
export function canReplaceConflict(
  snapshot: BackupConflictSnapshot | undefined,
  currentDrive: { id: string; version?: string } | null,
  currentHead: { etag: string } | null,
): boolean {
  if (!snapshot || !isReplaceableConflictReason(snapshot.reason)) return false
  if (!snapshot.driveFileId || !snapshot.driveVersion || !/^\d+$/.test(snapshot.driveVersion) || !snapshot.s3Etag) {
    return false
  }
  if (!currentDrive || currentDrive.id !== snapshot.driveFileId || currentDrive.version !== snapshot.driveVersion) {
    return false
  }
  if (!currentHead || !currentHead.etag || currentHead.etag !== snapshot.s3Etag) {
    return false
  }
  return true
}

type VerifiedEntry = { date: string; fileId: string; version: string }

// Revalidate the identity after each write. Only a confirmed deletion may
// remove a backup. A missing file during a scan could be the last surviving copy.
async function reconcile(account: AccountSnapshot, creds: AssumedCredentials, { bucket, region }: Target, date: string, remove: boolean, deletedFileId?: string, backfill = false): Promise<VerifiedEntry | null> {
  const key = entryKey(date)
  for (let attempt = 0; attempt < 3; attempt++) {
    creds.assertCurrent?.()
    const [meta, head] = await Promise.all([currentEntry(date, !backfill), headObject(creds, bucket, region, key)])
    creds.assertCurrent?.()
    if (!meta) {
      if (!remove) throw new S3Error(404, 'Missing Drive entry')
      if (!head) return null
      // A delayed retry may now point at a different target or a newer file.
      if (!deletedFileId || head.fileId !== deletedFileId) return null
      if (!head.etag) throw new Error('Missing ETag')
      creds.assertCurrent?.()
      if (await currentEntry(date)) continue
      await deleteObject(creds, bucket, region, key, head.etag)
      creds.assertCurrent?.()
      if (await currentEntry(date)) continue
      return null
    }
    // Only compare versions within a single Drive file. No body is needed
    // for an unchanged entry. Conditional writes still guard both race paths.
    const state = classifyBackup(meta, head)
    if (state === 'conflict') throw new S3Error(409, 'Backup identity changed')
    if (state === 'synced') {
      savedContentCache.get(account)?.delete(date)
      return meta.version ? { date, fileId: meta.id, version: meta.version } : null
    }
    const cachedContent = !backfill && getAccountSnapshot() === account
      ? consumeSavedEntryForS3(account, date, meta.id, meta.version)
      : null
    const loaded = cachedContent !== null && meta.version
      ? { meta, entry: { date, content: cachedContent } }
      : await getEntryByDate(date, undefined, meta.id)
    creds.assertCurrent?.()
    if (!loaded || loaded === 'not-modified' || !loaded.meta.version || loaded.meta.id !== meta.id || loaded.meta.version !== meta.version) continue
    const sha256 = await sha256Hex(loaded.entry.content)
    await putObjectIfNewer(creds, bucket, region, key, loaded.entry.content, loaded.meta.version, undefined, {
      fileId: meta.id, repairOnly: true, expectExisting: !!head, initialHead: head ?? undefined, sha256,
    })
    creds.assertCurrent?.()
    const after = await currentEntry(date, !backfill)
    if (after?.id === meta.id && after.version === loaded.meta.version) {
      return { date, fileId: meta.id, version: loaded.meta.version }
    }
  }
  throw new S3Error(409, 'Drive changed during backup')
}

async function transfer(date?: string, progress?: BackfillProgress, remove = false, fileId?: string): Promise<VerifiedEntry[]> {
  const account = getAccountSnapshot()
  const { assertCurrent } = accountRequest()
  const path = date ? 'entry-resync' : 'backfill-continue'
  const started = Date.now()
  const { data, status } = await apiFetch<Transfer | { disabled?: boolean; ok?: boolean }>(`/api/s3/${path}`, {
    method: 'POST', headers: json,
    body: JSON.stringify(date ? { date } : { done: progress?.done, updatedAt: progress?.updatedAt }),
  }, [409])
  // Only a reservation conflict means another transfer is running. A 409
  // during upload or acknowledgement still needs normal error handling.
  if (status === 409) {
    if (data && 'error' in data && data.error === 'Backup destination changed') throw new S3Error(409, 'Backup destination changed')
    throw new S3TransferBusyError('Another S3 transfer is in progress')
  }
  if (!data || !('id' in data)) {
    if (data && (data.disabled || (!date && data.ok))) return []
    throw new Error('S3 transfer unavailable')
  }
  if (!data.config.enabled || !data.dates.length || data.dates.length > 6 || (date && (data.dates.length !== 1 || data.dates[0] !== date))) {
    throw new Error('Invalid S3 transfer')
  }
  const guard = () => {
    assertCurrent()
    if (!getIdToken()) throw new TokenExpiredError()
    // Leave time for the last conditional request and acknowledgement.
    if (Date.now() - started >= 90_000) throw new DOMException('S3 transfer expired', 'TimeoutError')
  }
  let error: unknown
  const outcomes = data.dates.map(() => false)
  const reasons: (S3Failure | null)[] = data.dates.map(() => null)
  const verified: (VerifiedEntry | null)[] = data.dates.map(() => null)
  try {
    guard()
    const [folderResult, credsResult] = await Promise.allSettled([
      resolveCurrentFolderId(undefined, true, true),
      credentials(data.config, guard),
    ])
    if (folderResult.status === 'rejected') throw folderResult.reason
    if (folderResult.value !== data.folderId) throw new S3Error(409, 'Backup folder changed')
    if (credsResult.status === 'rejected') throw credsResult.reason
    const creds = credsResult.value
    await Promise.all(data.dates.map(async (day, i) => {
      try {
        verified[i] = await reconcile(account, creds, data.config, day, remove, fileId, !date)
        outcomes[i] = true
      } catch (reason) {
        reasons[i] = s3Failure(reason)
        if (!(error instanceof TokenExpiredError)) error = reason
      }
    }))
  } catch (reason) {
    reasons.fill(s3Failure(reason))
    error = reason
  }
  assertCurrent()
  const result = await apiFetch<{ ok: boolean }>('/api/s3/finish', {
    method: 'POST', headers: json, body: JSON.stringify({ id: data.id, outcomes, reasons: reasons.some(Boolean) ? reasons : undefined }),
  })
  if (!result.data?.ok) throw new Error('S3 transfer acknowledgement failed')
  if (error instanceof TokenExpiredError) throw error
  if (date && !outcomes[0]) throw new S3TransferError(reasons[0] ?? 'unknown')
  const confirmed = verified.filter((entry): entry is VerifiedEntry => entry !== null)
  if (getAccountSnapshot() === account) {
    for (const entry of confirmed) {
      invalidateStatusCache(account, entry.date)
      writeStatusCache(account, entry.date, entry.fileId, entry.version)
    }
  }
  return confirmed
}

export async function continueS3Backfill(progress: BackfillProgress): Promise<void> {
  await transfer(undefined, progress)
}

const activeSaves = new WeakMap<ReturnType<typeof getAccountSnapshot>, Map<string, Promise<void>>>()

export async function retryS3EntrySync(date: string, remove = false, fileId?: string): Promise<void> {
  // A date alone cannot authorize a deletion, even for callers outside the queue.
  if (remove && (typeof fileId !== 'string' || !fileId.trim())) return
  entryKey(date)
  const account = getAccountSnapshot()
  invalidateStatusCache(account, date)
  invalidateSettingsCache(account)
  if (remove) {
    savedContentCache.get(account)?.delete(date)
    try {
      await transfer(date, undefined, true, fileId)
      return
    } finally {
      invalidateStatusCache(account, date)
      invalidateSettingsCache(account)
    }
  }
  // The editor may request a status retry while an upload is still running.
  // Join that upload, but never skip a queued edit with its own file identity.
  let saves = activeSaves.get(account)
  if (!saves) activeSaves.set(account, saves = new Map())
  const active = saves.get(date)
  if (!fileId && active) return active
  let verified: VerifiedEntry | undefined
  const pending = transfer(date).then(entries => {
    verified = entries.find(entry => entry.date === date)
  })
  saves.set(date, pending)
  try {
    await pending
  } finally {
    invalidateStatusCache(account, date)
    if (verified && getAccountSnapshot() === account) {
      writeStatusCache(account, verified.date, verified.fileId, verified.version)
    }
    invalidateSettingsCache(account)
    if (saves.get(date) === pending) saves.delete(date)
  }
}

function isTransientLookupError(error: unknown): boolean {
  if (error instanceof DriveHttpError) return true
  if (error instanceof S3Error && error.status >= 500) return true
  const reason = s3Failure(error)
  return reason === 'network' || reason === 'timeout' || reason === 'throttled'
}

interface ActiveCheck {
  promise: Promise<S3EntryStatusResult>
  controller: AbortController
  refs: number
  onEmpty: () => void
}

const activeChecks = new WeakMap<AccountSnapshot, Map<string, ActiveCheck>>()

function readStatusCache(account: AccountSnapshot, date: string, fileId: string, version: string): boolean {
  const cache = statusCache.get(account)
  if (!cache) return false
  const key = statusCacheKey(date, fileId, version)
  const expiresAt = cache.get(key)
  if (expiresAt === undefined) return false
  if (expiresAt <= Date.now()) {
    cache.delete(key)
    return false
  }
  return true
}

function writeStatusCache(account: AccountSnapshot, date: string, fileId: string, version: string) {
  let cache = statusCache.get(account)
  if (!cache) statusCache.set(account, cache = new Map())
  cache.set(statusCacheKey(date, fileId, version), Date.now() + S3_STATUS_CACHE_TTL_MS)
}

function awaitWithSignal(entry: ActiveCheck, signal?: AbortSignal): Promise<S3EntryStatusResult> {
  if (!signal) return entry.promise
  if (signal.aborted) {
    entry.refs--
    if (entry.refs === 0) {
      entry.onEmpty()
      entry.controller.abort(signal.reason)
    }
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<S3EntryStatusResult>((resolve, reject) => {
    const onAbort = () => {
      entry.refs--
      if (entry.refs === 0) {
        entry.onEmpty()
        entry.controller.abort(signal.reason)
      }
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    entry.promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

export async function getS3EntryStatus(
  date: string,
  version: string,
  since: string,
  fileId?: string,
  opts?: { signal?: AbortSignal; bypassCache?: boolean; elapsedMs?: number },
): Promise<S3EntryStatusResult> {
  const account = getAccountSnapshot()
  if (!opts?.bypassCache && !since && fileId !== undefined && readStatusCache(account, date, fileId, version)) {
    return { status: 'synced' }
  }
  if (opts?.signal?.aborted) {
    throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError')
  }
  let checks = activeChecks.get(account)
  if (!checks) activeChecks.set(account, checks = new Map())
  const key = JSON.stringify([date, version, since, fileId])
  let active = checks.get(key)
  if (active && !active.controller.signal.aborted) {
    active.refs++
  } else {
    const controller = new AbortController()
    const epoch = captureStatusEpoch(account, date)
    const promise = checkEntryStatus(date, version, since, fileId, controller.signal, opts?.elapsedMs).then(result => {
      if (result.status === 'synced' && fileId !== undefined && getAccountSnapshot() === account && isStatusEpochCurrent(account, date, epoch)) {
        writeStatusCache(account, date, fileId, version)
      } else if (result.status === 'disabled' && getAccountSnapshot() === account) {
        invalidateStatusCache(account)
      }
      return result
    })
    const entry: ActiveCheck = {
      promise,
      controller,
      refs: 1,
      onEmpty: () => {
        if (checks.get(key) === entry) checks.delete(key)
      },
    }
    active = entry
    checks.set(key, active)
    promise.finally(entry.onEmpty).catch(() => {})
  }
  return awaitWithSignal(active, opts?.signal)
}

/** Returns true when a recent verified 'synced' status for this exact entry identity/version is cached in memory. */
export function hasSyncedS3EntryStatus(date: string, fileId: string, version: string): boolean {
  if (!datePattern.test(date) || !fileId || !version) return false
  return readStatusCache(getAccountSnapshot(), date, fileId, version)
}

/**
 * Best-effort, read-only status prefetch for adjacent entries.
 * Shares a single short-lived STS credential exchange across the batch (never
 * cached or persisted) and only records 'synced' hits in statusCache — never
 * triggers repairs or retries.
 */
export async function prefetchS3EntryStatuses(
  entries: ReadonlyArray<{ date: string; fileId: string; version: string }>,
  signal?: AbortSignal,
): Promise<void> {
  if (entries.length === 0 || signal?.aborted) return
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  const account = getAccountSnapshot()
  const seen = new Set<string>()
  const targets: Array<{ date: string; fileId: string; version: string; epoch: { all: number; date: number } }> = []
  for (const entry of entries) {
    if (!datePattern.test(entry.date) || !entry.fileId || !/^\d+$/.test(entry.version)) continue
    if (seen.has(entry.date)) continue
    seen.add(entry.date)
    if (readStatusCache(account, entry.date, entry.fileId, entry.version)) continue
    targets.push({ ...entry, epoch: captureStatusEpoch(account, entry.date) })
  }
  if (targets.length === 0) return
  try {
    const { assertCurrent } = accountRequest()
    const settings = await loadCachedS3Settings()
    if (signal?.aborted || getAccountSnapshot() !== account) return
    if (!settings?.enabled) {
      invalidateStatusCache(account)
      return
    }
    const creds = await credentials(settings, assertCurrent)
    if (signal?.aborted || getAccountSnapshot() !== account) return
    await Promise.all(targets.map(async entry => {
      try {
        const head = await headObject(creds, settings.bucket, settings.region, entryKey(entry.date), signal)
        if (signal?.aborted || getAccountSnapshot() !== account || !isStatusEpochCurrent(account, entry.date, entry.epoch)) return
        if (classifyBackup({ id: entry.fileId, version: entry.version }, head) === 'synced') {
          writeStatusCache(account, entry.date, entry.fileId, entry.version)
        }
      } catch {
        // Ignore per-entry prefetch errors; opening the entry will run a full check.
      }
    }))
  } catch {
    // Ignore abort/offline/STS errors so background prefetch stays silent.
  }
}

const S3_PENDING_GRACE_MS = 20_000

async function checkEntryStatus(
  date: string,
  version: string,
  since: string,
  fileId?: string,
  signal?: AbortSignal,
  elapsedMs?: number,
): Promise<S3EntryStatusResult> {
  const key = entryKey(date)
  const graceActive = Boolean(since) && (
    elapsedMs !== undefined
      ? elapsedMs < S3_PENDING_GRACE_MS
      : Date.now() - Date.parse(since) < S3_PENDING_GRACE_MS
  )
  const { assertCurrent } = accountRequest()
  const settings = await loadCachedS3Settings()
  signal?.throwIfAborted()
  if (!settings?.enabled) return { status: 'disabled' }
  let driveError: unknown = null
  try {
    const creds = await credentials(settings, assertCurrent)
    signal?.throwIfAborted()
    const [headResult, metaResult] = await Promise.allSettled([
      headObject(creds, settings.bucket, settings.region, key, signal),
      currentEntry(date, true, signal, fileId),
    ])
    assertCurrent()
    signal?.throwIfAborted()
    if (metaResult.status === 'rejected') {
      driveError = metaResult.reason
      if (driveError instanceof TokenExpiredError || (driveError instanceof DOMException && driveError.name === 'AbortError')) {
        throw driveError
      }
    }
    if (headResult.status === 'rejected') {
      const headError = headResult.reason
      if (headError instanceof TokenExpiredError || (headError instanceof DOMException && headError.name === 'AbortError')) {
        throw headError
      }
      throw headError
    }
    const head = headResult.value
    if (metaResult.status === 'fulfilled') {
      const meta = metaResult.value
      if (!meta || (fileId !== undefined && fileId !== meta.id)) {
        return { status: graceActive ? 'pending' : 'unverified' }
      }
      if (version !== meta.version) {
        return graceActive ? { status: 'pending' } : { status: 'unverified', staleVersion: true }
      }
      const state = classifyBackup(meta, head)
      if (state === 'conflict') return { status: 'unverified', error: 'conflict' }
      if (state === 'synced') return { status: 'synced' }
    }
  } catch (error) {
    if (isTransientLookupError(error)) throw error
    return { status: 'failed', error: failure(error).error }
  }
  if (driveError) throw driveError
  const progress = settings.backfillProgress
  if (progress?.failed.includes(date)) return { status: 'failed', error: progress.reasons?.[date] ?? settings.lastSyncError }
  if (progress && !progress.finishedAt && progress.remaining?.includes(date)) {
    return { status: isBackfillRunActive(progress) ? 'backfilling' : 'unverified' }
  }
  if (settings.lastSyncError && settings.lastSyncErrorDate === date && (!since || (settings.lastSyncErrorAt ?? '') >= since)) {
    return { status: 'failed', error: settings.lastSyncError }
  }
  return { status: graceActive ? 'pending' : 'unconfirmed' }
}

export async function listS3RestoreCandidates(): Promise<string[]> {
  const { assertCurrent } = accountRequest()
  const settings = await loadS3Settings()
  if (!settings?.enabled) return []
  const { keys, dates } = await inventory(settings, assertCurrent)
  return keys.map(key => key.slice(6, 16)).filter(date => !dates.has(date)).sort()
}

export async function restoreS3Entry(date: string): Promise<S3RestoreResult> {
  const { assertCurrent } = accountRequest()
  const key = entryKey(date)
  try {
    const settings = await loadS3Settings()
    if (!settings?.enabled) return { ok: false, error: 'S3 backup is disabled' }
    const creds = await credentials(settings, assertCurrent)
    const content = await getObjectContent(creds, settings.bucket, settings.region, key)
    assertCurrent()
    if (content === null) return { ok: false, error: 'No backup for this entry' }
    if (await currentEntry(date)) return { ok: false, error: 'Entry already exists' }
    assertCurrent()
    // A null base rejects a concurrent create inside DiaryWriter's save queue.
    invalidateStatusCache(getAccountSnapshot(), date)
    await saveEntry(date, { date, content }, { baseVersion: null })
    assertCurrent()
    await retryS3EntrySync(date).catch(() => {})
    return { ok: true }
  } catch (error) {
    if (error instanceof SaveConflictError) return { ok: false, error: 'Entry already exists' }
    return failure(error)
  }
}

// Re-check the saved destination and folder before using a snapshot. In
// particular, never apply a preview from a previous signed-in account.
interface BackupScope {
  target: Target
  folderId: string
  assertCurrent: () => void
}

async function openScope(target: Target, signal?: AbortSignal): Promise<BackupScope> {
  const account = accountRequest()
  const assertCurrent = () => {
    account.assertCurrent()
    signal?.throwIfAborted()
  }
  const folderId = await verifyScope({ target, assertCurrent })
  return { target, folderId, assertCurrent }
}

async function verifyScope({ target, folderId, assertCurrent }: Omit<BackupScope, 'folderId'> & { folderId?: string }) {
  assertCurrent()
  const [config, folder] = await Promise.all([loadS3Settings(), resolveCurrentFolderId(undefined, true, true)])
  assertCurrent()
  if (!config?.enabled || config.bucket !== target.bucket || config.region !== target.region ||
      config.roleArn !== target.roleArn || (folderId !== undefined && folderId !== folder)) {
    throw new S3Error(409, 'Backup destination changed')
  }
  return folder
}

export interface BackupCheck {
  scope: BackupScope
  checkedAt: number
  total: number
  synced: number
  missing: string[]
  stale: string[]
  conflicts: string[]
  conflictReasons?: Record<string, BackupConflictReason>
  conflictSnapshots?: Record<string, BackupConflictSnapshot>
  onlyS3: string[]
}

export async function checkS3Backup(target: Target, signal?: AbortSignal, onProgress?: (done: number, total: number) => void): Promise<BackupCheck> {
  const scope = await openScope(target, signal)
  let creds = await credentials(target, scope.assertCurrent)
  const { bucket, region } = target
  const [keys, files] = await Promise.all([listObjectKeys(creds, bucket, region, 'diary-'), listEntries(signal, false, true)])
  const entries = new Map<string, typeof files[number] | null>()
  for (const file of files) {
    const date = driveDiaryName.exec(file.name)?.[1]
    if (date) entries.set(date, entries.has(date) ? null : file)
  }
  const conflictReasons: Record<string, BackupConflictReason> = {}
  const conflictSnapshots: Record<string, BackupConflictSnapshot> = {}
  const report: BackupCheck = {
    scope, checkedAt: 0, total: entries.size, synced: 0, missing: [], stale: [], conflicts: [], conflictReasons, conflictSnapshots,
    onlyS3: keys.filter(key => diaryName.test(key)).map(key => key.slice(6, 16)).filter(date => !entries.has(date)),
  }
  const rows = [...entries]
  for (let i = 0; i < rows.length; i += 6) {
    scope.assertCurrent()
    if (Date.now() + 30_000 >= creds.expiresAt) creds = await credentials(target, scope.assertCurrent)
    await Promise.all(rows.slice(i, i + 6).map(async ([date, file]) => {
      if (file === null) {
        report.conflicts.push(date)
        conflictReasons[date] = 'duplicate_drive'
        return
      }
      if (!file.version || !/^\d+$/.test(file.version) || !file.id) {
        report.conflicts.push(date)
        conflictReasons[date] = 'invalid_drive_meta'
        return
      }
      const head = await headObject(creds, bucket, region, entryKey(date), signal)
      const result = classifyBackupDetail(file, head)
      if (result.state === 'synced') report.synced++
      else if (result.state === 'conflict') {
        report.conflicts.push(date)
        conflictReasons[date] = result.reason
        if (isReplaceableConflictReason(result.reason) && head?.etag) {
          conflictSnapshots[date] = {
            reason: result.reason,
            driveFileId: file.id,
            driveVersion: file.version,
            s3Etag: head.etag,
          }
        }
      } else {
        report[result.state].push(date)
      }
    }))
    onProgress?.(Math.min(i + 6, rows.length), rows.length)
  }
  await verifyScope(scope)
  for (const dates of [report.missing, report.stale, report.conflicts]) dates.sort()
  report.checkedAt = Date.now()
  return report
}

export async function repairS3Backup(report: BackupCheck) {
  const dates = [...report.missing, ...report.stale]
  if (!dates.length) return
  const { target, folderId } = report.scope
  const account = getAccountSnapshot()
  await verifyScope(report.scope)
  await apiFetch('/api/s3/resync', {
    method: 'POST', headers: { ...json, 'X-Request-ID': crypto.randomUUID() },
    body: JSON.stringify({ dates, expected: { bucket: target.bucket, region: target.region, roleArn: target.roleArn, folderId } }),
  })
  invalidateSettingsCache(account)
  for (const d of dates) invalidateStatusCache(account, d)
}

/**
 * Explicitly overwrites a single conflicted S3 object with the Drive copy
 * verified during `checkS3Backup`. Uses the existing browser transfer lease
 * and pins both Drive (fileId, version) and S3 (If-Match: etag) so concurrent
 * changes fail closed with 409 instead of silently overwriting newer data.
 */
export async function replaceS3Conflict(report: BackupCheck, date: string, signal?: AbortSignal): Promise<void> {
  const snapshot = report.conflictSnapshots?.[date]
  if (!snapshot || !isReplaceableConflictReason(snapshot.reason)) {
    throw new S3Error(409, 'Conflict cannot be replaced automatically')
  }
  const key = entryKey(date)
  const account = getAccountSnapshot()
  const { assertCurrent: accountAssert } = accountRequest()
  const assertCurrent = () => {
    accountAssert()
    signal?.throwIfAborted()
  }
  await verifyScope({ ...report.scope, assertCurrent })
  const started = Date.now()
  const { data, status } = await apiFetch<Transfer | { disabled?: boolean; ok?: boolean }>('/api/s3/entry-resync', {
    method: 'POST', headers: json, body: JSON.stringify({ date }),
  }, [409])
  if (status === 409) {
    if (data && 'error' in data && data.error === 'Backup destination changed') throw new S3Error(409, 'Backup destination changed')
    throw new S3TransferBusyError('Another S3 transfer is in progress')
  }
  if (!data || !('id' in data) || !data.config.enabled || data.dates.length !== 1 || data.dates[0] !== date) {
    throw new Error('Invalid S3 transfer')
  }
  const guard = () => {
    assertCurrent()
    if (!getIdToken()) throw new TokenExpiredError()
    if (Date.now() - started >= 90_000) throw new DOMException('S3 transfer expired', 'TimeoutError')
  }
  let ok = false
  let reason: S3Failure | null = null
  let error: unknown
  let verified: VerifiedEntry | null = null
  try {
    guard()
    const [folderResult, credsResult] = await Promise.allSettled([
      resolveCurrentFolderId(undefined, true, true),
      credentials(data.config, guard),
    ])
    if (folderResult.status === 'rejected') throw folderResult.reason
    if (folderResult.value !== data.folderId || folderResult.value !== report.scope.folderId) {
      throw new S3Error(409, 'Backup folder changed')
    }
    if (credsResult.status === 'rejected') throw credsResult.reason
    const creds = credsResult.value
    const [meta, head] = await Promise.all([
      currentEntry(date, false, signal),
      headObject(creds, data.config.bucket, data.config.region, key, signal),
    ])
    guard()
    if (!canReplaceConflict(snapshot, meta, head)) {
      throw new S3Error(409, 'Backup changed since integrity check')
    }
    const loaded = await getEntryByDate(date, undefined, meta!.id, signal)
    guard()
    if (!loaded || loaded === 'not-modified' || loaded.meta.id !== snapshot.driveFileId || loaded.meta.version !== snapshot.driveVersion) {
      throw new S3Error(409, 'Drive changed during backup')
    }
    const sha256 = await sha256Hex(loaded.entry.content)
    await putObject(
      creds,
      data.config.bucket,
      data.config.region,
      key,
      loaded.entry.content,
      undefined,
      loaded.meta.version,
      { fileId: loaded.meta.id, ifMatch: snapshot.s3Etag, sha256 },
    )
    guard()
    verified = { date, fileId: loaded.meta.id, version: loaded.meta.version }
    ok = true
  } catch (err) {
    reason = s3Failure(err)
    error = err
  }
  assertCurrent()
  const result = await apiFetch<{ ok: boolean }>('/api/s3/finish', {
    method: 'POST', headers: json, body: JSON.stringify({ id: data.id, outcomes: [ok], reasons: reason ? [reason] : undefined }),
  })
  if (!result.data?.ok) throw new Error('S3 transfer acknowledgement failed')
  if (error instanceof TokenExpiredError) throw error
  if (!ok) throw new S3TransferError(reason ?? 'unknown')
  if (verified && getAccountSnapshot() === account) {
    invalidateStatusCache(account, date)
    writeStatusCache(account, verified.date, verified.fileId, verified.version)
    invalidateSettingsCache(account)
  }
}

export interface ConflictComparison {
  date: string
  reason: BackupConflictReason
  identical: boolean
  driveContent: string
  s3Content: string
  driveBase: { id: string; version: string }
  s3Etag: string
  scope: BackupScope
}

/**
 * Loads the current Drive and S3 content for a single replaceable conflict so
 * the user can inspect the difference directly before choosing which side to
 * keep, or verify that both copies are identical.
 * Fails closed with 409 if either Drive or S3 changed since `checkS3Backup`.
 */
export async function compareS3Conflict(
  report: BackupCheck,
  date: string,
  signal?: AbortSignal,
): Promise<ConflictComparison> {
  const snapshot = report.conflictSnapshots?.[date]
  if (!snapshot || !isReplaceableConflictReason(snapshot.reason)) {
    throw new S3Error(409, 'Conflict cannot be compared automatically')
  }
  const key = entryKey(date)
  const { assertCurrent: accountAssert } = accountRequest()
  const assertCurrent = () => {
    accountAssert()
    signal?.throwIfAborted()
  }
  await verifyScope({ ...report.scope, assertCurrent })
  const creds = await credentials(report.scope.target, assertCurrent)
  const [meta, head] = await Promise.all([
    currentEntry(date, false, signal),
    headObject(creds, report.scope.target.bucket, report.scope.target.region, key, signal),
  ])
  assertCurrent()
  if (!canReplaceConflict(snapshot, meta, head)) {
    throw new S3Error(409, 'Backup changed since integrity check')
  }
  const [loaded, s3Content] = await Promise.all([
    getEntryByDate(date, undefined, meta!.id, signal),
    getObjectContent(creds, report.scope.target.bucket, report.scope.target.region, key),
  ])
  assertCurrent()
  if (!loaded || loaded === 'not-modified' || loaded.meta.id !== snapshot.driveFileId || loaded.meta.version !== snapshot.driveVersion) {
    throw new S3Error(409, 'Drive changed during comparison')
  }
  if (s3Content === null) {
    throw new S3Error(404, 'S3 backup unavailable')
  }
  return {
    date,
    reason: snapshot.reason,
    identical: loaded.entry.content === s3Content,
    driveContent: loaded.entry.content,
    s3Content,
    driveBase: { id: loaded.meta.id, version: loaded.meta.version },
    s3Etag: snapshot.s3Etag,
    scope: report.scope,
  }
}

export interface IdenticalConflictResolution {
  resolved: string[]
  differing: string[]
  failed: { date: string; error: S3Failure }[]
}

/**
 * Checks replaceable conflicts by comparing Drive and S3 content directly.
 * Only conflicts whose content is byte-for-byte identical are auto-repaired
 * (via `replaceS3Conflict`, preserving the lease and ETag/version pins).
 * Entries with real content differences are left untouched for user review.
 */
export async function resolveIdenticalS3Conflicts(
  report: BackupCheck,
  signal?: AbortSignal,
  onProgress?: (done: number, total: number) => void,
): Promise<IdenticalConflictResolution> {
  const candidates = report.conflicts.filter(date => {
    const snapshot = report.conflictSnapshots?.[date]
    return Boolean(snapshot && isReplaceableConflictReason(snapshot.reason))
  })
  const result: IdenticalConflictResolution = { resolved: [], differing: [], failed: [] }
  for (let i = 0; i < candidates.length; i++) {
    signal?.throwIfAborted()
    const date = candidates[i]
    try {
      const comparison = await compareS3Conflict(report, date, signal)
      if (!comparison.identical) {
        result.differing.push(date)
      } else {
        await replaceS3Conflict(report, date, signal)
        result.resolved.push(date)
      }
    } catch (error) {
      if (signal?.aborted || error instanceof TokenExpiredError) throw error
      const code = s3Failure(error)
      result.failed.push({ date, error: code })
      if (code === 'auth' || code === 'denied') break
    } finally {
      onProgress?.(i + 1, candidates.length)
    }
  }
  return result
}

export interface BackupDay {
  date: string
  deleted: boolean
  existing: boolean
  versions: S3Version[]
}

export async function loadS3History(target: Target, includeVersions: boolean, signal?: AbortSignal) {
  const scope = await openScope(target, signal)
  if (!includeVersions) {
    const { keys, dates } = await inventory(target, scope.assertCurrent)
    const days: BackupDay[] = keys.map(key => key.slice(6, 16)).filter(date => !dates.has(date))
      .sort().reverse().map(date => ({ date, existing: false, deleted: false, versions: [] }))
    return { scope, days }
  }
  const creds = await credentials(target, scope.assertCurrent)
  const [versions, files] = await Promise.all([
    listObjectVersions(creds, target.bucket, target.region), listEntries(signal, false, true),
  ])
  scope.assertCurrent()
  const dates = new Set(files.flatMap(file => driveDiaryName.exec(file.name)?.[1] ?? []))
  const grouped = new Map<string, BackupDay>()
  for (const version of versions) {
    const date = version.key.slice(6, 16)
    const day = grouped.get(date) ?? { date, existing: dates.has(date), deleted: false, versions: [] as S3Version[] }
    if (version.deleted && version.latest) day.deleted = true
    if (!version.deleted) day.versions.push(version)
    grouped.set(date, day)
  }
  const days = [...grouped.values()].filter(day => day.versions.length).reverse()
  return { scope, days }
}

export interface BackupPreview {
  scope: BackupScope
  date: string
  content: string
  base: { id: string; version: string } | null
}

export async function previewS3Version(scope: BackupScope, day: BackupDay, version?: S3Version): Promise<BackupPreview> {
  await verifyScope(scope)
  const { target, assertCurrent } = scope
  const key = entryKey(day.date)
  if (version ? version.key !== key || !version.versionId || version.deleted : day.existing || day.versions.length) throw new S3Error(409, 'Invalid version')
  const creds = await credentials(target, assertCurrent)
  const [content, meta] = await Promise.all([
    getObjectContent(creds, target.bucket, target.region, key, version?.versionId), checkEntryMetadata(day.date),
  ])
  assertCurrent()
  if (content === null) throw new S3Error(404, 'Version unavailable')
  if (meta === 'not-modified' || Boolean(meta) !== day.existing || (meta && !meta.version)) throw new S3Error(409, 'Drive changed')
  return { scope, date: day.date, content, base: meta?.version ? { id: meta.id, version: meta.version } : null }
}

export async function restoreS3Preview({ scope, date, content, base }: BackupPreview, signal?: AbortSignal) {
  signal?.throwIfAborted()
  await verifyScope(scope)
  signal?.throwIfAborted()
  // Save exactly the text previewed. The writer checks both identity and
  // version within its queue. A null base only allows creating a missing file.
  const { assertCurrent } = accountRequest()
  const meta = await saveEntry(date, { date, content }, { fileId: base?.id, baseVersion: base?.version ?? null })
  assertCurrent()
  try {
    await retryS3EntrySync(date, false, meta.id)
    return null
  } catch (error) {
    // Drive has already committed. Do not invite a repeat overwrite.
    return s3Failure(error)
  }
}
