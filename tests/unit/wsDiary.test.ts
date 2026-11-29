import { describe, expect, it, vi } from 'vitest'
import { onRequestPost as issueTicket } from '../../functions/api/drive/ws-ticket'
import { onRequestGet as connectWs } from '../../functions/ws/diary'
import { DIARY_WS_SESSION_HEADER } from '../../functions/_shared/diaryWriter'
import * as sessionModule from '../../functions/_shared/session'

describe('WebSocket ticket and upgrade endpoints', () => {
  it('issues a ticket via S3_WORKFLOW_SERVICE', async () => {
    const issueWsTicket = vi.fn().mockResolvedValue('ticket-123')
    const res = await issueTicket({
      request: new Request('https://linger.example.com/api/drive/ws-ticket', { method: 'POST' }),
      env: {
        S3_WORKFLOW_SERVICE: { issueWsTicket },
      },
      data: {
        sessionId: 'sess-1',
        accessToken: 'tok-1',
        idToken: 'id-1',
        session: { user_id: 'user-1', vault_key: 'vk-1', expires_at: 12345 },
      },
    } as never)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ticket: 'ticket-123' })
    expect(issueWsTicket).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      accountKey: 'user-1',
      vaultKey: 'vk-1',
      accessToken: 'tok-1',
      expiresAt: 12345,
      idToken: 'id-1',
    })
  })

  it('rejects non-websocket or cross-origin requests on /ws/diary', async () => {
    const env = {
      SESSION_DOMAIN: 'https://linger.example.com',
      SESSIONS: {} as KVNamespace,
      GOOGLE_CLIENT_ID: 'cid',
      GOOGLE_CLIENT_SECRET: 'csec',
    } as unknown as sessionModule.Env

    const nonWs = await connectWs({
      request: new Request('https://linger.example.com/ws/diary?ticket=abc'),
      env,
    } as never)
    expect(nonWs.status).toBe(426)

    const crossOrigin = await connectWs({
      request: new Request('https://linger.example.com/ws/diary?ticket=abc', {
        headers: {
          Upgrade: 'websocket',
          Origin: 'https://evil.example.com',
        },
      }),
      env,
    } as never)
    expect(crossOrigin.status).toBe(403)
  })

  it('forwards valid WebSocket upgrade to DIARY_WRITER', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
    const getByName = vi.fn().mockReturnValue({ fetch: fetchMock })
    vi.spyOn(sessionModule, 'parseSessionId').mockReturnValue('sess-1')
    vi.spyOn(sessionModule, 'isSessionRevoked').mockResolvedValue(false)
    vi.spyOn(sessionModule, 'getSession').mockResolvedValue({ user_id: 'user-1' })

    const res = await connectWs({
      request: new Request('https://linger.example.com/ws/diary?ticket=t1', {
        headers: {
          Upgrade: 'websocket',
          Origin: 'https://linger.example.com',
          'Sec-Fetch-Site': 'same-origin',
        },
      }),
      env: {
        SESSION_DOMAIN: 'https://linger.example.com',
        DIARY_WRITER: { getByName },
      },
    } as never)

    expect(res.status).toBe(200)
    expect(getByName).toHaveBeenCalledWith('user-1')
    const forwardedReq = fetchMock.mock.calls[0][0] as Request
    expect(forwardedReq.url).toContain('ticket=t1')
    expect(forwardedReq.headers.get(DIARY_WS_SESSION_HEADER)).toBe('sess-1')
    vi.restoreAllMocks()
  })
})
