import { describe, expect, it, vi } from 'vitest'
import { onRequestPost } from '../../functions/api/drive/migrate'
import { onRequestPost as onResync } from '../../functions/api/s3/resync'

describe('retired migration route and scoped S3 resync', () => {
  it('returns 410 Gone for legacy server-side migration', async () => {
    const res = await onRequestPost({ data: { session: { user_id: 'account' } } } as never)
    expect(res.status).toBe(410)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
  })

  it('requires a session on /api/drive/migrate', async () => {
    expect((await onRequestPost({ data: {} } as never)).status).toBe(401)
  })

  it('forwards optional scoped dates on /api/s3/resync', async () => {
    const backup = vi.fn(async () => new Response('{}', { status: 200 }))
    const ctx = {
      request: new Request('https://example.com/api/s3/resync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dates: ['2026-01-01', '2026-01-01'] }),
      }),
      data: { accessToken: 'token', sessionId: 'sid', session: { user_id: 'account' } },
      env: { S3_WORKFLOW_SERVICE: { backup } },
    }
    const res = await onResync(ctx as never)
    expect(res.status).toBe(200)
    expect(backup).toHaveBeenCalledWith(expect.objectContaining({ operation: { kind: 'start', dates: ['2026-01-01'] } }))
  })
})
