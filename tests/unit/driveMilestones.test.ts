import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearCachedFolderId } from '../../src/api/driveEntries'
import { clearCachedMilestonesFileId, loadMilestones, saveMilestones } from '../../src/api/driveMilestones'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'
import { jsonResponse, textResponse } from '../helpers/mockFetch'

const credentials = (token: string) => ({
  accessToken: token,
  idToken: `${token}-id`,
  expiresAt: Date.now() + 120_000,
})

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } })
  setOAuthCredentials(credentials('test-access-token'))
  clearCachedFolderId()
  clearCachedMilestonesFileId()
})

afterEach(() => {
  clearCachedFolderId()
  clearCachedMilestonesFileId()
  clearOAuthCredentials()
  vi.unstubAllGlobals()
})

describe('driveMilestones direct Drive client', () => {
  it('queries and reads milestones directly from Drive without sending Google tokens to Linger API', async () => {
    setOAuthCredentials(credentials('direct-token'))
    const fetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ folderId: 'folder-1' }))
      .mockResolvedValueOnce(jsonResponse({ files: [{ id: 'ms-1', name: 'milestones.json' }] }))
      .mockResolvedValueOnce(jsonResponse([{ id: 'm1', label: 'Birthday', date: '2026-01-01' }]))
    vi.stubGlobal('fetch', fetch)

    const result = await loadMilestones()

    expect(result).toEqual([{ id: 'm1', label: 'Birthday', date: '2026-01-01' }])
    expect(fetch.mock.calls[0][0]).toBe('/api/drive/folders?current=1')
    expect(new Headers(fetch.mock.calls[0][1].headers).has('Authorization')).toBe(false)
    expect(new Headers(fetch.mock.calls[0][1].headers).has('X-Linger-Google-ID-Token')).toBe(false)
    expect(String(fetch.mock.calls[1][0])).toContain('https://www.googleapis.com/drive/v3/files?q=')
    expect(new Headers(fetch.mock.calls[1][1].headers).get('Authorization')).toBe('Bearer direct-token')
    expect(fetch.mock.calls[1][1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' })
    expect(String(fetch.mock.calls[2][0])).toBe('https://www.googleapis.com/drive/v3/files/ms-1?alt=media')
    expect(new Headers(fetch.mock.calls[2][1].headers).get('Authorization')).toBe('Bearer direct-token')
    expect(fetch.mock.calls[2][1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' })
  })

  it('retries a Drive 401 with refreshed credentials on load and save, and notifies Linger token-free', async () => {
    setOAuthCredentials(credentials('old'))
    const loadFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ folderId: 'folder-1' }))
      .mockImplementationOnce(async () => {
        setOAuthCredentials(credentials('new'))
        return textResponse('', 401)
      })
      .mockResolvedValueOnce(jsonResponse({ files: [{ id: 'ms-1', name: 'milestones.json' }] }))
      .mockResolvedValueOnce(jsonResponse([{ id: 'm1', label: 'Birthday', date: '2026-01-01' }]))
    vi.stubGlobal('fetch', loadFetch)

    await expect(loadMilestones()).resolves.toHaveLength(1)
    expect(new Headers(loadFetch.mock.calls[2][1].headers).get('Authorization')).toBe('Bearer new')

    setOAuthCredentials(credentials('old-write'))
    const saveFetch = vi.fn()
      .mockImplementationOnce(async () => {
        setOAuthCredentials(credentials('new-write'))
        return textResponse('', 401)
      })
      .mockResolvedValueOnce(jsonResponse({ id: 'ms-1', name: 'milestones.json' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', saveFetch)

    await saveMilestones([{ id: 'm1', label: 'Birthday', date: '2026-01-01' }])
    expect(String(saveFetch.mock.calls[1][0])).toContain('https://www.googleapis.com/upload/drive/v3/files/ms-1?uploadType=media')
    expect(new Headers(saveFetch.mock.calls[1][1].headers).get('Authorization')).toBe('Bearer new-write')
    expect(saveFetch.mock.calls[1][1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' })
    expect(saveFetch.mock.calls[2][0]).toBe('/api/drive/milestones')
    expect(saveFetch.mock.calls[2][1].method).toBe('POST')
    expect(new Headers(saveFetch.mock.calls[2][1].headers).has('Authorization')).toBe(false)
    expect(new Headers(saveFetch.mock.calls[2][1].headers).has('X-Linger-Google-ID-Token')).toBe(false)
  })
})
