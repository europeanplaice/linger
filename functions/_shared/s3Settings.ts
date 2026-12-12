import { driveDiaryName, type S3Failure } from './s3'
import type { Env, SessionData } from './session'
import { saveSession } from './session'
import { ensureFolder, findJsonFile, readJsonFile, writeJsonFile, getEntryMeta, DriveError } from './drive'

export const S3_SETTINGS_FILE_NAME = 's3_settings.json'
// Sync status (lastSyncError*/backfillProgress) lives in its own file, separate from
// config (enabled/roleArn/bucket/region) in S3_SETTINGS_FILE_NAME. They used to share
// one file, written by very different actors at very different frequencies — the
// user's own rare Settings-form saves, and every background mirror/backfill write —
// with no concurrency control, so one could silently clobber the other (see
// S3SettingsRecord and withFreshS3Status below). Splitting them means a config save
// can never again lose an in-flight backfill's progress, or vice versa.
export const S3_SYNC_STATUS_FILE_NAME = 's3_sync_status.json'

export const S3_ROLE_ARN_RE = /^arn:aws:iam::\d{12}:role\/[\w+=,.@-]{1,64}$/
// No dots: virtual-hosted-style URLs (bucket.s3.region.amazonaws.com) break TLS
// for dotted bucket names since AWS's wildcard cert only covers one label.
export const S3_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
export const S3_REGION_RE = /^[a-z]{2}-[a-z]+-\d$/

// How long a confirmed "no s3_settings.json" result is trusted before re-checking Drive.
// Bounds how stale a second device's view of "S3 backup just got enabled elsewhere" can be,
// while saving a Drive files.list call on nearly every save/delete for Drive-only users.
export const S3_SETTINGS_NEGATIVE_CACHE_MS = 5 * 60 * 1000

// Exact scope is persisted in Drive. A listing offset would skip or repeat
// entries when the user creates or removes a file during an interrupted run.
export type S3Destination = Omit<S3Config, 'enabled'> & { folderId: string }

export interface BackfillProgress {
  repairTarget?: S3Destination
  reasons?: Record<string, import('./s3').S3Failure>
  total: number
  done: number
  failed: string[]
  remaining?: string[]
  finishedAt?: string
  updatedAt?: string
}

const STALE_BACKFILL_MS = 10 * 60 * 1000

export function isBackfillRunActive(progress: BackfillProgress | undefined): boolean {
  if (!progress || progress.finishedAt) return false
  if (!progress.updatedAt) return false
  return Date.now() - Date.parse(progress.updatedAt) < STALE_BACKFILL_MS
}

// The part of S3 backup state the user edits directly via Settings — stored in
// S3_SETTINGS_FILE_NAME, written only by api/s3/settings.ts's PUT handler.
export interface S3Config {
  enabled: boolean
  roleArn: string
  bucket: string
  region: string
}

// The part of S3 backup state background sync writes — stored in
// S3_SYNC_STATUS_FILE_NAME, written only via withFreshS3Status below.
export interface S3SyncStatus {
  lastSyncError?: string
  lastSyncErrorAt?: string // ISO timestamp
  // The date this error was recorded for (see recordMirrorFailure) — absent for a
  // run-level failure not tied to one date (e.g. backfillAllEntries's own summary
  // error, or its own top-level catch-all) and for settings written before this
  // field existed. entry-status.ts only attributes a dated error to the
  // exact date it names, so an unrelated date's error can no longer bleed into a
  // different entry's badge.
  lastSyncErrorDate?: string
  backfillProgress?: BackfillProgress
}

// The public shape every API response and frontend consumer has always worked
// with — config and status merged into one object, regardless of how they're
// stored (see S3SettingsRecord). Keeping this combined type means the frontend
// (src/types.ts's S3Settings, useS3Backfill.ts, SettingsModal.tsx) needed no
// changes for the storage split.
export type S3Settings = S3Config & S3SyncStatus

export function isValidS3Settings(body: unknown): body is S3Settings {
  if (!body || typeof body !== 'object') return false
  const b = body as Record<string, unknown>
  return typeof b.enabled === 'boolean'
    && typeof b.roleArn === 'string' && S3_ROLE_ARN_RE.test(b.roleArn)
    && typeof b.bucket === 'string' && S3_BUCKET_RE.test(b.bucket)
    && typeof b.region === 'string' && S3_REGION_RE.test(b.region)
}

// Sync status has no required fields (a freshly-created or never-written status
// file is legitimately `{}`) — anything object-shaped is accepted, same
// permissiveness isValidS3Settings already affords status fields tagging along.
function isValidS3SyncStatus(body: unknown): body is S3SyncStatus {
  return !!body && typeof body === 'object'
}

// config/status plus enough Drive bookkeeping (folderId, each file's id) for
// callers to write back to either file. `statusFileId` is null until the first
// sync-status write ever happens for this account — withFreshS3Status creates it
// on demand.
export interface S3SettingsRecord {
  config: S3Config
  status: S3SyncStatus
  folderId: string
  configFileId: string
  statusFileId: string | null
}

function isNegativelyCached(session: SessionData): boolean {
  const at = session.s3_settings_negative_cache_at
  return at !== undefined && Date.now() - at < S3_SETTINGS_NEGATIVE_CACHE_MS
}

function isStatusNegativelyCached(session: SessionData): boolean {
  const at = session.s3_status_negative_cache_at
  return at !== undefined && Date.now() - at < S3_SETTINGS_NEGATIVE_CACHE_MS
}

// True if a cached fileId still points to a live (non-trashed) file. A freshly-found
// fileId is already guaranteed live, since findJsonFile's own lookup query filters
// trashed=false — this is only needed for a fileId trusted from the session cache.
// Trashing a file via Drive's own UI is the ordinary way to delete it there (a soft
// delete, unlike files.delete), and — unlike a hard delete — a trashed file's content
// still reads fine via alt=media instead of 404ing, so an unchecked cache would keep
// resolving to stale content indefinitely after the user believed they'd deleted it.
async function isFileLive(token: string, fileId: string): Promise<boolean> {
  try {
    const meta = await getEntryMeta(token, fileId)
    return meta.trashed !== true
  } catch (e) {
    if (e instanceof DriveError && e.status === 404) return false
    throw e
  }
}

// Resolves fileName's parsed content + fileId within folderId, using `cachedFileId`
// as a hint (validated live before trusting it) and re-finding once if it's stale,
// missing, or 404s on read. Never throws for a missing/corrupt/invalid file — that's
// treated the same as "doesn't exist yet", since both config and status are
// best-effort-recoverable (a corrupt config is reported as "not configured"; a
// corrupt status file just starts fresh).
async function resolveDriveJson<T>(
  token: string, folderId: string, fileName: string, cachedFileId: string | undefined,
  isValid: (v: unknown) => v is T,
): Promise<{ value: T | null; fileId: string | null }> {
  let fileId = cachedFileId
  if (fileId && !(await isFileLive(token, fileId))) fileId = undefined
  fileId ??= (await findJsonFile(token, folderId, fileName)) ?? undefined
  if (!fileId) return { value: null, fileId: null }

  const read = async (id: string): Promise<T | null> => {
    try {
      const data = await readJsonFile<unknown>(token, id)
      return isValid(data) ? data : null
    } catch (e) {
      if (e instanceof SyntaxError) return null
      throw e
    }
  }

  try {
    return { value: await read(fileId), fileId }
  } catch (e) {
    if (e instanceof DriveError && e.status === 404) {
      // Cached fileId was stale (e.g. the file was deleted and later re-created under
      // a new id) — look up fresh once.
      const refound = (await findJsonFile(token, folderId, fileName)) ?? undefined
      if (!refound) return { value: null, fileId: null }
      return { value: await read(refound), fileId: refound }
    }
    throw e
  }
}

// Loads the config file (required — absence means S3 backup isn't configured at all,
// same as before the split) and the status file (optional — absence just means no
// sync activity has happened yet). Caches both files' ids on the session like
// folder_id, and negatively caches a missing config file, so repeated calls (every
// mirror/poll) don't each pay a files.list lookup — see S3_SETTINGS_NEGATIVE_CACHE_MS.
export async function loadS3SettingsRecord(token: string, sessionId: string, session: SessionData, env: Env): Promise<S3SettingsRecord | null> {
  const folderId = await ensureFolder(token, sessionId, session, env)
  // Folder reconciliation can invalidate a negative result cached for a prior
  // folder, so resolve the canonical account folder before honoring this cache.
  if (isNegativelyCached(session)) return null

  let sessionChanged = false

  // Config and status live in two independent Drive files — resolving them
  // concurrently instead of one-after-another saves a full round trip off every
  // mirror/poll. The status fetch is occasionally wasted work on the (uncommon)
  // "S3 backup isn't configured at all" path below, traded for that saving on the
  // common path where config is present.
  const statusNegativelyCached = isStatusNegativelyCached(session)
  const [{ value: configData, fileId: configFileId }, statusResult] = await Promise.all([
    resolveDriveJson(token, folderId, S3_SETTINGS_FILE_NAME, session.s3_settings_file_id, isValidS3Settings),
    statusNegativelyCached
      ? Promise.resolve({ value: null as S3SyncStatus | null, fileId: null as string | null })
      : resolveDriveJson(token, folderId, S3_SYNC_STATUS_FILE_NAME, session.s3_status_file_id, isValidS3SyncStatus),
  ])
  if (session.s3_settings_file_id !== (configFileId ?? undefined)) {
    session.s3_settings_file_id = configFileId ?? undefined
    sessionChanged = true
  }

  if (!configData || !configFileId) {
    session.s3_settings_negative_cache_at = Date.now()
    try {
      await saveSession(sessionId, session, env)
    } catch {
      console.error('s3Settings.ts: failed to persist negative cache')
    }
    return null
  }

  // Note: withFreshS3Status (below) can create the status file for the first time
  // without going through this function again, so this session's negative cache can
  // stay stale for up to S3_SETTINGS_NEGATIVE_CACHE_MS after that happens — e.g. a
  // just-recorded error might not get picked up by the very next recordMirrorSuccess
  // dedup check on this same session. Self-heals once the cache expires; same
  // accepted staleness bound as the config negative cache above.
  const { value: statusData, fileId: statusFileId } = statusResult
  if (!statusNegativelyCached) {
    if (!statusFileId && session.s3_status_negative_cache_at === undefined) {
      session.s3_status_negative_cache_at = Date.now()
      sessionChanged = true
    } else if (statusFileId && session.s3_status_negative_cache_at !== undefined) {
      session.s3_status_negative_cache_at = undefined
      sessionChanged = true
    }
  }
  if (session.s3_status_file_id !== (statusFileId ?? undefined)) {
    session.s3_status_file_id = statusFileId ?? undefined
    sessionChanged = true
  }

  if (sessionChanged) {
    try {
      await saveSession(sessionId, session, env)
    } catch {
      console.error('s3Settings.ts: failed to persist settings/status fileId cache')
    }
  }

  return {
    config: { enabled: configData.enabled, roleArn: configData.roleArn, bucket: configData.bucket, region: configData.region },
    status: statusData ?? {},
    folderId,
    configFileId,
    statusFileId,
  }
}

export async function getS3Settings(token: string, sessionId: string, session: SessionData, env: Env): Promise<S3Settings | null> {
  const record = await loadS3SettingsRecord(token, sessionId, session, env)
  return record ? { ...record.status, ...record.config } : null
}

// All status mutations run in the account coordinator. Re-read to preserve
// unrelated fields and fail closed on a failed read/write: a lost checkpoint
// must never be treated as a successful advance.
async function withFreshS3Status(
  token: string, record: S3SettingsRecord, mutate: (current: S3SyncStatus) => S3SyncStatus,
): Promise<void> {
  let base = record.status
  if (record.statusFileId) {
    const value = await readJsonFile<unknown>(token, record.statusFileId)
    if (!isValidS3SyncStatus(value)) throw new Error('Invalid S3 sync status')
    base = value
  }
  const updated = mutate(base)
  const meta = await writeJsonFile(token, record.folderId, S3_SYNC_STATUS_FILE_NAME, updated, record.statusFileId ?? undefined)
  record.statusFileId = meta.id
  record.status = updated
}

// Deduplicate only failures for the same date.
async function recordMirrorFailure(token: string, record: S3SettingsRecord, message: string, date?: string): Promise<void> {
  if (record.status.lastSyncError === message && record.status.lastSyncErrorDate === date) return
  await withFreshS3Status(token, record, current => {
    const updated = { ...current, lastSyncError: message, lastSyncErrorAt: new Date().toISOString() }
    if (date === undefined) delete updated.lastSyncErrorDate
    else updated.lastSyncErrorDate = date
    return updated
  })
}

// Only clears an error recorded for the same date — a success for date A
// must never launder away date B's still-unresolved failure. A dateless error
// (a run-level failure, or settings predating lastSyncErrorDate) is cleared by
// any success, same as before this field existed.
async function recordMirrorSuccess(token: string, record: S3SettingsRecord, date?: string): Promise<void> {
  if (!record.status.lastSyncError) return // already clear — nothing to do
  if (record.status.lastSyncErrorDate !== undefined && record.status.lastSyncErrorDate !== date) return
  await withFreshS3Status(token, record, current => {
    const rest = { ...current }
    delete rest.lastSyncError
    delete rest.lastSyncErrorAt
    delete rest.lastSyncErrorDate
    return rest
  })
}

async function clearBackfillFailedDate(token: string, record: S3SettingsRecord, date: string): Promise<void> {
  if (!record.status.backfillProgress?.failed.includes(date)) return // nothing recorded to clear
  await withFreshS3Status(token, record, current => {
    const bp = current.backfillProgress
    if (!bp || !bp.failed.includes(date)) return current
    const failed = bp.failed.filter(d => d !== date)
    if (bp.finishedAt && failed.length === 0 && !bp.remaining?.length) {
      const rest = { ...current }
      delete rest.backfillProgress
      delete rest.lastSyncError
      delete rest.lastSyncErrorAt
      return rest
    }
    const reasons = { ...bp.reasons }
    delete reasons[date]
    return { ...current, backfillProgress: { ...bp, failed, reasons } }
  })
}

export async function recordBrowserResult(token: string, record: S3SettingsRecord, date: string, ok: boolean, reason?: S3Failure | null) {
  if (!ok) return recordMirrorFailure(token, record, reason ?? 'S3 backup failed', date)
  await recordMirrorSuccess(token, record, date)
  await clearBackfillFailedDate(token, record, date)
}

export const DIARY_FILENAME_RE = driveDiaryName

export async function writeBackfillProgress(token: string, record: S3SettingsRecord, progress: BackfillProgress): Promise<void> {
  await withFreshS3Status(token, record, current => ({ ...current, backfillProgress: { ...progress, updatedAt: new Date().toISOString() } }))
}

export async function finishBackfill(token: string, record: S3SettingsRecord, total: number, failed: string[], runLabel: string, reasons?: Record<string, S3Failure>, repairTarget?: S3Destination): Promise<void> {
  const finishedAt = new Date().toISOString()
  await withFreshS3Status(token, record, current => {
    if (failed.length === 0) {
      const rest = { ...current }
      delete rest.backfillProgress
      delete rest.lastSyncError
      delete rest.lastSyncErrorAt
      delete rest.lastSyncErrorDate
      return rest
    }
    // This error summarizes potentially many failed dates at once, not any single
    // one — a lastSyncErrorDate left over from an earlier single-entry failure
    // must not survive and get misattributed to just one of them.
    const rest = { ...current }
    delete rest.lastSyncErrorDate
    return {
      ...rest,
      backfillProgress: { total, done: total, failed, reasons, repairTarget, finishedAt, updatedAt: finishedAt },
      lastSyncError: `${runLabel}: ${failed.length} of ${total} entr${failed.length === 1 ? 'y' : 'ies'} failed to back up`,
      lastSyncErrorAt: finishedAt,
    }
  })
}
