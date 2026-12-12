import type { Data, Env } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import { readBoundedJson } from '../../_shared/requestBody'
import type { PreferenceWriteInput } from '../../_shared/diaryWriter'

const DRIVE_ID = /^[\w-]{1,256}$/

// Coordinate writers using metadata only. No preference values or Google
// credentials are needed on this route.
export const onRequestPost: PagesFunction<Env, string, Data> = async ({ request, data, env }) => {
  const { session, sessionId } = data
  if (!session?.user_id) return jsonResponse({ error: 'Unauthorized' }, 401)
  const parsed = await readBoundedJson(request, 1024)
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return jsonResponse({ error: 'Invalid request' }, 400)
  }
  const body = parsed.value as Record<string, unknown>
  const { action, operationId, folderId, fileId } = body
  if (typeof operationId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(operationId)
    || typeof folderId !== 'string' || !DRIVE_ID.test(folderId)
    || Object.keys(body).length !== (action === 'reserve' ? 4 : 3)) {
    return jsonResponse({ error: 'Invalid metadata' }, 400)
  }
  const common = { sessionId, accountKey: session.user_id, vaultKey: session.vault_key, operationId, folderId }
  let input: PreferenceWriteInput
  if (action === 'acquire' || action === 'release') input = { ...common, action }
  else if (action === 'reserve' && typeof fileId === 'string' && DRIVE_ID.test(fileId)) {
    input = { ...common, action, fileId }
  } else return jsonResponse({ error: 'Invalid action' }, 400)

  try {
    const writer = env.S3_WORKFLOW_SERVICE ?? env.DIARY_WRITER?.getByName(session.user_id)
    if (writer) {
      const result = await writer.coordinatePreferenceWrite(input)
      return jsonResponse(result, result.status === 'ok' ? 200 : 409)
    }
  } catch { /* Keep uncommitted edits in the browser for retry. */ }
  return jsonResponse({ error: 'Preference writer unavailable' }, 503)
}
