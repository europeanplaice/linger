import { env, createExecutionContext, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { DIARY_WS_SESSION_HEADER, DIARY_WS_URL } from '../../../functions/_shared/diaryWriter'
import type { DiaryWriter } from '../src/diaryWriter'
import type { WorkflowEnv } from '../src/types'
import { createTestSession, testSession, vaultKey } from './auth'

const { default: Service } = await import('../src/index')

function makeService(testEnv: WorkflowEnv = env as unknown as WorkflowEnv) {
  return new Service(createExecutionContext(), testEnv)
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
    const wrongSessionRes = await stub.fetch(new Request(`${DIARY_WS_URL}?ticket=${ticket}`, {
      headers: { Upgrade: 'websocket', [DIARY_WS_SESSION_HEADER]: 'session-other' },
    }))
    expect(wrongSessionRes.status).toBe(401)

    // Ticket was consumed on the failed attempt too (single-use)
    const reusedRes = await stub.fetch(new Request(`${DIARY_WS_URL}?ticket=${ticket}`, {
      headers: { Upgrade: 'websocket', [DIARY_WS_SESSION_HEADER]: 'session-ws-1' },
    }))
    expect(reusedRes.status).toBe(401)

    // Valid ticket upgrades to 101 WebSocket
    const validTicket = await service.issueWsTicket({
      sessionId: 'session-ws-1',
      accountKey: 'account-ws-1',
      vaultKey: key,
      accessToken: 'token-1',
      expiresAt: Date.now() + 60_000,
    })
    const okRes = await stub.fetch(new Request(`${DIARY_WS_URL}?ticket=${validTicket}`, {
      headers: { Upgrade: 'websocket', [DIARY_WS_SESSION_HEADER]: 'session-ws-1' },
    }))
    expect(okRes.status).toBe(101)
    expect(okRes.webSocket).toBeTruthy()
    okRes.webSocket!.accept()
    okRes.webSocket!.close(1000)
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

    const resA = await stub.fetch(new Request(`${DIARY_WS_URL}?ticket=${ticketA}`, {
      headers: { Upgrade: 'websocket', [DIARY_WS_SESSION_HEADER]: 'session-a' },
    }))
    const resB = await stub.fetch(new Request(`${DIARY_WS_URL}?ticket=${ticketB}`, {
      headers: { Upgrade: 'websocket', [DIARY_WS_SESSION_HEADER]: 'session-b' },
    }))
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
      event: { type: 'DIARY_UPDATED', date: '2026-11-29', version: 'v2', sourceSessionId: 'session-a' },
    })

    await vi.waitFor(() => {
      expect(receivedB).toHaveLength(1)
    })
    expect(receivedA).toHaveLength(0)
    expect(JSON.parse(receivedB[0])).toEqual({
      type: 'DIARY_UPDATED',
      date: '2026-11-29',
      version: 'v2',
      sourceSessionId: 'session-a',
    })

    // Revoking session-b sends SESSION_REVOKED and closes wsB
    const closedB = new Promise<number>(resolve => {
      wsB.addEventListener('close', e => resolve(e.code))
    })
    await runInDurableObject(stub as DurableObjectStub<DiaryWriter>, instance => {
      instance.notifySyncEvent({ type: 'SESSION_REVOKED', sessionId: 'session-b' })
    })
    expect(await closedB).toBe(4401)
    wsA.close(1000)
  })
})
