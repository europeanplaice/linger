import type { Data, Env } from '../../_shared/session'
import { DriveError } from '../../_shared/drive'
import { jsonResponse } from '../../_shared/session'
import { readBoundedJson } from '../../_shared/requestBody'

const FOLDER_ID_RE = /^[a-zA-Z0-9_-]{1,256}$/

function folderError(error: unknown): Response {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('FOLDER_UNAVAILABLE')) return jsonResponse({ error: 'Could not access the diary folder', code: 'unavailable' }, 400)
  const status = error instanceof DriveError ? error.status
    : message.includes('in progress') || message.includes('backfill is already running') || message.includes('writer is busy') ? 409
      : message.includes('not available') ? 400 : 500
  const code = status === 409 ? 'busy' : status === 400 || status === 404 ? 'unavailable' : 'failed'
  return jsonResponse({ error: 'Could not access the diary folder', code }, status)
}

export const onRequestGet: PagesFunction<Env, string, Data> = async context => {
  const { sessionId, session } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)
  const { searchParams } = new URL(context.request.url)
  if (searchParams.get('current') !== '1') {
    return jsonResponse({ error: 'Direct Google Drive folder access is required; please reload the app.' }, 410)
  }

  const accountKey = session.user_id
  if (!accountKey) return jsonResponse({ error: 'Please sign in again' }, 401)
  try {
    const auth = { sessionId, accountKey, vaultKey: session.vault_key }
    if (context.env.S3_WORKFLOW_SERVICE) {
      return jsonResponse({ folderId: await context.env.S3_WORKFLOW_SERVICE.getDiaryFolderId(auth) })
    }
    if (context.env.DIARY_WRITER) {
      return jsonResponse({ folderId: await context.env.DIARY_WRITER.getByName(accountKey).getFolderId(auth) })
    }
    return jsonResponse({ folderId: session.folder_id ?? null })
  } catch (error) {
    console.error('folders.ts: Failed to read diary folder pointer')
    return folderError(error)
  }
}

export const onRequestPost: PagesFunction<Env, string, Data> = async context => {
  const { sessionId, session } = context.data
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
  if (action === 'inspect') {
    return jsonResponse({ error: 'Direct Google Drive folder inspection is required; please reload the app.' }, 410)
  }
  if (action !== undefined && action !== 'select' && action !== 'claim' && action !== 'invalidate') {
    return jsonResponse({ error: 'Invalid action', code: 'unavailable' }, 400)
  }

  const accountKey = session.user_id
  if (!accountKey) return jsonResponse({ error: 'Please sign in again' }, 401)
  const service = context.env.S3_WORKFLOW_SERVICE
  const writer = context.env.DIARY_WRITER
  if (!service && !writer) return jsonResponse({ error: 'Folder recovery is temporarily unavailable' }, 503)

  const auth = { sessionId, accountKey, vaultKey: session.vault_key }

  if (action === 'invalidate') {
    const expectedFolderId = body.folderId
    if (expectedFolderId !== undefined && (typeof expectedFolderId !== 'string' || !FOLDER_ID_RE.test(expectedFolderId))) {
      return jsonResponse({ error: 'Invalid folder ID', code: 'unavailable' }, 400)
    }
    try {
      const folderId = service
        ? await service.invalidateDiaryFolder({ ...auth, ...(expectedFolderId ? { expectedFolderId } : {}) })
        : await writer!.getByName(accountKey).invalidateFolder({ ...auth, ...(expectedFolderId ? { expectedFolderId } : {}) })
      return jsonResponse({ folderId })
    } catch (error) {
      console.error('folders.ts: Failed to invalidate Drive folder pointer')
      return folderError(error)
    }
  }

  if (typeof body.folderId !== 'string' || !FOLDER_ID_RE.test(body.folderId)) {
    return jsonResponse({ error: 'A Drive folder must be selected', code: 'unavailable' }, 400)
  }
  const folderId = body.folderId

  if (action === 'claim') {
    try {
      const claimed = service
        ? await service.claimDiaryFolder({ ...auth, folderId })
        : await writer!.getByName(accountKey).claimFolder({ ...auth, folderId })
      return jsonResponse({ folderId: claimed })
    } catch (error) {
      console.error('folders.ts: Failed to claim Drive folder pointer')
      return folderError(error)
    }
  }

  try {
    const selectedFolderId = service
      ? await service.selectDiaryFolder({ ...auth, folderId })
      : await writer!.getByName(accountKey).selectFolder({ ...auth, folderId })
    return jsonResponse({ selectedFolderId })
  } catch (error) {
    console.error('folders.ts: Failed to select Drive folder')
    return folderError(error)
  }
}
