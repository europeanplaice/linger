import { isS3Failure, type S3Failure } from '../../_shared/s3'
import type { Env, Data } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import { forwardS3Backup } from '../../_shared/s3BackupRequest'
import { readBoundedJson } from '../../_shared/requestBody'

// Clients acknowledge dates by position. No path, content, or provider error
// can be supplied to the status writer.
export const onRequestPost: PagesFunction<Env, string, Data> = async context => {
  const parsed = await readBoundedJson(context.request, 512)
  const body = parsed.ok ? parsed.value as Record<string, unknown> : null
  if (!body || Object.keys(body).some(key => !['id', 'outcomes', 'reasons'].includes(key)) || typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.id)
    || !Array.isArray(body.outcomes) || !body.outcomes.length || body.outcomes.length > 6
    || !body.outcomes.every(value => typeof value === 'boolean')) {
    return jsonResponse({ error: 'Invalid transfer result' }, 400)
  }
  const { outcomes, reasons } = body
  if (reasons !== undefined && (!Array.isArray(reasons) || reasons.length !== outcomes.length ||
    !reasons.every((reason, i) => reason === null || (!outcomes[i] && isS3Failure(reason))))) {
    return jsonResponse({ error: 'Invalid transfer reasons' }, 400)
  }
  return forwardS3Backup(context, { kind: 'finish', id: body.id, outcomes, reasons: reasons as (S3Failure | null)[] | undefined })
}
