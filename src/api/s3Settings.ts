import type { BackfillProgress, S3Settings, S3EntryStatusResult } from '../types'
import { accountRequest, getAccountSnapshot } from '../lib/accountSession'
import { getIdToken } from '../lib/oauthCredentials'
import { apiFetch, checkEntryMetadata, getEntryByDate, listEntries, resolveCurrentFolderId, saveEntry, SaveConflictError, TokenExpiredError } from './driveEntries'
import {
  assumeRoleWithWebIdentity, deleteObject, describeError, getObjectContent, headObject, isAtLeast,
  listObjectKeys, putObject, putObjectIfNewer, type AssumedCredentials,
} from './s3Client'

export { TokenExpiredError }
export class S3TransferBusyError extends Error {}
export interface S3TestResult { ok: boolean; error?: string }
export interface S3PrecheckResult extends S3TestResult { collisions?: string[] }
export type S3RestoreResult = S3TestResult
type Target = Pick<S3Settings, 'roleArn' | 'bucket' | 'region'>
type Transfer = { id: string; dates: string[]; config: S3Settings; folderId: string }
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
  return { ok: false, error: error instanceof TypeError ? 'Check S3 CORS settings and network access' : describeError(error) }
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
  const dates = new Set(files.flatMap(file => /^diary-(\d{4}-\d{2}-\d{2})\.(?:txt|md)$/.exec(file.name)?.[1] ?? []))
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

async function currentEntry(date: string) {
  const meta = await checkEntryMetadata(date, undefined, undefined, undefined, true)
  if (meta === 'not-modified') throw new Error('Missing Drive metadata')
  return meta
}

// Revalidate the identity after each write. Only a confirmed deletion may
// remove a backup. A missing file during a scan could be the last surviving copy.
async function reconcile(creds: AssumedCredentials, { bucket, region }: Target, date: string, remove: boolean, deletedFileId?: string) {
  const key = entryKey(date)
  for (let attempt = 0; attempt < 3; attempt++) {
    creds.assertCurrent?.()
    const meta = await currentEntry(date)
    creds.assertCurrent?.()
    if (!meta) {
      if (!remove) throw new Error('Missing Drive entry')
      const head = await headObject(creds, bucket, region, key)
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
    const loaded = await getEntryByDate(date, undefined, meta.id)
    creds.assertCurrent?.()
    if (!loaded || loaded === 'not-modified' || !loaded.meta.version || loaded.meta.id !== meta.id) continue
    await putObjectIfNewer(creds, bucket, region, key, loaded.entry.content, loaded.meta.version, undefined, { fileId: meta.id })
    creds.assertCurrent?.()
    const after = await currentEntry(date)
    if (after?.id === meta.id && after.version === loaded.meta.version) return
  }
  throw new Error('Drive changed during backup')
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
  if (status === 409) throw new S3TransferBusyError('Another S3 transfer is in progress')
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
    if (Date.now() - started >= 90_000) throw new Error('S3 transfer expired')
  }
  let error: unknown
  const outcomes = data.dates.map(() => false)
  try {
    guard()
    if (await resolveCurrentFolderId(undefined, true, true) !== data.folderId) throw new Error('Backup folder changed')
    const creds = await credentials(data.config, guard)
    await Promise.all(data.dates.map(async (day, i) => {
      try {
        await reconcile(creds, data.config, day, remove, fileId)
        outcomes[i] = true
      } catch (reason) { error = reason }
    }))
  } catch (reason) { error = reason }
  assertCurrent()
  const result = await apiFetch<{ ok: boolean }>('/api/s3/finish', {
    method: 'POST', headers: json, body: JSON.stringify({ id: data.id, outcomes }),
  })
  if (!result.data?.ok) throw new Error('S3 transfer acknowledgement failed')
  if (error instanceof TokenExpiredError) throw error
  if (date && !outcomes[0]) throw new Error(failure(error).error)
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

export async function getS3EntryStatus(date: string, version: string, since: string): Promise<S3EntryStatusResult> {
  const key = entryKey(date)
  const { assertCurrent } = accountRequest()
  const settings = await loadS3Settings()
  if (!settings?.enabled) return { status: 'disabled' }
  try {
    const creds = await credentials(settings, assertCurrent)
    const [head, meta] = await Promise.all([headObject(creds, settings.bucket, settings.region, key), currentEntry(date)])
    assertCurrent()
    if (meta && head?.fileId === meta.id && head.version && isAtLeast(head.version, version)) return { status: 'synced' }
  } catch (error) { return { status: 'failed', error: failure(error).error } }
  const progress = settings.backfillProgress
  if (progress?.failed.includes(date)) return { status: 'failed', error: settings.lastSyncError }
  if (progress && !progress.finishedAt && progress.remaining?.includes(date)) return { status: 'backfilling' }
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
