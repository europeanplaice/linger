import { isValidS3Settings } from '../../_shared/s3Settings'
import type { Env, Data } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import { forwardS3Backup } from '../../_shared/s3BackupRequest'
import { readBoundedJson } from '../../_shared/requestBody'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export const onRequestPost: PagesFunction<Env, string, Data> = async context => {
  let dates: string[] | undefined
  if (context.request?.body) {
    const parsed = await readBoundedJson(context.request, 256 * 1024)
    if (!parsed.ok) {
      return jsonResponse(
        { error: parsed.reason === 'too_large' ? 'Request too large' : 'Invalid JSON' },
        parsed.reason === 'too_large' ? 413 : 400,
      )
    }
    if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      return jsonResponse({ error: 'Invalid JSON' }, 400)
    }
    const rawDates = (parsed.value as Record<string, unknown>).dates
    if (rawDates !== undefined) {
      if (!Array.isArray(rawDates) || rawDates.length === 0 || !rawDates.every(d => typeof d === 'string' && DATE_RE.test(d))) {
        return jsonResponse({ error: 'Invalid dates' }, 400)
      }
      dates = [...new Set(rawDates)]
      const expected = (parsed.value as Record<string, unknown>).expected
      if (expected !== undefined) {
        const target = { ...(expected as object), enabled: true }
        const folderId = (expected as { folderId?: unknown } | null)?.folderId
        if (!isValidS3Settings(target) || typeof folderId !== 'string' || !folderId) {
          return jsonResponse({ error: 'Invalid backup destination' }, 400)
        }
        const { bucket, region, roleArn } = target
        return forwardS3Backup(context, { kind: 'start', dates, expected: { bucket, region, roleArn, folderId } })
      }
    }
  }
  return forwardS3Backup(context, dates ? { kind: 'start', dates } : { kind: 'start' })
}
