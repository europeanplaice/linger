import type { Data, Env } from '../../_shared/session'
import { DriveError, ensureFolder, getDriveFolderSharing, inspectDriveFolder, listDriveFolders } from '../../_shared/drive'
import { jsonResponse } from '../../_shared/session'
import { readBoundedJson } from '../../_shared/requestBody'

function folderError(error: unknown): Response {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('FOLDER_READ_ONLY')) return jsonResponse({ error: 'Folder is read-only', code: 'read_only' }, 403)
  if (message.includes('FOLDER_EMPTY')) return jsonResponse({ error: 'Confirm using a folder with no visible diary entries', code: 'empty_folder' }, 422)
  if (message.includes('FOLDER_SHARING_CONFIRMATION')) return jsonResponse({ error: 'Confirm the current sharing status before using this folder', code: 'sharing_confirmation' }, 422)
  if (message.includes('FOLDER_AUTH_EXPIRED')) return jsonResponse({ error: 'Sign in again' }, 401)
  if (message.includes('FOLDER_PERMISSION_DENIED')) return jsonResponse({ error: 'Access denied', code: 'permission_denied' }, 403)
  if (message.includes('FOLDER_RATE_LIMITED')) return jsonResponse({ error: 'Too many Drive requests', code: 'rate_limited' }, 429)
  const status = error instanceof DriveError ? error.status
    : message.includes('in progress') || message.includes('backfill is already running') || message.includes('writer is busy') ? 409
      : message.includes('not available') || message.includes('FOLDER_UNAVAILABLE') ? 400 : 500
  const code = status === 409 ? 'busy' : status === 403 ? 'permission_denied'
    : status === 400 || status === 404 ? 'unavailable' : status === 429 ? 'rate_limited' : 'failed'
  return jsonResponse({ error: 'Could not access the diary folder', code }, status)
}

export const onRequestGet: PagesFunction<Env, string, Data> = async context => {
  const { accessToken, sessionId, session } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)
  try {
    const { searchParams } = new URL(context.request.url)
    if (searchParams.get('current') === '1') {
      const folderId = await ensureFolder(accessToken, sessionId, session, context.env, {
        allowCached: searchParams.get('refresh') !== '1',
      })
      return jsonResponse({ folderId })
    }
    if (searchParams.get('sharing') === '1') {
      return jsonResponse({ sharing: session.folder_id ? await getDriveFolderSharing(accessToken, session.folder_id) : null })
    }
    return jsonResponse({ folders: await listDriveFolders(accessToken), selectedFolderId: session.folder_id ?? null })
  } catch (error) {
    console.error('folders.ts: Failed to list Drive folders')
    return folderError(error)
  }
}

export const onRequestPost: PagesFunction<Env, string, Data> = async context => {
  const { accessToken, sessionId, session, idToken } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)
  const parsed = await readBoundedJson(context.request, 2048)
  if (!parsed.ok) {
    return jsonResponse(
      { error: parsed.reason === 'too_large' ? 'Folder selection request is too large' : 'Invalid JSON' },
      parsed.reason === 'too_large' ? 413 : 400,
    )
  }
  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return jsonResponse({ error: 'Invalid JSON' }, 400)
  }
  const body = parsed.value as Record<string, unknown>
  const action = body.action
  if (action !== undefined && action !== 'inspect' && action !== 'select') {
    return jsonResponse({ error: 'Invalid action', code: 'unavailable' }, 400)
  }
  if (typeof body.folderId !== 'string' || !body.folderId || body.folderId.length > 256) {
    return jsonResponse({ error: 'A Drive folder must be selected', code: 'unavailable' }, 400)
  }
  const folderId = body.folderId

  if (action === 'inspect') {
    try {
      return jsonResponse(await inspectDriveFolder(accessToken, folderId))
    } catch (error) {
      console.error('folders.ts: Failed to inspect Drive folder')
      return folderError(error)
    }
  }

  if ('allowEmpty' in body && body.allowEmpty !== undefined && typeof body.allowEmpty !== 'boolean') {
    return jsonResponse({ error: 'Invalid empty folder confirmation' }, 400)
  }
  const acknowledgeSharing = 'acknowledgeSharing' in body ? body.acknowledgeSharing : undefined
  if (acknowledgeSharing !== undefined && acknowledgeSharing !== 'shared' && acknowledgeSharing !== 'unknown') {
    return jsonResponse({ error: 'Invalid sharing confirmation' }, 400)
  }

  try {
    const accountKey = session.user_id
    const service = context.env.S3_WORKFLOW_SERVICE
    if (!accountKey || !service) return jsonResponse({ error: 'Folder recovery is temporarily unavailable' }, 503)
    const selectedFolderId = await service.selectDiaryFolder({
      sessionId, accountKey, vaultKey: session.vault_key,
      accessToken, expiresAt: session.expires_at ?? 0, idToken,
      folderId,
      allowEmpty: body.allowEmpty === true,
      ...(acknowledgeSharing ? { acknowledgeSharing } : {}),
    })
    return jsonResponse({ selectedFolderId })
  } catch (error) {
    console.error('folders.ts: Failed to select Drive folder')
    return folderError(error)
  }
}
