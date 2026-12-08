import type { BackfillProgress, S3Settings, S3EntryStatusResult } from '../types'
import { apiFetch, TokenExpiredError } from './driveEntries'

export { TokenExpiredError }

export interface S3TestResult {
  ok: boolean
  error?: string
}

export async function loadS3Settings(): Promise<S3Settings | null> {
  const { data } = await apiFetch<S3Settings | null>('/api/s3/settings')
  return data
}

export async function saveS3Settings(settings: S3Settings): Promise<void> {
  await apiFetch('/api/s3/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Request-ID': crypto.randomUUID() },
    body: JSON.stringify(settings),
  })
}

export async function testS3Settings(settings: Pick<S3Settings, 'roleArn' | 'bucket' | 'region'>): Promise<S3TestResult> {
  const { data } = await apiFetch<S3TestResult>('/api/s3/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  })
  return data
}

export interface S3PrecheckResult {
  ok: boolean
  collisions?: string[]
  error?: string
}

// Checks, before a first-time enable, whether the bucket already has diary-dated
// objects that the initial backfill would silently overwrite.
export async function precheckS3Settings(settings: Pick<S3Settings, 'roleArn' | 'bucket' | 'region'>): Promise<S3PrecheckResult> {
  const { data } = await apiFetch<S3PrecheckResult>('/api/s3/precheck', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  })
  return data
}

// Re-runs the initial backfill for just the entries it failed on last time.
export async function retryS3Backfill(): Promise<void> {
  await apiFetch('/api/s3/backfill-retry', { method: 'POST', headers: { 'X-Request-ID': crypto.randomUUID() } })
}

export async function continueS3Backfill(progress: BackfillProgress): Promise<void> {
  await apiFetch('/api/s3/backfill-continue', progress.updatedAt
    ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ done: progress.done, updatedAt: progress.updatedAt }),
      }
    : { method: 'POST' })
}

// Re-mirrors every entry against S3, not just previously-failed ones — catches
// individual per-save mirror misses that never made it into a failed list.
export async function resyncS3Backfill(): Promise<void> {
  await apiFetch('/api/s3/resync', { method: 'POST', headers: { 'X-Request-ID': crypto.randomUUID() } })
}

// Checked after a Drive save to learn whether the S3 mirror has caught up to
// `version` yet. `since` scopes stale sync errors out (see the endpoint).
export async function getS3EntryStatus(date: string, version: string, since: string): Promise<S3EntryStatusResult> {
  const { data } = await apiFetch<S3EntryStatusResult>('/api/s3/entry-status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date, version, since }),
  })
  return data
}

// Re-mirrors just one date — the retry action on an entry's sync badge once its
// status comes back 'unconfirmed' (nothing else is going to attempt this date on
// its own). Awaited server-side (unlike backfill-retry/resync above), so it
// resolves once the retry has actually landed rather than leaving the caller to
// poll for it.
export async function retryS3EntrySync(date: string): Promise<void> {
  const { data, status } = await apiFetch<{ ok: boolean; error?: string }>('/api/s3/entry-resync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date }),
  }, [502])
  if (status === 502) throw new Error(data.error ?? 'S3 backup retry failed')
}

export interface S3RestoreResult {
  ok: boolean
  error?: string
}

// Dates that exist in the S3 bucket but not in Drive — the entries that can be
// recreated from backup. Empty when the backup is fully in sync with Drive.
export async function listS3RestoreCandidates(): Promise<string[]> {
  const { data } = await apiFetch<{ dates?: string[] }>('/api/s3/restore')
  return data?.dates ?? []
}

// Recreates one entry in Drive from its S3 backup (see /api/s3/restore). The
// expected error statuses (400/404/409) carry a human-readable `error` in the
// body that's more useful than the generic thrown DriveHttpError.
export async function restoreS3Entry(date: string): Promise<S3RestoreResult> {
  const { data } = await apiFetch<S3RestoreResult>(`/api/s3/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date }),
  }, [400, 404, 409])
  return data ?? { ok: false, error: 'Restore failed' }
}
