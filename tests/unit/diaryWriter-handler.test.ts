import { describe, expect, it, vi } from 'vitest'
import { onRequestPost } from '../../functions/api/drive/entry'
import { onRequestPost as onUpload } from '../../functions/api/drive/upload'

function context(method: string, body?: string, headers?: HeadersInit) {
  const coordinate = vi.fn()
  return {
    request: new Request('https://example.com/api/drive/entry', { method, body, headers }),
    params: {},
    data: { sessionId: 'session-a', session: { google_sub: 'google-a', user_id: 'account-a', vault_key: 'request-key' } },
    env: { DIARY_WRITER: { getByName: () => ({ coordinate }) } },
    coordinate,
  }
}

describe('Pages to coordinated diary writer', () => {
  it('only forwards opaque commands and the authenticated session digest', async () => {
    const input = { action: 'acquire', entryKey: 'x'.repeat(43) }
    const coordinate = vi.fn(async () => ({ status: 'ok', lease: crypto.randomUUID() }))
    const getByName = vi.fn(() => ({ coordinate }))
    const send = (body: object) => onUpload({ ...context('POST', JSON.stringify(body)), env: { DIARY_WRITER: { getByName } } } as never)
    for (const extra of [{ date: '2026-10-31' }, { fileId: 'entry-12345' }, { content: 'text' }, { bytes: 45 }, { entryKey: '2026-10-31' }]) {
      expect((await send({ ...input, ...extra })).status).toBe(400)
    }
    expect((await send(input)).status).toBe(200)
    expect(getByName).toHaveBeenCalledExactlyOnceWith('account-a')
    expect(coordinate).toHaveBeenCalledExactlyOnceWith(input, expect.stringMatching(/^sha256:[a-f0-9]{64}$/))
    expect((await onUpload({ ...context('POST', JSON.stringify(input)), env: {} } as never)).status).toBe(503)
  })

  it('rejects legacy content-bearing saves with 410 without contacting the writer', async () => {
    for (const payload of [
      { date: '2026-10-31', content: 'private', fileId: 'file-a', baseVersion: '7' },
      { action: 'save', date: '2026-10-31', content: 'private' },
    ]) {
      const ctx = context('POST', JSON.stringify(payload))
      const res = await onRequestPost(ctx as never)
      expect(res.status).toBe(410)
      expect(ctx.coordinate).not.toHaveBeenCalled()
    }
  })

  it('rejects legacy delete and metadata requests with 410 without contacting the writer', async () => {
    for (const action of ['delete', 'metadata'] as const) {
      const ctx = context('POST', JSON.stringify({ action, date: '2026-10-31' }))
      expect((await onRequestPost(ctx as never)).status).toBe(410)
      expect(ctx.coordinate).not.toHaveBeenCalled()
    }
  })

  it('rejects content fields on non-save actions with 400', async () => {
    for (const action of ['deleted', 'file-hint', 'delete', 'metadata'] as const) {
      const ctx = context('POST', JSON.stringify({ action, date: '2026-10-31', content: 'private' }))
      expect((await onRequestPost(ctx as never)).status).toBe(400)
      expect(ctx.coordinate).not.toHaveBeenCalled()
    }
  })

  it('bounds the actual body even without a Content-Length header', async () => {
    const ctx = context('POST', 'x'.repeat(4097))
    expect((await onRequestPost(ctx as never)).status).toBe(413)
    expect(ctx.coordinate).not.toHaveBeenCalled()
  })

  it('rejects an invalid date before contacting the coordinator', async () => {
    const ctx = context('POST', JSON.stringify({ action: 'deleted', date: 'invalid' }))
    expect((await onRequestPost(ctx as never)).status).toBe(400)
    expect(ctx.coordinate).not.toHaveBeenCalled()
  })

  it('rejects an unknown action before contacting the coordinator', async () => {
    const ctx = context('POST', JSON.stringify({ action: 'unknown', date: '2026-10-31', content: 'private' }))
    expect((await onRequestPost(ctx as never)).status).toBe(400)
    expect(ctx.coordinate).not.toHaveBeenCalled()
  })

  it('returns 400 when reading the request stream fails', async () => {
    const failingStream = new ReadableStream({
      pull() {
        return Promise.reject(new Error('stream aborted'))
      },
    })
    const ctx = context('POST')
    ctx.request = new Request('https://example.com/api/drive/entry', {
      method: 'POST',
      body: failingStream,
      duplex: 'half',
    } as RequestInit)
    expect((await onRequestPost(ctx as never)).status).toBe(400)
    expect(ctx.coordinate).not.toHaveBeenCalled()
  })
})
