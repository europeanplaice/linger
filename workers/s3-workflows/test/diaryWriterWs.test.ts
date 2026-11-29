import { env, createExecutionContext } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { revokeD1Session, sessionStorageId } from '../../../functions/_shared/authStore'
import { DIARY_WS_SESSION_HEADER, DIARY_WS_TICKET_HEADER, DIARY_WS_URL } from '../../../functions/_shared/diaryWriter'
import { onRequestPost as issueTicket } from '../../../functions/api/drive/ws-ticket'
import { onRequestGet as connectDiary } from '../../../functions/ws/diary'
import type { WorkflowEnv } from '../src/types'
import { createTestSession, testSession, vaultKey } from './auth'

const { default: Service } = await import('../src/index')

function makeService(testEnv: WorkflowEnv = env as unknown as WorkflowEnv) {
  return new Service(createExecutionContext(), testEnv)
}

async function internalUpgrade(ticket: string, sessionId: string): Promise<Request> {
  return new Request(DIARY_WS_URL, {
    headers: {
      Upgrade: 'websocket',
      [DIARY_WS_SESSION_HEADER]: await sessionStorageId(sessionId),
      [DIARY_WS_TICKET_HEADER]: ticket,
    },
  })
}

describe('DiaryWriter Hibernatable WebSockets', () => {
  it('issues single-use tickets and rejects invalid or reused upgrade requests', async () => {
    const workflowEnv = env as unknown as WorkflowEnv
    const key = vaultKey()
    await createTestSession('session-ws-1', testSession('account-ws-1', { vault_key: key }), workflowEnv)
    const service = makeService(workflowEnv)

    const ticket = await service.issueWsTicket({
      sessionId: 'session-ws-1',
      accountKey: 'account-ws-1',
      vaultKey: key,
      accessToken: 'token-1',
      expiresAt: Date.now() + 60_000,
    })
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{20,}$/)

    const stub = workflowEnv.DIARY_WRITER.getByName('account-ws-1')

    // Wrong sessionId cannot use the ticket
    const wrongSessionRes = await stub.fetch(await internalUpgrade(ticket, 'session-other'))
    expect(wrongSessionRes.status).toBe(401)

    // Ticket was consumed on the failed attempt too (single-use)
    const reusedRes = await stub.fetch(await internalUpgrade(ticket, 'session-ws-1'))
    expect(reusedRes.status).toBe(401)

    // Exercise both Pages endpoints and the real D1 session without a Vault key on the upgrade.
    const origin = 'https://linger.example.com'
    const pagesEnv = { ...workflowEnv, SESSION_DOMAIN: origin, S3_WORKFLOW_SERVICE: service }
    const issued = await issueTicket({
      env: pagesEnv,
      data: {
        sessionId: 'session-ws-1',
        accessToken: 'token-1',
        session: { user_id: 'account-ws-1', vault_key: key, expires_at: Date.now() + 60_000 },
      },
    } as never)
    expect(issued.status).toBe(200)
    const { connectionId } = await issued.json<{ connectionId: string }>()
    const ticketCookie = issued.headers.get('Set-Cookie')!.split(';')[0]
    const upgrade = () => connectDiary({
      env: pagesEnv,
      request: new Request(`${origin}/ws/diary?connection=${connectionId}`, {
        headers: { Upgrade: 'websocket', Origin: origin, Cookie: `linger_session=session-ws-1; ${ticketCookie}` },
      }),
    } as never)
    const okRes = await upgrade()
    expect(okRes.status).toBe(101)
    expect(okRes.webSocket).toBeTruthy()
    okRes.webSocket!.accept()
    okRes.webSocket!.close(1000)
    expect((await upgrade()).status).toBe(401)
  })

  it('broadcasts sync events to other sessions and closes revoked sessions', async () => {
    const workflowEnv = env as unknown as WorkflowEnv
    const key = vaultKey()
    await createTestSession('session-a', testSession('account-ws-2', { vault_key: key, google_sub: 'sub-ws-2' }), workflowEnv)
    await createTestSession('session-b', testSession('account-ws-2', { vault_key: key, google_sub: 'sub-ws-2' }), workflowEnv)
    const service = makeService(workflowEnv)
    const stub = workflowEnv.DIARY_WRITER.getByName('account-ws-2')

    const ticketA = await service.issueWsTicket({
      sessionId: 'session-a',
      accountKey: 'account-ws-2',
      vaultKey: key,
      accessToken: 'token-a',
      expiresAt: Date.now() + 60_000,
    })
    const ticketB = await service.issueWsTicket({
      sessionId: 'session-b',
      accountKey: 'account-ws-2',
      vaultKey: key,
      accessToken: 'token-b',
      expiresAt: Date.now() + 60_000,
    })

    const resA = await stub.fetch(await internalUpgrade(ticketA, 'session-a'))
    const resB = await stub.fetch(await internalUpgrade(ticketB, 'session-b'))
    const wsA = resA.webSocket!
    const wsB = resB.webSocket!
    wsA.accept()
    wsB.accept()

    const receivedA: string[] = []
    const receivedB: string[] = []
    wsA.addEventListener('message', e => { if (typeof e.data === 'string') receivedA.push(e.data) })
    wsB.addEventListener('message', e => { if (typeof e.data === 'string') receivedB.push(e.data) })

    // Event originating from session-a should only reach session-b
    await service.notifySyncEvent({
      sessionId: 'session-a',
      accountKey: 'account-ws-2',
      vaultKey: key,
      accessToken: 'token-a',
      expiresAt: Date.now() + 60_000,
      event: { type: 'DIARY_UPDATED', date: '2026-11-29', version: 'v2' },
    })

    await vi.waitFor(() => {
      expect(receivedB).toHaveLength(1)
    })
    expect(receivedA).toHaveLength(0)
    expect(JSON.parse(receivedB[0])).toEqual({
      type: 'DIARY_UPDATED',
      date: '2026-11-29',
      version: 'v2',
    })

    // Revocation without a logout RPC still blocks the next account broadcast.
    const closedB = new Promise<number>(resolve => {
      wsB.addEventListener('close', e => resolve(e.code))
    })
    await revokeD1Session('session-b', workflowEnv)
    await stub.notifySyncEvent({ type: 'MILESTONES_UPDATED' })
    expect(await closedB).toBe(4401)
    expect(receivedB.slice(1).map(message => JSON.parse(message))).toEqual([{ type: 'SESSION_REVOKED' }])
    await vi.waitFor(() => expect(receivedA.map(message => JSON.parse(message))).toEqual([{ type: 'MILESTONES_UPDATED' }]))
    wsA.close(1000)
  })
})
