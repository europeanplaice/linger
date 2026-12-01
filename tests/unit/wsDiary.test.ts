import { describe, expect, it, vi } from 'vitest'
import { onRequestPost as issueTicket } from '../../functions/api/drive/ws-ticket'
import { onRequestGet as connectWs } from '../../functions/ws/diary'
import type { Env } from '../../functions/_shared/session'

describe('WebSocket ticket and upgrade endpoints', () => {
  it('issues a ticket via S3_WORKFLOW_SERVICE', async () => {
    const ticket = 'x'.repeat(32)
    const issueWsTicket = vi.fn().mockResolvedValue(ticket)
    const res = await issueTicket({
      request: new Request('https://linger.example.com/api/drive/ws-ticket', { method: 'POST' }),
      env: {
        SESSION_DOMAIN: 'https://linger.example.com',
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
    const { connectionId } = await res.json() as { connectionId: string }
    expect(connectionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(res.headers.get('Set-Cookie')).toBe(`__Secure-linger_diary_ws_${connectionId}=${ticket}; HttpOnly; Secure; SameSite=Strict; Path=/ws/diary; Max-Age=30`)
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
    } as unknown as Env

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

  it('rejects an upgrade without its HttpOnly ticket cookie', async () => {
    const getByName = vi.fn()
    const res = await connectWs({
      request: new Request(`https://linger.example.com/ws/diary?connection=${crypto.randomUUID()}`, {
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

    expect(res.status).toBe(401)
    expect(getByName).not.toHaveBeenCalled()
  })
})
