import type { Env, Data } from '../../_shared/session'
import { forwardS3Backup } from '../../_shared/s3BackupRequest'
import { jsonResponse } from '../../_shared/session'
import { readBoundedJson } from '../../_shared/requestBody'

export const onRequestPost: PagesFunction<Env, string, Data> = async context => {
  if (!context.data?.session) return jsonResponse({ error: 'Unauthorized' }, 401)

  const parsed = await readBoundedJson(context.request, 4 * 1024)
  if (!parsed.ok) {
    return jsonResponse(
      { error: parsed.reason === 'too_large' ? 'Request too large' : 'Invalid JSON' },
      parsed.reason === 'too_large' ? 413 : 400,
    )
  }
  const body = parsed.value
  const date = typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>).date
    : undefined
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return jsonResponse({ error: 'Invalid date' }, 400)
  }
  return forwardS3Backup(context, { kind: 'reconcile', date })
}
