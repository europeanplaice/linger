import { describe, expect, it, vi } from 'vitest'
import { onRequestPost } from '../../functions/api/s3/backfill-continue'

const request = new Request('https://example.test/api/s3/backfill-continue', { method: 'POST' })

describe('POST /api/s3/backfill-continue', () => {
  it('forwards the request credentials and waits for the account coordinator', async () => {
    const backup = vi.fn(async () => new Response('{"ok":true}'))
    const ctx = { request, data: { accessToken: 'access', idToken: 'id', sessionId: 'sid', session: { user_id: 'account', vault_key: 'key', expires_at: 123 } }, env: { S3_WORKFLOW_SERVICE: { backup } } }
    const res = await onRequestPost(ctx as any)
    expect(res.status).toBe(200)
    expect(backup).toHaveBeenCalledWith({ sessionId: 'sid', accountKey: 'account', vaultKey: 'key', accessToken: 'access', idToken: 'id', expiresAt: 123, operation: { kind: 'continue' } })
  })
  it('requires an authenticated account', async () => {
    expect((await onRequestPost({ request, data: {}, env: {} } as any)).status).toBe(401)
  })
  it('fails closed without a coordinator', async () => {
    expect((await onRequestPost({ request, data: { session: { user_id: 'account' } }, env: {} } as any)).status).toBe(503)
  })
  it('preserves a coordinator conflict response', async () => {
    const backup = vi.fn(async () => new Response('{"error":"A backfill is already running"}', { status: 409 }))
    const res = await onRequestPost({ request, data: { session: { user_id: 'account' } }, env: { S3_WORKFLOW_SERVICE: { backup } } } as any)
    expect(res.status).toBe(409)
  })
  it('forwards checkpoint fields from the POST body', async () => {
    const backup = vi.fn(async () => new Response('{"ok":true}'))
    const req = new Request('https://example.test/api/s3/backfill-continue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ done: 20, updatedAt: '2026-05-01T00:00:00.000Z' }),
    })
    const res = await onRequestPost({
      request: req,
      data: { accessToken: 'access', idToken: 'id', sessionId: 'sid', session: { user_id: 'account', vault_key: 'key', expires_at: 123 } },
      env: { S3_WORKFLOW_SERVICE: { backup } },
    } as any)
    expect(res.status).toBe(200)
    expect(backup).toHaveBeenCalledWith(expect.objectContaining({
      operation: { kind: 'continue', checkpoint: { done: 20, updatedAt: '2026-05-01T00:00:00.000Z' } },
    }))
  })
})
