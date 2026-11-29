import { DIARY_WS_SESSION_HEADER, DIARY_WS_URL } from '../_shared/diaryWriter'
import type { Env } from '../_shared/session'
import { getSession, isSessionRevoked, jsonResponse, parseSessionId, validateWebSocketOrigin } from '../_shared/session'

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return jsonResponse({ error: 'Expected WebSocket upgrade' }, 426)
  }

  const originError = validateWebSocketOrigin(request, env)
  if (originError) return originError

  const ticket = new URL(request.url).searchParams.get('ticket')
  if (!ticket) return jsonResponse({ error: 'Missing ticket' }, 401)

  const sessionId = parseSessionId(request)
  if (!sessionId) return jsonResponse({ error: 'Unauthorized' }, 401)
  if (await isSessionRevoked(sessionId, env)) return jsonResponse({ error: 'Session revoked' }, 401)

  const session = await getSession(sessionId, env)
  if (!session?.user_id) return jsonResponse({ error: 'Unauthorized' }, 401)
  if (!env.DIARY_WRITER) return jsonResponse({ error: 'Diary sync service unavailable' }, 503)

  return env.DIARY_WRITER.getByName(session.user_id).fetch(
    new Request(`${DIARY_WS_URL}?ticket=${encodeURIComponent(ticket)}`, {
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        [DIARY_WS_SESSION_HEADER]: sessionId,
      },
    }),
  )
}
