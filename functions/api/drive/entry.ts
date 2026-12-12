import type { Env, Data } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import { readBoundedText } from '../../_shared/requestBody'

const MAX_ENTRY_REQUEST_BYTES = 4 * 1024

export const onRequestPost: PagesFunction<Env, string, Data> = async (context) => {
  const { session } = context.data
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
  if (action === undefined || action === 'save') {
    return jsonResponse({ error: 'Direct Google Drive upload is required; please reload the app.' }, 410)
  }
  if (body.content !== undefined) {
    return jsonResponse({ error: 'Diary content is not accepted on this endpoint' }, 400)
  }
  if (action === 'metadata' || action === 'delete') {
    return jsonResponse({ error: 'Direct Google Drive access is required; please reload the app.' }, 410)
  }
  if (action !== 'deleted' && action !== 'file-hint') {
    return jsonResponse({ error: 'Invalid action' }, 400)
  }

  return jsonResponse({ error: 'Reload the app to use private coordination.' }, 410)
}
