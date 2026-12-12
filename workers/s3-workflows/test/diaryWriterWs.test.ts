import { env, createExecutionContext, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { revokeD1Session, sessionStorageId } from '../../../functions/_shared/authStore'
import { DIARY_WS_SESSION_HEADER, DIARY_WS_TICKET_HEADER, DIARY_WS_URL } from '../../../functions/_shared/diaryWriter'
import { onRequestGet as loadMilestones, onRequestPost as notifyMilestones } from '../../../functions/api/drive/milestones'
import { onRequestPost as issueTicket } from '../../../functions/api/drive/ws-ticket'
import { onRequestGet as connectDiary } from '../../../functions/ws/diary'
import type { DiaryWriter } from '../src/diaryWriter'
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

    const receivedA: Array<Record<string, unknown>> = []
    const receivedB: Array<Record<string, unknown>> = []
    wsA.addEventListener('message', e => { if (typeof e.data === 'string') receivedA.push(JSON.parse(e.data)) })
    wsB.addEventListener('message', e => { if (typeof e.data === 'string') receivedB.push(JSON.parse(e.data)) })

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
      expect(receivedB.some(m => m.type === 'DIARY_UPDATED')).toBe(true)
    })
    expect(receivedA.filter(m => m.type === 'DIARY_UPDATED')).toHaveLength(0)
    expect(receivedB.find(m => m.type === 'DIARY_UPDATED')).toEqual({
      type: 'DIARY_UPDATED',
      date: '2026-11-29',
      version: 'v2',
    })

    const session = testSession('account-ws-2', { vault_key: key, folder_id: 'folder', milestones_file_id: 'milestones-file' })
    const pagesEnv = { ...workflowEnv, S3_WORKFLOW_SERVICE: service }
    const pending: Promise<unknown>[] = []
    const notify = await notifyMilestones({
      request: new Request('https://linger.example.com/api/drive/milestones', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      env: pagesEnv,
      data: { sessionId: 'session-a', session },
      waitUntil: (task: Promise<unknown>) => { pending.push(task) },
    } as never)
    expect(notify.status).toBe(200)
    await Promise.all(pending)
    await vi.waitFor(() => expect(receivedB.some(m => m.type === 'MILESTONES_UPDATED')).toBe(true))
    expect(receivedA.filter(m => m.type === 'MILESTONES_UPDATED')).toHaveLength(0)

    const refreshed = await loadMilestones({
      request: new Request('https://linger.example.com/api/drive/milestones?metadata=1'),
      env: pagesEnv,
      data: { sessionId: 'session-b', session: { ...session } },
    } as never)
    expect(refreshed.status).toBe(410)

    // Revocation without a logout RPC still blocks the next account broadcast.
    const closedB = new Promise<number>(resolve => {
      wsB.addEventListener('close', e => resolve(e.code))
    })
    await revokeD1Session('session-b', workflowEnv)
    await stub.notifySyncEvent({ type: 'MILESTONES_UPDATED' })
    expect(await closedB).toBe(4401)
    expect(receivedB.some(m => m.type === 'SESSION_REVOKED')).toBe(true)
    await vi.waitFor(() => expect(receivedA.some(m => m.type === 'MILESTONES_UPDATED')).toBe(true))
    const closedA = new Promise<number>(resolve => {
      wsA.addEventListener('close', e => resolve(e.code))
    })
    await stub.revokeAllSockets()
    expect(await closedA).toBe(4401)
    expect(receivedA.some(m => m.type === 'SESSION_REVOKED')).toBe(true)
  })

  it('syncs socket state and preserves overlapping bulk operations across a new connection', async () => {
    const workflowEnv = env as unknown as WorkflowEnv
    const key = vaultKey()
    await createTestSession('session-p1', testSession('account-ws-3', { vault_key: key, google_sub: 'sub-ws-3' }), workflowEnv)
    await createTestSession('session-p2', testSession('account-ws-3', { vault_key: key, google_sub: 'sub-ws-3' }), workflowEnv)
    const service = makeService(workflowEnv)
    const stub = workflowEnv.DIARY_WRITER.getByName('account-ws-3')

    const ticket1 = await service.issueWsTicket({
      sessionId: 'session-p1',
      accountKey: 'account-ws-3',
      vaultKey: key,
      accessToken: 'token-1',
      expiresAt: Date.now() + 60_000,
    })
    const ticket2 = await service.issueWsTicket({
      sessionId: 'session-p2',
      accountKey: 'account-ws-3',
      vaultKey: key,
      accessToken: 'token-2',
      expiresAt: Date.now() + 60_000,
    })

    const res1 = await stub.fetch(await internalUpgrade(ticket1, 'session-p1'))
    const res2 = await stub.fetch(await internalUpgrade(ticket2, 'session-p2'))
    const ws1 = res1.webSocket!
    const ws2 = res2.webSocket!
    const msg1: Array<Record<string, unknown>> = []
    const msg2: Array<Record<string, unknown>> = []
    ws1.addEventListener('message', e => { if (typeof e.data === 'string') msg1.push(JSON.parse(e.data)) })
    ws2.addEventListener('message', e => { if (typeof e.data === 'string') msg2.push(JSON.parse(e.data)) })
    ws1.accept()
    ws2.accept()

    await vi.waitFor(() => {
      expect(msg2.some(m => m.type === 'CONNECTED_SESSIONS' && m.count === 2)).toBe(true)
    })

    // Editing presence from ws1 reaches ws2, not ws1
    ws1.send(JSON.stringify({ type: 'EDITING_STATE', date: '2026-12-01' }))
    await vi.waitFor(() => {
      expect(msg2.some(m => m.type === 'EDITING_PRESENCE' && Array.isArray(m.dates) && m.dates.includes('2026-12-01'))).toBe(true)
    })
    expect(msg1.some(m => m.type === 'EDITING_PRESENCE' && Array.isArray(m.dates) && m.dates.includes('2026-12-01'))).toBe(false)

    // Simulate a suspended client without waiting for a real two-minute lease.
    const beforeExpiry = msg2.length
    await runInDurableObject(stub, async (instance: DiaryWriter, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull()
      for (const socket of state.getWebSockets()) {
        const attachment = socket.deserializeAttachment()
        if (attachment?.editingDate) socket.serializeAttachment({ ...attachment, editingUntil: Date.now() - 1 })
      }
      await instance.alarm()
    })
    await vi.waitFor(() => {
      expect(msg2.slice(beforeExpiry)).toContainEqual({ type: 'EDITING_PRESENCE', dates: [] })
    })

    // Bulk state, share appended, and folder sharing report
    const importId = crypto.randomUUID()
    ws1.send(JSON.stringify({ type: 'BULK_STATE', operationId: importId, kind: 'import', state: 'started' }))
    ws1.send(JSON.stringify({ type: 'PREFERENCES_UPDATED', accent: 'sage' }))
    ws1.send(JSON.stringify({ type: 'SHARE_APPENDED', date: '2026-12-01' }))
    ws1.send(JSON.stringify({ type: 'FOLDER_SHARING_REPORT', sharing: 'shared' }))
    await vi.waitFor(() => {
      expect(msg2).toContainEqual({ type: 'BULK_OPERATION_STARTED', operationId: importId, kind: 'import' })
      expect(msg2.some(m => m.type === 'DIARY_UPDATED' && m.date === '2026-12-01' && m.source === 'share')).toBe(true)
      expect(msg2).toContainEqual({ type: 'PREFERENCES_UPDATED' })
      expect(msg1.some(m => m.type === 'PREFERENCES_UPDATED')).toBe(false)
      expect(msg2.some(m => m.type === 'FOLDER_SHARING_UPDATED' && m.sharing === 'shared')).toBe(true)
    })

    // S3_BACKFILL_PROGRESS strips internal fields like remaining
    await stub.notifySyncEvent({
      type: 'S3_BACKFILL_PROGRESS',
      progress: { total: 10, done: 3, failed: ['2026-11-01'], remaining: ['2026-11-02'] } as never,
      lastSyncError: null,
      lastSyncErrorAt: null,
    })
    await vi.waitFor(() => {
      const ev = msg2.find(m => m.type === 'S3_BACKFILL_PROGRESS')
      expect(ev).toBeDefined()
      expect(ev!.progress).toEqual({ total: 10, done: 3, failed: ['2026-11-01'] })
      expect('remaining' in (ev!.progress as Record<string, unknown>)).toBe(false)
    })

    const migrationId = crypto.randomUUID()
    await stub.notifySyncEvent({ type: 'BULK_OPERATION_STARTED', operationId: migrationId, kind: 'migrate' })
    const lateTicket = await stub.issueWsTicket(await sessionStorageId('session-p2'))
    const late = (await stub.fetch(await internalUpgrade(lateTicket, 'session-p2'))).webSocket!
    const lateMessages: unknown[] = []
    late.addEventListener('message', e => { if (typeof e.data === 'string') lateMessages.push(JSON.parse(e.data)) })
    late.accept()
    await vi.waitFor(() => expect(lateMessages).toContainEqual({
      type: 'BULK_OPERATIONS_ACTIVE',
      operations: [{ operationId: importId, kind: 'import' }, { operationId: migrationId, kind: 'migrate' }],
    }))

    const closed1 = new Promise<number>(resolve => ws1.addEventListener('close', e => resolve(e.code)))
    await stub.revokeSocketSessions([await sessionStorageId('session-p1')])
    expect(await closed1).toBe(4401)
    await vi.waitFor(() => {
      expect(msg2).toContainEqual({ type: 'BULK_OPERATION_FINISHED', operationId: importId, kind: 'import', count: 0 })
      expect(lateMessages).toContainEqual({ type: 'BULK_OPERATION_FINISHED', operationId: importId, kind: 'import', count: 0 })
    })
    await stub.notifySyncEvent({ type: 'BULK_OPERATION_FINISHED', operationId: migrationId, kind: 'migrate', count: 3 })
    await vi.waitFor(() => expect(msg2).toContainEqual({
      type: 'BULK_OPERATION_FINISHED', operationId: migrationId, kind: 'migrate', count: 3,
    }))
    late.close(1000)
    ws2.close(1000)
  })
})
