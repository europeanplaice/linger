import type { Data, Env } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'
import { durableSessionHandle } from '../../_shared/authStore'
import { readBoundedJson } from '../../_shared/requestBody'
import { parseCommand } from '../../../src/lib/diaryProtocol'

export const onRequestPost: PagesFunction<Env, string, Data> = async ({ request, data, env }) => {
  const user = data.session?.user_id
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401)
  const parsed = await readBoundedJson(request, 16_384)
  const command = parsed.ok && parseCommand(parsed.value)
  if (!command) return jsonResponse({ error: 'Invalid write command' }, !parsed.ok && parsed.reason === 'too_large' ? 413 : 400)
  if (!env.DIARY_WRITER) return jsonResponse({ error: 'Writer unavailable' }, 503)
  try {
    const handle = await durableSessionHandle(data.sessionId, env)
    const result = await env.DIARY_WRITER.getByName(user).coordinate(command, handle)
    if (result.status === 'busy') return jsonResponse(result, 429, { 'Retry-After': '1' })
    return jsonResponse(result, result.status === 'stale' ? 409 : 200)
  } catch {
    return jsonResponse({ error: 'Writer unavailable' }, 503)
  }
}
