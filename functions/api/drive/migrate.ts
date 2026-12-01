import type { Env, Data } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import { migrateMdToTxt } from '../../_shared/drive'
import { forwardS3Backup } from '../../_shared/s3BackupRequest'
import type { DiarySyncChange } from '../../../src/types'

async function notifyMigrationEvent(context: EventContext<Env, string, Data>, event: DiarySyncChange): Promise<void> {
  const { session } = context.data
  if (!session?.user_id || !context.env.DIARY_WRITER) return
  try {
    await context.env.DIARY_WRITER.getByName(session.user_id).notifySyncEvent(event)
  } catch {
    // Best-effort notification
  }
}

const MIGRATION_REFRESH_MS = 5 * 60_000

// One-time migration endpoint: renames legacy `.md` diary files to `.txt`.
// Idempotent and safe to call repeatedly; returns the number of files renamed.
export const onRequestPost: PagesFunction<Env, string, Data> = async (context) => {
  const { accessToken, sessionId, session } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)

  const operationId = crypto.randomUUID()
  const markActive = () => notifyMigrationEvent(context, { type: 'BULK_OPERATION_STARTED', kind: 'migrate', operationId })
  await markActive()
  let refreshAt = Date.now() + MIGRATION_REFRESH_MS

  let migratedDates: string[] = []
  try {
    migratedDates = await migrateMdToTxt(accessToken, sessionId, session, context.env, () => {
      const now = Date.now()
      if (now < refreshAt) return
      refreshAt = now + MIGRATION_REFRESH_MS
      return markActive()
    })
  } catch {
    console.error('migrate.ts: Failed to migrate entries')
    return jsonResponse({ error: 'Internal error' }, 500)
  } finally {
    const finishNotify = notifyMigrationEvent(context, {
      type: 'BULK_OPERATION_FINISHED',
      kind: 'migrate',
      operationId,
      count: migratedDates.length,
    })
    if (typeof context.waitUntil === 'function') context.waitUntil(finishNotify)
    else await finishNotify
  }

  // The rename bumps each file's Drive version (see migrateMdToTxt), which strands
  // any prior S3 mirror of these dates on a now-stale stamped version — the badge
  // would report "pending" forever with nothing left to make it progress. Re-mirror
  // just these dates so their S3 status catches back up, mirroring backfill-retry.ts.
  // Kept in its own try/catch, separate from the rename above: the rename already
  // succeeded and must still be reported as such even if this best-effort follow-up
  // fails (e.g. a transient Drive read) — same "never throws" convention as
  // mirrorEntrySave/backfillAllEntries elsewhere in s3Settings.ts.
  let s3Resyncing = false
  if (migratedDates.length > 0) {
    try {
      // Skip if a chunked run (initial backfill, a resync, a failed-entries retry) is
      // already driving backfillProgress — this scoped run shares the same total/done/
      // remaining/finishedAt bookkeeping. The account coordinator checks and
      // reserves the run together, so another tab cannot pass the same guard.
      const response = await forwardS3Backup(context, { kind: 'start', dates: migratedDates })
      s3Resyncing = response.ok
    } catch {
      console.error('migrate.ts: Failed to start S3 re-mirror for migrated entries')
    }
  }

  // s3Resyncing tells the client to start its backfill-progress polling loop (see
  // useS3Backfill's startBackfill) — otherwise, once this chunked re-mirror exceeds
  // its 20-entry chunk, nothing would ever drive it to completion (backfill-continue
  // is only polled while that loop is active).
  return jsonResponse({ migrated: migratedDates.length, s3Resyncing })
}
