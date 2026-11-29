import { makeWsTicketCookie } from '../../_shared/diaryWriter'
import type { Data, Env } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'

export const onRequestPost: PagesFunction<Env, string, Data> = async (context) => {
  const { accessToken, idToken, sessionId, session } = context.data
  const accountKey = session?.user_id
  if (!accountKey) return jsonResponse({ error: 'Please sign in again' }, 401)
  const writer = context.env.S3_WORKFLOW_SERVICE
  if (!writer) return jsonResponse({ error: 'Diary sync service unavailable' }, 503)

  try {
    const ticket = await writer.issueWsTicket({
      sessionId,
      accountKey,
      vaultKey: session.vault_key,
      accessToken,
      expiresAt: session.expires_at ?? 0,
      idToken,
    })
    const connectionId = crypto.randomUUID()
    const secure = !context.env.SESSION_DOMAIN.startsWith('http://')
    return jsonResponse({ connectionId }, 200, { 'Set-Cookie': makeWsTicketCookie(connectionId, ticket, secure) })
  } catch {
    console.error('ws-ticket.ts: Failed to issue WebSocket ticket')
    return jsonResponse({ error: 'Failed to issue WebSocket ticket' }, 503)
  }
}
