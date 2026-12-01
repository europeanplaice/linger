import type { Env, Data } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import { getS3Settings, isValidS3Settings } from '../../_shared/s3Settings'
import { forwardS3Backup } from '../../_shared/s3BackupRequest'
import { readBoundedJson } from '../../_shared/requestBody'

export const onRequestGet: PagesFunction<Env, string, Data> = async (context) => {
  const { accessToken, sessionId, session } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)

  try {
    // An explicit settings load also recovers when a live invalidation was missed.
    session.s3_settings_negative_cache_at = undefined
    session.s3_status_negative_cache_at = undefined
    const settings = await getS3Settings(accessToken, sessionId, session, context.env)
    return jsonResponse(settings)
  } catch {
    console.error('s3/settings.ts: GET failed')
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const onRequestPut: PagesFunction<Env, string, Data> = async context => {
  if (!context.data.session) return jsonResponse({ error: 'Unauthorized' }, 401)
  const parsed = await readBoundedJson(context.request, 8 * 1024)
  if (!parsed.ok) {
    return jsonResponse(
      { error: parsed.reason === 'too_large' ? 'Request too large' : 'Invalid JSON' },
      parsed.reason === 'too_large' ? 413 : 400,
    )
  }
  const body = parsed.value
  if (!isValidS3Settings(body)) return jsonResponse({ error: 'Invalid S3 settings (check Role ARN / bucket / region format)' }, 400)
  const { enabled, roleArn, bucket, region } = body
  return forwardS3Backup(context, { kind: 'settings', config: { enabled, roleArn, bucket, region } })
}
