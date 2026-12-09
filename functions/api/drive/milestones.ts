import type { Env, Data } from '../../_shared/session'
import { jsonResponse, saveSession } from '../../_shared/session'
import { DriveError, describeDriveError, ensureFolder, findJsonFiles, getJsonFileMeta } from '../../_shared/drive'
import { readBoundedJson } from '../../_shared/requestBody'

const FILE_NAME = 'milestones.json'
const LEGACY_FILE_NAME = 'anniversaries.json'

export const onRequestGet: PagesFunction<Env, string, Data> = async (context) => {
  const { accessToken, sessionId, session } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)

  const persistSession = () => {
    const saving = saveSession(sessionId, { ...session }, context.env).catch(() => {
      console.error('milestones.ts: Failed to persist milestones file id')
    })
    if (typeof context.waitUntil === 'function') context.waitUntil(saving)
  }

  try {
    const params = context.request ? new URL(context.request.url).searchParams : null
    if (params?.get('metadata') !== '1') {
      return jsonResponse({ error: 'Direct Google Drive milestone access is required; please reload the app.' }, 410)
    }

    const refresh = params.get('refresh') === '1'
    if (!refresh && session.milestones_file_id && session.folder_id) {
      return jsonResponse({ folderId: session.folder_id, fileId: session.milestones_file_id, isLegacy: false })
    }
    const folderId = await ensureFolder(accessToken, sessionId, session, context.env, { allowCached: !refresh })
    const found = await findJsonFiles(accessToken, folderId, [FILE_NAME, LEGACY_FILE_NAME])
    if (found[FILE_NAME] && session.milestones_file_id !== found[FILE_NAME]) {
      session.milestones_file_id = found[FILE_NAME]
      persistSession()
    } else if (!found[FILE_NAME] && session.milestones_file_id) {
      session.milestones_file_id = undefined
      persistSession()
    }
    return jsonResponse({
      folderId,
      fileId: found[FILE_NAME] ?? found[LEGACY_FILE_NAME] ?? null,
      isLegacy: !found[FILE_NAME] && Boolean(found[LEGACY_FILE_NAME]),
    })
  } catch {
    console.error('milestones.ts: GET failed')
    return jsonResponse({ error: 'Internal server error' }, 500)
  }
}

export const onRequestPut: PagesFunction<Env, string, Data> = async (context) => {
  if (!context.data.session) return jsonResponse({ error: 'Unauthorized' }, 401)
  return jsonResponse({ error: 'Direct Google Drive milestone writes are required; please reload the app.' }, 410)
}

export const onRequestPost: PagesFunction<Env, string, Data> = async (context) => {
  const { accessToken, sessionId, session } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)

  const parsed = await readBoundedJson(context.request, 2048)
  if (!parsed.ok) {
    return jsonResponse(
      { error: parsed.reason === 'too_large' ? 'Request too large' : 'Invalid JSON' },
      parsed.reason === 'too_large' ? 413 : 400,
    )
  }
  const value = parsed.value
  const fileId = value && typeof value === 'object' && !Array.isArray(value) && 'fileId' in value
    ? (value as { fileId?: unknown }).fileId
    : undefined
  if (typeof fileId !== 'string' || !/^[a-zA-Z0-9_-]{10,200}$/.test(fileId)) {
    return jsonResponse({ error: 'Invalid file ID' }, 400)
  }

  if (session.milestones_file_id !== fileId) {
    try {
      await getJsonFileMeta(accessToken, sessionId, session, context.env, fileId, FILE_NAME)
    } catch (e) {
      if (e instanceof DriveError) {
        if (e.status === 404) return jsonResponse({ error: 'Invalid file ID' }, 404)
        return jsonResponse({ error: describeDriveError(e) }, e.status)
      }
      console.error('milestones.ts: POST failed')
      return jsonResponse({ error: 'Internal server error' }, 500)
    }
    session.milestones_file_id = fileId
    const saving = saveSession(sessionId, { ...session }, context.env).catch(() => {
      console.error('milestones.ts: Failed to persist milestones file id')
    })
    if (typeof context.waitUntil === 'function') context.waitUntil(saving)
  }

  if (session.user_id && context.env.S3_WORKFLOW_SERVICE) {
    const notify = context.env.S3_WORKFLOW_SERVICE.notifySyncEvent({
      sessionId,
      accountKey: session.user_id,
      vaultKey: session.vault_key,
      accessToken,
      expiresAt: session.expires_at ?? 0,
      idToken: context.data.idToken,
      event: { type: 'MILESTONES_UPDATED' },
    }).catch(() => { console.warn('Milestone socket notification failed') })
    if (typeof context.waitUntil === 'function') context.waitUntil(notify)
    else await notify
  }

  return jsonResponse({ ok: true })
}
