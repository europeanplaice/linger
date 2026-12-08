import type { Env, Data } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import { findCurrentEntryMeta, findEntryMeta, getDiaryFileMeta, describeDriveError, DriveError } from '../../_shared/drive'
import { readBoundedText } from '../../_shared/requestBody'

const MAX_ENTRY_REQUEST_BYTES = 1_000_000

export const onRequestPost: PagesFunction<Env, string, Data> = async (context) => {
  const { accessToken, sessionId, session } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)

  const raw = await readBoundedText(context.request, MAX_ENTRY_REQUEST_BYTES)
  if (!raw.ok) {
    return jsonResponse(
      { error: raw.reason === 'too_large' ? 'Entry is too large' : 'Invalid JSON body' },
      raw.reason === 'too_large' ? 413 : 400,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw.text)
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return jsonResponse({ error: 'Invalid JSON body' }, 400)
  }
  const body = parsed as Record<string, unknown>
  const date = body.date
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return jsonResponse({ error: 'Invalid date' }, 400)
  }

  const action = body.action
  if (action === 'metadata') {
    try {
      const fileIdParam = typeof body.fileId === 'string' ? body.fileId : null
      const trustedFileId = fileIdParam && /^[a-zA-Z0-9_-]{10,200}$/.test(fileIdParam) ? fileIdParam : null

      let meta = null
      if (body.current === true) {
        meta = await findCurrentEntryMeta(accessToken, sessionId, session, context.env, date)
      } else if (trustedFileId) {
        try { meta = await getDiaryFileMeta(accessToken, sessionId, session, context.env, trustedFileId, date) } catch (e) {
          if (e instanceof DriveError && e.status === 404) return jsonResponse({ error: 'not_found' }, 404)
          throw e
        }
      } else {
        meta = await findEntryMeta(accessToken, sessionId, session, context.env, date)
      }
      if (!meta) return jsonResponse({ error: 'not_found' }, 404)

      const ifNoneMatch = context.request.headers.get('If-None-Match')
      if (ifNoneMatch && meta.version && ifNoneMatch === meta.version) {
        return new Response(null, { status: 304 })
      }
      return jsonResponse({ meta })
    } catch (e) {
      if (e instanceof DriveError) {
        if (e.status === 404) return jsonResponse({ error: 'not_found' }, 404)
        return jsonResponse({ error: describeDriveError(e) }, e.status)
      }
      return jsonResponse({ error: 'Internal error' }, 500)
    }
  }

  if (action !== undefined && action !== 'delete' && action !== 'save') {
    return jsonResponse({ error: 'Invalid action' }, 400)
  }

  const accountKey = session.user_id
  if (!accountKey) return jsonResponse({ error: 'Please sign in again' }, 401)
  const writer = context.env.S3_WORKFLOW_SERVICE
  if (!writer) return jsonResponse({ error: 'Diary writer temporarily unavailable' }, 503)

  if (action === 'delete') {
    if (body.fileId !== undefined && typeof body.fileId !== 'string') {
      return jsonResponse({ error: 'Invalid file ID' }, 400)
    }
    if (body.baseVersion !== undefined && body.baseVersion !== null && typeof body.baseVersion !== 'string') {
      return jsonResponse({ error: 'Invalid baseVersion' }, 400)
    }
    const fileId = typeof body.fileId === 'string'
      ? body.fileId
      : context.request.headers.get('X-Linger-File-Id') ?? undefined
    const baseVersion = typeof body.baseVersion === 'string'
      ? body.baseVersion
      : context.request.headers.get('If-Match') ?? undefined
    if (fileId !== undefined && !/^[a-zA-Z0-9_-]{1,200}$/.test(fileId)) {
      return jsonResponse({ error: 'Invalid file ID' }, 400)
    }
    if (baseVersion !== undefined && baseVersion.length > 64) {
      return jsonResponse({ error: 'Invalid baseVersion' }, 400)
    }
    try {
      return await writer.mutateDiaryEntry({
        sessionId,
        accountKey,
        vaultKey: session.vault_key,
        accessToken,
        expiresAt: session.expires_at ?? 0,
        idToken: context.data.idToken,
        date,
        method: 'DELETE',
        fileId,
        baseVersion,
      })
    } catch {
      return jsonResponse({ error: 'Diary writer temporarily unavailable' }, 503)
    }
  }

  const fileId = typeof body.fileId === 'string'
    ? body.fileId
    : context.request.headers.get('X-Linger-File-Id') ?? undefined
  const baseVersion = typeof body.baseVersion === 'string'
    ? body.baseVersion
    : context.request.headers.get('If-Match') ?? undefined

  try {
    return await writer.mutateDiaryEntry({
      sessionId,
      accountKey,
      vaultKey: session.vault_key,
      accessToken,
      expiresAt: session.expires_at ?? 0,
      idToken: context.data.idToken,
      date,
      method: 'POST',
      body: raw.text,
      fileId,
      baseVersion,
    })
  } catch {
    return jsonResponse({ error: 'Diary writer temporarily unavailable' }, 503)
  }
}
