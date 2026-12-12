import { describe, expect, it, vi } from 'vitest'
import { onRequestPost } from '../../functions/api/drive/entry'
import { onRequestPost as onUpload } from '../../functions/api/drive/upload'

function context(method: string, body?: string, headers?: HeadersInit) {
  const mutateDiaryEntry = vi.fn(async () => new Response(null, { status: 204 }))
  const markEntryDeleted = vi.fn(async () => {})
  const getEntryFileIdHint = vi.fn(async () => 'hint-file-1')
  const uploadDiaryEntry = vi.fn(async () => ({ status: 200, body: { uploadUrl: 'test-url' } }))
  return {
    request: new Request('https://example.com/api/drive/entry', { method, body, headers }),
    params: {},
    data: { sessionId: 'session-a', session: { google_sub: 'google-a', user_id: 'account-a', vault_key: 'request-key' } },
    env: { S3_WORKFLOW_SERVICE: { mutateDiaryEntry, markEntryDeleted, getEntryFileIdHint, uploadDiaryEntry } },
    markEntryDeleted,
    getEntryFileIdHint,
    uploadDiaryEntry,
  }
}

describe('Pages to coordinated diary writer', () => {
  it('serializes a versioned trash request and rejects missing targets or extra content', async () => {
    const target = { action: 'trash', date: '2026-10-31', operationId: crypto.randomUUID(), fileId: 'file-123456', baseVersion: '7' }
    const ctx = context('POST', JSON.stringify(target))
    expect(await (await onUpload(ctx as never)).json()).toEqual({ deleted: true })
    expect(ctx.env.S3_WORKFLOW_SERVICE.mutateDiaryEntry).toHaveBeenCalledWith(expect.objectContaining({
      method: 'DELETE', fileId: target.fileId, baseVersion: target.baseVersion, date: target.date,
    }))
    for (const extra of [{ fileId: '' }, { baseVersion: undefined }, { content: 'private' }]) {
      const invalid = context('POST', JSON.stringify({ ...target, ...extra }))
      expect((await onUpload(invalid as never)).status).toBe(400)
      expect(invalid.env.S3_WORKFLOW_SERVICE.mutateDiaryEntry).not.toHaveBeenCalled()
    }
  })

  it('rejects legacy content-bearing saves with 410 without contacting the writer', async () => {
    for (const payload of [
      { date: '2026-10-31', content: 'private', fileId: 'file-a', baseVersion: '7' },
      { action: 'save', date: '2026-10-31', content: 'private' },
    ]) {
      const ctx = context('POST', JSON.stringify(payload))
      const res = await onRequestPost(ctx as never)
      expect(res.status).toBe(410)
      expect(ctx.markEntryDeleted).not.toHaveBeenCalled()
    }
  })

  it('rejects legacy delete and metadata requests with 410 without contacting the writer', async () => {
    for (const action of ['delete', 'metadata'] as const) {
      const ctx = context('POST', JSON.stringify({ action, date: '2026-10-31' }))
      expect((await onRequestPost(ctx as never)).status).toBe(410)
      expect(ctx.markEntryDeleted).not.toHaveBeenCalled()
    }
  })

  it('rejects content fields on non-save actions with 400', async () => {
    for (const action of ['deleted', 'file-hint', 'delete', 'metadata'] as const) {
      const ctx = context('POST', JSON.stringify({ action, date: '2026-10-31', content: 'private' }))
      expect((await onRequestPost(ctx as never)).status).toBe(400)
      expect(ctx.markEntryDeleted).not.toHaveBeenCalled()
      expect(ctx.getEntryFileIdHint).not.toHaveBeenCalled()
    }
  })

  it('forwards token-free deletion notifications to markEntryDeleted', async () => {
    const ctx = context('POST', JSON.stringify({ action: 'deleted', date: '2026-10-31' }))
    const res = await onRequestPost(ctx as never)
    expect(res.status).toBe(204)
    expect(ctx.markEntryDeleted).toHaveBeenCalledWith({
      sessionId: 'session-a',
      accountKey: 'account-a',
      vaultKey: 'request-key',
      date: '2026-10-31',
    })
  })

  it('returns cached fileId hints from getEntryFileIdHint without a Google token', async () => {
    const ctx = context('POST', JSON.stringify({ action: 'file-hint', date: '2026-10-31' }))
    const res = await onRequestPost(ctx as never)
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ fileId: 'hint-file-1' })
    expect(ctx.getEntryFileIdHint).toHaveBeenCalledWith({
      sessionId: 'session-a',
      accountKey: 'account-a',
      vaultKey: 'request-key',
      date: '2026-10-31',
    })
  })

  it('fails closed when the writer binding is unavailable', async () => {
    const ctx = context('POST', JSON.stringify({ action: 'deleted', date: '2026-10-31' }))
    expect((await onRequestPost({ ...ctx, env: {} } as never)).status).toBe(503)
    expect(ctx.markEntryDeleted).not.toHaveBeenCalled()
  })

  it('returns a retryable failure when the writer fails', async () => {
    const ctx = context('POST', JSON.stringify({ action: 'deleted', date: '2026-10-31' }))
    ctx.markEntryDeleted.mockRejectedValueOnce(new Error('unavailable'))
    expect((await onRequestPost(ctx as never)).status).toBe(503)
  })

  it('bounds the actual body even without a Content-Length header', async () => {
    const ctx = context('POST', 'x'.repeat(4097))
    expect((await onRequestPost(ctx as never)).status).toBe(413)
    expect(ctx.markEntryDeleted).not.toHaveBeenCalled()
  })

  it('rejects an invalid date before contacting the coordinator', async () => {
    const ctx = context('POST', JSON.stringify({ action: 'deleted', date: 'invalid' }))
    expect((await onRequestPost(ctx as never)).status).toBe(400)
    expect(ctx.markEntryDeleted).not.toHaveBeenCalled()
  })

  it('rejects an unknown action before contacting the coordinator', async () => {
    const ctx = context('POST', JSON.stringify({ action: 'unknown', date: '2026-10-31', content: 'private' }))
    expect((await onRequestPost(ctx as never)).status).toBe(400)
    expect(ctx.markEntryDeleted).not.toHaveBeenCalled()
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
    expect(ctx.markEntryDeleted).not.toHaveBeenCalled()
  })
})

describe('direct upload instructions', () => {
  it('calls the bound account object directly when both bindings are present', async () => {
    const body = { action: 'prepare', date: '2026-10-31', operationId: crypto.randomUUID(), bytes: 7 }
    const ctx = context('POST', JSON.stringify(body))
    const upload = vi.fn<(request: Request) => Promise<Response>>().mockResolvedValue(
      new Response('{}', { status: 429, headers: { 'Retry-After': '1' } }),
    )
    const getByName = vi.fn(() => ({ fetch: upload }))

    const response = await onUpload({ ...ctx, env: { ...ctx.env, DIARY_WRITER: { getByName } } } as never)
    expect(getByName).toHaveBeenCalledExactlyOnceWith('account-a')
    expect(upload).toHaveBeenCalledOnce()
    const internal = upload.mock.calls[0][0]
    expect(internal.url).toBe('https://diary-writer.internal/upload')
    expect(await internal.json()).toMatchObject({ ...body, accountKey: 'account-a' })
    expect(ctx.uploadDiaryEntry).not.toHaveBeenCalled()
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('1')
  })

  it('forwards authorized metadata to the writer', async () => {
    const body = { action: 'prepare', date: '2026-10-31', operationId: crypto.randomUUID(), bytes: 5, baseVersion: '7' }
    const ctx = context('POST', JSON.stringify(body), { Origin: 'https://example.com' })

    const response = await onUpload(ctx as never)
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({ uploadUrl: 'test-url' })
    expect(ctx.uploadDiaryEntry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ...body, sessionId: 'session-a', accountKey: 'account-a', date: '2026-10-31', origin: 'https://example.com',
    }))
    expect(ctx.markEntryDeleted).not.toHaveBeenCalled()
  })

  it('rejects a diary body in the upload-instruction request', async () => {
    const ctx = context('POST', JSON.stringify({
      action: 'prepare', date: '2026-10-31', operationId: crypto.randomUUID(), bytes: 6, content: 'private',
    }))

    expect((await onUpload(ctx as never)).status).toBe(400)
    expect(ctx.uploadDiaryEntry).not.toHaveBeenCalled()
  })
})
