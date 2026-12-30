import { sealVaultValue } from './vaultCrypto'
import { durableSessionHandle } from './authStore'
import { isS3Failure, type S3Failure } from './s3'
import type { Env, SessionData } from './session'
import { jsonResponse, saveSession } from './session'
import { ensureFolder, listEntries, writeJsonFile } from './drive'
import {
  DIARY_FILENAME_RE, S3_SETTINGS_FILE_NAME, finishBackfill, isBackfillRunActive,
  isValidS3Settings, loadS3SettingsRecord, recordBrowserResult,
  writeBackfillProgress, type S3SettingsRecord, type S3Destination,
} from './s3Settings'
import type { S3BackupOperation } from './s3Workflow'
import type { DiarySyncChange } from '../../src/types'

async function emitDiaryEvent(env: Env, session: SessionData, event: DiarySyncChange, sourceSessionId?: string): Promise<void> {
  const { user_id: userId, vault_key: key } = session
  if (!userId || !env.DIARY_WRITER) return
  try {
    const writer = env.DIARY_WRITER.getByName(userId)
    const handle = sourceSessionId && await durableSessionHandle(sourceSessionId, env)
    if (event.type === 'S3_SETTINGS_UPDATED') await writer.notifySyncEvent(event, handle)
    else if (key) {
      const payload = await sealVaultValue(key, userId, 'backup-event', event)
      await writer.notifySyncEvent({ type: 'SEALED_BACKUP', payload }, handle)
    }
  } catch {
    // Best-effort notification; never fail the backup operation.
  }
}

function backfillProgressEvent(record: S3SettingsRecord): DiarySyncChange {
  const bp = record.status.backfillProgress
  return {
    type: 'S3_BACKFILL_PROGRESS',
    progress: bp ? {
      total: bp.total,
      done: bp.done,
      failed: [...bp.failed],
      reasons: bp.reasons,
      ...(bp.finishedAt ? { finishedAt: bp.finishedAt } : {}),
      ...(bp.updatedAt ? { updatedAt: bp.updatedAt } : {}),
    } : null,
    lastSyncError: record.status.lastSyncError ?? null,
    lastSyncErrorAt: record.status.lastSyncErrorAt ?? null,
  }
}

async function beginBackfill(token: string, sessionId: string, session: SessionData, env: Env, record: S3SettingsRecord, dates?: string[], repairTarget?: S3Destination): Promise<void> {
  const scope = dates ?? (await listEntries(token, sessionId, session, env))
    .flatMap(meta => { const date = meta.name.match(DIARY_FILENAME_RE)?.[1]; return date ? [date] : [] })
  const remaining = [...new Set(scope)]
  // Scoped repairs must not dismiss unrelated failures. Carry those dates
  // forward as already attempted, never add them to the upload queue.
  const failed: string[] = []
  const reasons: Record<string, S3Failure> = {}
  if (repairTarget) {
    const selected = new Set(remaining)
    const { backfillProgress, lastSyncError, lastSyncErrorDate } = record.status
    for (const date of backfillProgress?.failed ?? []) {
      if (selected.has(date)) continue
      failed.push(date)
      const reason = backfillProgress?.reasons?.[date]
      if (isS3Failure(reason)) reasons[date] = reason
    }
    if (lastSyncError && lastSyncErrorDate && !selected.has(lastSyncErrorDate) && !failed.includes(lastSyncErrorDate)) {
      failed.push(lastSyncErrorDate)
      if (isS3Failure(lastSyncError)) reasons[lastSyncErrorDate] = lastSyncError
    }
  }
  const uniqueFailed = [...new Set(failed)]
  await writeBackfillProgress(token, record, {
    total: remaining.length + uniqueFailed.length, done: uniqueFailed.length, failed: uniqueFailed, remaining,
    ...(repairTarget ? { repairTarget, reasons } : {}),
  })
  if (!remaining.length) {
    await finishBackfill(token, record, uniqueFailed.length, uniqueFailed, 'Backfill', reasons, repairTarget)
  }
}

// Bind acknowledgements to the exact target and chunk reserved by this account.
// The coordinator stores only the encrypted lease, never a token or diary text.
export interface BrowserTransfer {
  id: string
  expiresAt: number
  folderId: string
  config: S3SettingsRecord['config']
  dates: string[]
  checkpoint?: { done: number; updatedAt?: string }
}

export interface TransferStore {
  read(): Promise<BrowserTransfer | null>
  write(value: BrowserTransfer | null): Promise<void>
}

export async function executeS3Backup(token: string, sessionId: string, session: SessionData, env: Env, operation: S3BackupOperation, store: TransferStore): Promise<Response> {
  const lease = await store.read()
  const active = lease && lease.expiresAt > Date.now()
  if (operation.kind === 'finish') {
    if (!active || operation.id !== lease.id || operation.outcomes.length !== lease.dates.length) {
      return jsonResponse({ error: 'Stale S3 transfer' }, 409)
    }
  } else if (active) {
    return jsonResponse({ error: 'Another browser is syncing' }, 409)
  }
  if (operation.kind === 'start' && operation.dates?.some(date => !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
    return jsonResponse({ error: 'Invalid date' }, 400)
  }
  // A different device may have enabled backup or created progress since this
  // session's last request. Negative caches cannot authorize a mutation.
  session.s3_settings_negative_cache_at = undefined
  session.s3_status_negative_cache_at = undefined
  const record = await loadS3SettingsRecord(token, sessionId, session, env)
  if (operation.kind === 'settings') {
    if (!isValidS3Settings(operation.config)) return jsonResponse({ error: 'Invalid S3 settings' }, 400)
    const { enabled, roleArn, bucket, region } = operation.config
    const config = { enabled, roleArn, bucket, region }
    const targetChanged = !!record && (record.config.bucket !== bucket || record.config.region !== region || record.config.roleArn !== roleArn)
    if (isBackfillRunActive(record?.status.backfillProgress) && (targetChanged || !enabled)) {
      return jsonResponse({ error: 'Wait for the active backup run to finish before changing its target or disabling backup' }, 409)
    }
    const needsBackfill = enabled && (!record?.config.enabled || targetChanged)
    const folderId = record?.folderId ?? await ensureFolder(token, sessionId, session, env)
    const nextRecord: S3SettingsRecord = { config, status: record?.status ?? {}, folderId, configFileId: record?.configFileId ?? '', statusFileId: record?.statusFileId ?? null }
    // Reserve and checkpoint the scope before enabling/changing the target. A
    // failed progress write must not leave backup enabled with no resumable run.
    if (needsBackfill) await beginBackfill(token, sessionId, session, env, nextRecord)
    const meta = await writeJsonFile(token, folderId, S3_SETTINGS_FILE_NAME, config, record?.configFileId)
    session.s3_settings_file_id = meta.id
    session.s3_settings_negative_cache_at = undefined
    if (nextRecord.statusFileId) {
      session.s3_status_file_id = nextRecord.statusFileId
      session.s3_status_negative_cache_at = undefined
    }
    await saveSession(sessionId, session, env)
    // Preserve failures and an unfinished run on a plain settings save.
    await emitDiaryEvent(env, session, { type: 'S3_SETTINGS_UPDATED' }, sessionId)
    if (needsBackfill) await emitDiaryEvent(env, session, backfillProgressEvent(nextRecord))
    return jsonResponse(meta)
  }
  if (!record) {
    if (operation.kind === 'reconcile') return jsonResponse({ disabled: true })
    return jsonResponse({ error: 'S3 backup is not configured' }, 400)
  }
  if (!record.config.enabled) {
    if (operation.kind === 'reconcile') return jsonResponse({ disabled: true })
    return jsonResponse({ error: 'S3 backup is not enabled' }, 400)
  }
  const progress = record.status.backfillProgress
  const expected = operation.kind === 'start' ? operation.expected : progress?.repairTarget
  if (expected && operation.kind !== 'reconcile' && (expected.folderId !== record.folderId ||
      expected.bucket !== record.config.bucket || expected.region !== record.config.region || expected.roleArn !== record.config.roleArn)) {
    return jsonResponse({ error: 'Backup destination changed' }, 409)
  }
  if (operation.kind === 'finish') {
    if (!lease || lease.folderId !== record.folderId || lease.config.bucket !== record.config.bucket ||
        lease.config.roleArn !== record.config.roleArn || lease.config.region !== record.config.region) {
      return jsonResponse({ error: 'S3 target changed' }, 409)
    }
    if (lease.checkpoint) {
      if (!progress?.remaining || progress.finishedAt || progress.done !== lease.checkpoint.done ||
          progress.updatedAt !== lease.checkpoint.updatedAt || lease.dates.some((d, i) => progress.remaining?.[i] !== d)) {
        return jsonResponse({ error: 'S3 progress changed' }, 409)
      }
      const remaining = progress.remaining.slice(lease.dates.length)
      const failed = [...new Set([...progress.failed, ...lease.dates.filter((_, i) => !operation.outcomes[i])])]
      const reasons = { ...progress.reasons }
      operation.reasons?.forEach((reason, i) => {
        if (reason) reasons[lease.dates[i]] = reason
      })
      if (!remaining.length) await finishBackfill(token, record, progress.total, failed, 'Backfill', reasons, progress.repairTarget)
      else await writeBackfillProgress(token, record, { ...progress, remaining, failed, reasons, done: progress.done + lease.dates.length })
      await emitDiaryEvent(env, session, backfillProgressEvent(record))
    } else {
      const date = lease.dates[0]
      const previousStatus = record.status
      await recordBrowserResult(token, record, date, operation.outcomes[0], operation.reasons?.[0])
      if (record.status !== previousStatus) await emitDiaryEvent(env, session, backfillProgressEvent(record))
      await emitDiaryEvent(env, session, { type: 'S3_STATUS_UPDATED', date }, sessionId)
    }
    await store.write(null)
    return jsonResponse({ ok: true })
  }
  const reserve = async (dates: string[], checkpoint?: BrowserTransfer['checkpoint']) => {
    if (dates.some(date => !/^\d{4}-\d{2}-\d{2}$/.test(date))) return jsonResponse({ error: 'Invalid backup date' }, 400)
    const transfer = { repairOnly: !!(checkpoint && progress?.repairTarget), id: crypto.randomUUID(), config: record.config, folderId: record.folderId, dates, expiresAt: Date.now() + 120_000, checkpoint }
    await store.write(transfer)
    return jsonResponse(transfer)
  }
  if (operation.kind === 'reconcile') return reserve([operation.date])
  if (operation.kind === 'continue') {
    if (!progress || progress.finishedAt) return jsonResponse({ ok: true, done: true })
    if (operation.checkpoint && (progress.done !== operation.checkpoint.done || progress.updatedAt !== operation.checkpoint.updatedAt)) {
      return jsonResponse({ ok: true })
    }
    // Old progress without a resumable scope is unsafe. Rebuild from Drive rather
    // than declaring unseen entries complete.
    if (!progress.remaining && progress.repairTarget) return jsonResponse({ error: 'Incomplete repair scope' }, 409)
    if (!progress.remaining) {
      await beginBackfill(token, sessionId, session, env, record)
    } else if (!progress.remaining.length) {
      await finishBackfill(token, record, progress.total, progress.failed, 'Backfill', progress.reasons, progress.repairTarget)
    } else {
      return reserve(progress.remaining.slice(0, 6), { done: progress.done, updatedAt: progress.updatedAt })
    }
    await emitDiaryEvent(env, session, backfillProgressEvent(record))
    return jsonResponse({ ok: true, remaining: record.status.backfillProgress?.remaining?.length ?? 0 })
  }
  if (isBackfillRunActive(progress)) return jsonResponse({ error: 'A backfill is already running' }, 409)
  if (operation.kind === 'retry') {
    const failed = progress?.failed ?? []
    if (!failed.length) return jsonResponse({ error: 'No failed entries to retry' }, 400)
    await beginBackfill(token, sessionId, session, env, record, failed, progress?.repairTarget)
    await emitDiaryEvent(env, session, backfillProgressEvent(record))
    return jsonResponse({ ok: true, retrying: failed.length })
  }
  await beginBackfill(token, sessionId, session, env, record, operation.dates, expected)
  await emitDiaryEvent(env, session, backfillProgressEvent(record))
  return jsonResponse({ ok: true })
}
