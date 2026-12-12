import type { Data, Env } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import type { DiaryUploadInput } from '../../_shared/diaryWriter'
import { DIARY_UPLOAD_URL, diaryUploadResponse } from '../../_shared/diaryWriter'
import { readBoundedJson } from '../../_shared/requestBody'

export const onRequestPost: PagesFunction<Env, string, Data> = async ({ request, data, env }) => {
  const { session, sessionId, accessToken, idToken } = data
  if (!session?.user_id) return jsonResponse({ error: 'Unauthorized' }, 401)
  const { DIARY_WRITER: writer, S3_WORKFLOW_SERVICE: service } = env
  if (!writer && !service) return jsonResponse({ error: 'Diary writer temporarily unavailable' }, 503)

  const parsed = await readBoundedJson(request, 2048)
  if (!parsed.ok) {
    return jsonResponse(
      { error: parsed.reason === 'too_large' ? 'Upload instructions are too large' : 'Invalid upload instructions' },
      parsed.reason === 'too_large' ? 413 : 400,
    )
  }
  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return jsonResponse({ error: 'Invalid upload instructions' }, 400)
  }
  const body = parsed.value as Record<string, unknown>

  const { date, action, bytes, operationId, fileId, baseVersion, force } = body
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return jsonResponse({ error: 'Invalid date' }, 400)
  }
  if (typeof operationId !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(operationId)) {
    return jsonResponse({ error: 'Invalid upload ID' }, 400)
  }
  const auth = { date, operationId, sessionId, accountKey: session.user_id,
    accessToken, idToken, expiresAt: session.expires_at ?? 0, vaultKey: session.vault_key }
  let input: DiaryUploadInput
  const fields = Object.keys(body)
  // Share the writer's per-account queue and pending upload checks. Only
  // the identity and reviewed version travel through Linger, never the text.
  if (action === 'trash' && fields.every(key => ['action', 'date', 'operationId', 'fileId', 'baseVersion'].includes(key))
    && typeof fileId === 'string' && /^[\w-]{10,200}$/.test(fileId)
    && typeof baseVersion === 'string' && /^\d{1,64}$/.test(baseVersion)) {
    const deletion = { ...auth, method: 'DELETE' as const, fileId, baseVersion }
    try {
      const response = service
        ? await service.mutateDiaryEntry(deletion)
        : await writer!.getByName(session.user_id).mutate(deletion)
      return response.status === 204 ? jsonResponse({ deleted: true }) : response
    } catch {
      return jsonResponse({ error: 'Diary writer temporarily unavailable' }, 503)
    }
  }
  if (action === 'complete' && fields.every(key => ['action', 'date', 'operationId'].includes(key))) {
    input = { ...auth, action }
  } else if (action === 'prepare' && typeof bytes === 'number' && Number.isInteger(bytes) && bytes >= 0 && bytes <= 1_000_000
    && fields.every(key => ['action', 'date', 'operationId', 'bytes', 'fileId', 'baseVersion', 'force'].includes(key))
    && (fileId === undefined || (typeof fileId === 'string' && /^[\w-]{10,200}$/.test(fileId)))
    && (baseVersion == null || (typeof baseVersion === 'string' && baseVersion.length <= 64))
    && (force === undefined || typeof force === 'boolean')) {
    input = { ...auth, action, bytes, fileId, baseVersion, force, origin: request.headers.get('Origin') ?? new URL(request.url).origin }
  } else {
    return jsonResponse({ error: 'Invalid upload instructions' }, 400)
  }
  try {
    if (writer) {
      return await writer.getByName(session.user_id).fetch(new Request(DIARY_UPLOAD_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      }))
    }
    return diaryUploadResponse(await service!.uploadDiaryEntry(input))
  } catch {
    if (action === 'prepare') console.warn('Diary upload prepare request failed')
    else console.warn('Diary upload complete request failed')
    return jsonResponse({ error: 'Diary writer temporarily unavailable' }, 503)
  }
}
