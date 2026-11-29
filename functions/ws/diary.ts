import { getPasskeySessionUserId, sessionStorageId } from '../_shared/authStore'
import { DIARY_WS_SESSION_HEADER, DIARY_WS_TICKET_HEADER, DIARY_WS_URL, readWsTicketCookie } from '../_shared/diaryWriter'
import type { Env } from '../_shared/session'
import { jsonResponse, parseSessionId, validateWebSocketOrigin } from '../_shared/session'

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return jsonResponse({ error: 'Expected WebSocket upgrade' }, 426)
  }

  const originError = validateWebSocketOrigin(request, env)
  if (originError) return originError

  const connectionId = new URL(request.url).searchParams.get('connection') ?? ''
  const ticket = readWsTicketCookie(request, connectionId)
  if (!ticket) return jsonResponse({ error: 'Missing ticket' }, 401)

  const sessionId = parseSessionId(request)
  if (!sessionId) return jsonResponse({ error: 'Unauthorized' }, 401)
  const userId = await getPasskeySessionUserId(sessionId, env)
  if (!userId) return jsonResponse({ error: 'Unauthorized' }, 401)
  if (!env.DIARY_WRITER) return jsonResponse({ error: 'Diary sync service unavailable' }, 503)

  return env.DIARY_WRITER.getByName(userId).fetch(
    new Request(DIARY_WS_URL, {
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        [DIARY_WS_SESSION_HEADER]: await sessionStorageId(sessionId),
        [DIARY_WS_TICKET_HEADER]: ticket,
      },
    }),
  )
}
