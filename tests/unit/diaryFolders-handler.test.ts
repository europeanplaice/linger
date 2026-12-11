import { describe, expect, it, vi } from 'vitest'
import { onRequestGet, onRequestPost } from '../../functions/api/drive/folders'

function context(request: Request, overrides: Record<string, unknown> = {}) {
  const getDiaryFolderId = vi.fn().mockResolvedValue('old-folder')
  const claimDiaryFolder = vi.fn().mockResolvedValue('claimed-folder')
  const invalidateDiaryFolder = vi.fn().mockResolvedValue(null)
  const selectDiaryFolder = vi.fn().mockResolvedValue('chosen-folder')
  return {
    request,
    data: {
      accessToken: '',
      sessionId: 'session-a',
      session: { user_id: 'passkey-user-a', vault_key: 'request-vault-key', folder_id: 'old-folder' },
    },
    env: {
      S3_WORKFLOW_SERVICE: {
        getDiaryFolderId,
        claimDiaryFolder,
        invalidateDiaryFolder,
        selectDiaryFolder,
        ...overrides,
      },
    },
    getDiaryFolderId,
    claimDiaryFolder,
    invalidateDiaryFolder,
    selectDiaryFolder,
  }
}

describe('Drive diary folder pointer route', () => {
  it('returns the encrypted current folder pointer without calling Drive', async () => {
    const ctx = context(new Request('https://example.test/api/drive/folders?current=1'))
    const response = await onRequestGet(ctx as never)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ folderId: 'old-folder' })
    expect(ctx.getDiaryFolderId).toHaveBeenCalledWith({
      sessionId: 'session-a', accountKey: 'passkey-user-a', vaultKey: 'request-vault-key',
    })
  })

  it('returns 410 for retired server-side folder listing and sharing checks', async () => {
    for (const url of ['https://example.test/api/drive/folders', 'https://example.test/api/drive/folders?sharing=1']) {
      const response = await onRequestGet(context(new Request(url)) as never)
      expect(response.status).toBe(410)
    }
  })

  it('returns 410 for retired server-side folder inspection', async () => {
    const ctx = context(new Request('https://example.test/api/drive/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'inspect', folderId: 'candidate' }),
    }))
    expect((await onRequestPost(ctx as never)).status).toBe(410)
    expect(ctx.selectDiaryFolder).not.toHaveBeenCalled()
  })

  it('claims and invalidates folder pointers without Google credentials', async () => {
    const claimCtx = context(new Request('https://example.test/api/drive/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'claim', folderId: 'new-folder' }),
    }))
    const claimRes = await onRequestPost(claimCtx as never)
    expect(claimRes.status).toBe(200)
    expect(await claimRes.json()).toEqual({ folderId: 'claimed-folder' })
    expect(claimCtx.claimDiaryFolder).toHaveBeenCalledWith({
      sessionId: 'session-a', accountKey: 'passkey-user-a', vaultKey: 'request-vault-key', folderId: 'new-folder',
    })

    const invCtx = context(new Request('https://example.test/api/drive/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'invalidate', folderId: 'old-folder' }),
    }))
    const invRes = await onRequestPost(invCtx as never)
    expect(invRes.status).toBe(200)
    expect(await invRes.json()).toEqual({ folderId: null })
    expect(invCtx.invalidateDiaryFolder).toHaveBeenCalledWith({
      sessionId: 'session-a', accountKey: 'passkey-user-a', vaultKey: 'request-vault-key', expectedFolderId: 'old-folder',
    })
  })

  it('delegates folder selection without Google credentials', async () => {
    const selectDiaryFolder = vi.fn().mockResolvedValue('renamed-folder')
    const ctx = context(new Request('https://example.test/api/drive/folders', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'select', folderId: 'renamed-folder' }),
    }), { selectDiaryFolder })

    const response = await onRequestPost(ctx as never)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ selectedFolderId: 'renamed-folder' })
    expect(selectDiaryFolder).toHaveBeenCalledWith({
      sessionId: 'session-a', accountKey: 'passkey-user-a', vaultKey: 'request-vault-key',
      folderId: 'renamed-folder',
    })
  })

  it('rejects oversized bodies, unknown actions, and propagates writer busy errors', async () => {
    const selectDiaryFolder = vi.fn()
    const oversized = context(new Request('https://example.test/api/drive/folders', {
      method: 'POST', body: JSON.stringify({ folderId: 'x'.repeat(3000) }),
    }), { selectDiaryFolder })
    expect((await onRequestPost(oversized as never)).status).toBe(413)
    expect(selectDiaryFolder).not.toHaveBeenCalled()

    const invalid = context(new Request('https://example.test/api/drive/folders', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'unknown', folderId: 'candidate' }),
    }), { selectDiaryFolder })
    expect((await onRequestPost(invalid as never)).status).toBe(400)

    selectDiaryFolder.mockRejectedValueOnce(new Error('Diary activity is in progress'))
    const busy = context(new Request('https://example.test/api/drive/folders', {
      method: 'POST', body: JSON.stringify({ folderId: 'renamed-folder' }),
    }), { selectDiaryFolder })
    expect((await onRequestPost(busy as never)).status).toBe(409)
  })
})
