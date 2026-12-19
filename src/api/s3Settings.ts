import { isBackfillRunActive, driveDiaryName, S3Error, type S3Failure } from '../../functions/_shared/s3'
import { s3Failure, S3TransferBusyError, S3TransferError } from './s3Errors'
import type { BackfillProgress, S3Settings, S3EntryStatusResult } from '../types'
import { accountRequest, getAccountSnapshot } from '../lib/accountSession'
import { getIdToken } from '../lib/oauthCredentials'
import { apiFetch, checkEntryMetadata, DriveHttpError, getEntryByDate, listEntries, resolveCurrentFolderId, saveEntry, SaveConflictError, TokenExpiredError } from './driveEntries'
import {
  assumeRoleWithWebIdentity, deleteObject, getObjectContent, headObject, isAtLeast,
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

export async function saveS3Settings({ enabled, roleArn, bucket, region }: S3Settings): Promise<void> {
  await apiFetch('/api/s3/settings', {
    method: 'PUT', headers: { ...json, 'X-Request-ID': crypto.randomUUID() },
    body: JSON.stringify({ enabled, roleArn, bucket, region }),
  })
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
  await apiFetch('/api/s3/backfill-retry', { method: 'POST', headers: { 'X-Request-ID': crypto.randomUUID() } })
}

export async function resyncS3Backfill(): Promise<void> {
  await apiFetch('/api/s3/resync', { method: 'POST', headers: { 'X-Request-ID': crypto.randomUUID() } })
}

async function currentEntry(date: string, allowHint = true) {
  const meta = await checkEntryMetadata(date, undefined, undefined, undefined, allowHint)
  if (meta === 'not-modified') throw new Error('Missing Drive metadata')
  return meta
}

function classifyBackup(file: { id: string; version?: string }, head: Awaited<ReturnType<typeof headObject>>) {
  if (!file.id || !file.version || !/^\d+$/.test(file.version)) return 'conflict'
  if (!head) return 'missing'
  if (head.fileId !== file.id || !head.version || !/^\d+$/.test(head.version)) return 'conflict'
  if (head.version === file.version) return 'synced'
  return isAtLeast(head.version, file.version) ? 'conflict' : 'stale'
}

// Revalidate the identity after each write. Only a confirmed deletion may
// remove a backup. A missing file during a scan could be the last surviving copy.
async function reconcile(creds: AssumedCredentials, { bucket, region }: Target, date: string, remove: boolean, deletedFileId?: string, backfill = false) {
  const key = entryKey(date)
  for (let attempt = 0; attempt < 3; attempt++) {
    creds.assertCurrent?.()
    const [meta, head] = await Promise.all([currentEntry(date, !backfill), headObject(creds, bucket, region, key)])
    creds.assertCurrent?.()
    if (!meta) {
      if (!remove) throw new S3Error(404, 'Missing Drive entry')
      if (!head) return
      // A delayed retry may now point at a different target or a newer file.
      if (!deletedFileId || head.fileId !== deletedFileId) return
      if (!head.etag) throw new Error('Missing ETag')
      creds.assertCurrent?.()
      if (await currentEntry(date)) continue
      await deleteObject(creds, bucket, region, key, head.etag)
      creds.assertCurrent?.()
      if (await currentEntry(date)) continue
      return
    }
    // Only compare versions within a single Drive file. No body is needed
    // for an unchanged entry. Conditional writes still guard both race paths.
    const state = classifyBackup(meta, head)
    if (state === 'conflict') throw new S3Error(409, 'Backup identity changed')
    if (state === 'synced') return
    const loaded = await getEntryByDate(date, undefined, meta.id)
    creds.assertCurrent?.()
    if (!loaded || loaded === 'not-modified' || !loaded.meta.version || loaded.meta.id !== meta.id || loaded.meta.version !== meta.version) continue
    await putObjectIfNewer(creds, bucket, region, key, loaded.entry.content, loaded.meta.version, undefined, {
      fileId: meta.id, repairOnly: true, expectExisting: !!head, initialHead: head ?? undefined,
    })
    creds.assertCurrent?.()
    const after = await currentEntry(date, !backfill)
    if (after?.id === meta.id && after.version === loaded.meta.version) return
  }
  throw new S3Error(409, 'Drive changed during backup')
}

async function transfer(date?: string, progress?: BackfillProgress, remove = false, fileId?: string): Promise<void> {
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
    if (data && (data.disabled || (!date && data.ok))) return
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
  try {
    guard()
    if (await resolveCurrentFolderId(undefined, true, true) !== data.folderId) throw new S3Error(409, 'Backup folder changed')
    const creds = await credentials(data.config, guard)
    await Promise.all(data.dates.map(async (day, i) => {
      try {
        await reconcile(creds, data.config, day, remove, fileId, !date)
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
}

export async function continueS3Backfill(progress: BackfillProgress): Promise<void> {
  await transfer(undefined, progress)
}

const activeSaves = new WeakMap<ReturnType<typeof getAccountSnapshot>, Map<string, Promise<void>>>()

export async function retryS3EntrySync(date: string, remove = false, fileId?: string): Promise<void> {
  // A date alone cannot authorize a deletion, even for callers outside the queue.
  if (remove && (typeof fileId !== 'string' || !fileId.trim())) return
  entryKey(date)
  if (remove) return transfer(date, undefined, true, fileId)
  // The editor may request a status retry while an upload is still running.
  // Join that upload, but never skip a queued edit with its own file identity.
  const account = getAccountSnapshot()
  let saves = activeSaves.get(account)
  if (!saves) activeSaves.set(account, saves = new Map())
  const active = saves.get(date)
  if (!fileId && active) return active
  const pending = transfer(date)
  saves.set(date, pending)
  try {
    await pending
  } finally {
    if (saves.get(date) === pending) saves.delete(date)
  }
}

function isTransientLookupError(error: unknown): boolean {
  if (error instanceof DriveHttpError) return true
  if (error instanceof S3Error && error.status >= 500) return true
  const reason = s3Failure(error)
  return reason === 'network' || reason === 'timeout' || reason === 'throttled'
}

const activeChecks = new WeakMap<ReturnType<typeof getAccountSnapshot>, Map<string, Promise<S3EntryStatusResult>>>()

export async function getS3EntryStatus(date: string, version: string, since: string, fileId?: string): Promise<S3EntryStatusResult> {
  const account = getAccountSnapshot()
  let checks = activeChecks.get(account)
  if (!checks) activeChecks.set(account, checks = new Map())
  const key = JSON.stringify([date, version, since, fileId])
  const active = checks.get(key)
  if (active) return active
  const pending = checkEntryStatus(date, version, since, fileId)
  checks.set(key, pending)
  try {
    return await pending
  } finally {
    checks.delete(key)
  }
}

async function checkEntryStatus(date: string, version: string, since: string, fileId?: string): Promise<S3EntryStatusResult> {
  const key = entryKey(date)
  const { assertCurrent } = accountRequest()
  const settings = await loadS3Settings()
  if (!settings?.enabled) return { status: 'disabled' }
  let driveError: unknown = null
  try {
    const creds = await credentials(settings, assertCurrent)
    const [head, meta] = await Promise.all([
      headObject(creds, settings.bucket, settings.region, key),
      currentEntry(date).catch(error => {
        driveError = error
        return null
      }),
    ])
    assertCurrent()
    if (driveError && (driveError instanceof TokenExpiredError || (driveError instanceof DOMException && driveError.name === 'AbortError'))) {
      throw driveError
    }
    if (!driveError) {
      if (!meta || (fileId !== undefined && fileId !== meta.id) || version !== meta.version) return { status: 'unverified' }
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
  return { status: since && Date.now() - Date.parse(since) < 20_000 ? 'pending' : 'unconfirmed' }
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
  const report: BackupCheck = {
    scope, checkedAt: 0, total: entries.size, synced: 0, missing: [], stale: [], conflicts: [],
    onlyS3: keys.filter(key => diaryName.test(key)).map(key => key.slice(6, 16)).filter(date => !entries.has(date)),
  }
  const rows = [...entries]
  for (let i = 0; i < rows.length; i += 6) {
    scope.assertCurrent()
    if (Date.now() + 30_000 >= creds.expiresAt) creds = await credentials(target, scope.assertCurrent)
    await Promise.all(rows.slice(i, i + 6).map(async ([date, file]) => {
      if (!file?.version || !/^\d+$/.test(file.version) || !file.id) {
        report.conflicts.push(date)
        return
      }
      const head = await headObject(creds, bucket, region, entryKey(date))
      const state = classifyBackup(file, head)
      if (state === 'synced') report.synced++
      else report[state === 'conflict' ? 'conflicts' : state].push(date)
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
  await verifyScope(report.scope)
  await apiFetch('/api/s3/resync', {
    method: 'POST', headers: { ...json, 'X-Request-ID': crypto.randomUUID() },
    body: JSON.stringify({ dates, expected: { bucket: target.bucket, region: target.region, roleArn: target.roleArn, folderId } }),
  })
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
