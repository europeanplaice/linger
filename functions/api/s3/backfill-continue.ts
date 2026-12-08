import type { Env, Data } from '../../_shared/session'
import { forwardS3Backup } from '../../_shared/s3BackupRequest'
import { jsonResponse } from '../../_shared/session'
import { readBoundedJson } from '../../_shared/requestBody'

export const onRequestPost: PagesFunction<Env, string, Data> = async context => {
  if (!context.data?.session) return jsonResponse({ error: 'Unauthorized' }, 401)

  let checkpoint: { done: number; updatedAt: string } | undefined
  if (context.request.body) {
    const parsed = await readBoundedJson(context.request, 1024)
    if (!parsed.ok) {
      return jsonResponse(
        { error: parsed.reason === 'too_large' ? 'Request too large' : 'Invalid JSON' },
        parsed.reason === 'too_large' ? 413 : 400,
      )
    }
    if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      return jsonResponse({ error: 'Invalid JSON' }, 400)
    }
    const body = parsed.value as Record<string, unknown>
    const done = typeof body.done === 'number' && Number.isSafeInteger(body.done) && body.done >= 0
      ? body.done
      : typeof body.done === 'string' && /^\d{1,12}$/.test(body.done)
        ? Number(body.done)
        : undefined
    const updatedAt = typeof body.updatedAt === 'string' && body.updatedAt.length > 0 && body.updatedAt.length <= 32
      ? body.updatedAt
      : undefined
    if (done !== undefined && updatedAt) {
      checkpoint = { done, updatedAt }
    }
  }
  return forwardS3Backup(context, { kind: 'continue', ...(checkpoint ? { checkpoint } : {}) })
}
