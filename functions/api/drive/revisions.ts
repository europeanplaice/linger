import type { Env, Data } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import { listRevisions, getRevisionContent, getDiaryFileMeta, describeDriveError, DriveError } from '../../_shared/drive'
import { readBoundedJson } from '../../_shared/requestBody'

export const onRequestPost: PagesFunction<Env, string, Data> = async (context) => {
  const { accessToken, sessionId, session } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)

  const parsed = await readBoundedJson(context.request, 4 * 1024)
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

  const fileId = body.fileId
  if (typeof fileId !== 'string' || !/^[a-zA-Z0-9_-]{10,200}$/.test(fileId)) {
    return jsonResponse({ error: 'Invalid file ID' }, 400)
  }

  const revisionId = body.revisionId
  if (revisionId === undefined) {
    try {
      const [metaResult, revisionsResult] = await Promise.allSettled([
        getDiaryFileMeta(accessToken, sessionId, session, context.env, fileId),
        listRevisions(accessToken, fileId),
      ])
      if (metaResult.status === 'rejected') throw metaResult.reason
      if (revisionsResult.status === 'rejected') throw revisionsResult.reason
      return jsonResponse(revisionsResult.value)
    } catch (e) {
      if (e instanceof DriveError) return jsonResponse({ error: describeDriveError(e) }, e.status)
      return jsonResponse({ error: 'Internal error' }, 500)
    }
  }

  if (typeof revisionId !== 'string' || !/^[a-zA-Z0-9_-]{1,}$/.test(revisionId)) {
    return jsonResponse({ error: 'Invalid revision ID' }, 400)
  }

  try {
    await getDiaryFileMeta(accessToken, sessionId, session, context.env, fileId)
    if (body.metadata === true) return jsonResponse({ ok: true })
    const entry = await getRevisionContent(accessToken, fileId, revisionId)
    return jsonResponse(entry)
  } catch (e) {
    if (e instanceof DriveError) return jsonResponse({ error: describeDriveError(e) }, e.status)
    return jsonResponse({ error: 'Internal error' }, 500)
  }
}
