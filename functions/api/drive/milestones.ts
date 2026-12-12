import { durableSessionHandle } from '../../_shared/authStore'
import type { Env, Data } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import { readBoundedJson } from '../../_shared/requestBody'

export const onRequestGet: PagesFunction<Env, string, Data> = async (context) => {
  if (!context.data.session) return jsonResponse({ error: 'Unauthorized' }, 401)
  return jsonResponse({ error: 'Direct Google Drive milestone access is required; please reload the app.' }, 410)
}

export const onRequestPut: PagesFunction<Env, string, Data> = async (context) => {
  if (!context.data.session) return jsonResponse({ error: 'Unauthorized' }, 401)
  return jsonResponse({ error: 'Direct Google Drive milestone writes are required; please reload the app.' }, 410)
}

export const onRequestPost: PagesFunction<Env, string, Data> = async (context) => {
  const { sessionId, session } = context.data
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)

  if (context.request.body) {
    const parsed = await readBoundedJson(context.request, 2048)
    if (!parsed.ok) {
      return jsonResponse(
        { error: parsed.reason === 'too_large' ? 'Request too large' : 'Invalid JSON' },
        parsed.reason === 'too_large' ? 413 : 400,
      )
    }
    if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      return jsonResponse({ error: 'Invalid JSON' }, 400)
    }
  }

  if (session.user_id && context.env.S3_WORKFLOW_SERVICE) {
    const notify = context.env.S3_WORKFLOW_SERVICE.notifySyncEvent({
      sessionId,
      accountKey: session.user_id,
      vaultKey: session.vault_key,
      event: { type: 'MILESTONES_UPDATED' },
    }).catch(() => { console.warn('Milestone socket notification failed') })
    if (typeof context.waitUntil === 'function') context.waitUntil(notify)
    else await notify
  } else if (session.user_id && context.env.DIARY_WRITER) {
    const notify = context.env.DIARY_WRITER.getByName(session.user_id)
      .notifySyncEvent({ type: 'MILESTONES_UPDATED' }, await durableSessionHandle(sessionId, context.env))
      .catch(() => { console.warn('Milestone socket notification failed') })
    if (typeof context.waitUntil === 'function') context.waitUntil(notify)
    else await notify
  }

  return jsonResponse({ ok: true })
}
