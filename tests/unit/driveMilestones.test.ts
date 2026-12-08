import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadMilestones, saveMilestones } from '../../src/api/driveMilestones'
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
})

afterEach(() => {
  clearOAuthCredentials()
  vi.unstubAllGlobals()
})

describe('driveMilestones direct Drive client', () => {
  it('uses the server-verified token for loadMilestones when in-memory credentials swap mid-flight', async () => {
    setOAuthCredentials(credentials('verified'))
    const fetch = vi.fn()
      .mockImplementationOnce(async () => {
        setOAuthCredentials(credentials('different'))
        return jsonResponse({ folderId: 'folder-1', fileId: 'ms-1', isLegacy: false })
      })
      .mockResolvedValueOnce(jsonResponse([{ id: 'm1', label: 'Birthday', date: '2026-01-01' }]))
    vi.stubGlobal('fetch', fetch)

    const result = await loadMilestones()

    expect(result).toEqual([{ id: 'm1', label: 'Birthday', date: '2026-01-01' }])
    expect(new Headers(fetch.mock.calls[1][1].headers).get('Authorization')).toBe('Bearer verified')
    expect(fetch.mock.calls[1][1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' })
  })

  it('re-verifies a refreshed credential with Linger before retrying a Drive 401 on load and save', async () => {
    setOAuthCredentials(credentials('old'))
    const loadFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ folderId: 'folder-1', fileId: 'ms-1', isLegacy: false }))
      .mockImplementationOnce(async () => {
        setOAuthCredentials(credentials('new'))
        return textResponse('', 401)
      })
      .mockResolvedValueOnce(jsonResponse({ folderId: 'folder-1', fileId: 'ms-1', isLegacy: false }))
      .mockResolvedValueOnce(jsonResponse([{ id: 'm1', label: 'Birthday', date: '2026-01-01' }]))
    vi.stubGlobal('fetch', loadFetch)

    await expect(loadMilestones()).resolves.toHaveLength(1)
    expect(loadFetch.mock.calls[2][0]).toBe('/api/drive/milestones?metadata=1')
    expect(new Headers(loadFetch.mock.calls[3][1].headers).get('Authorization')).toBe('Bearer new')

    setOAuthCredentials(credentials('old-write'))
    const saveFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ folderId: 'folder-1', fileId: 'ms-1', isLegacy: false }))
      .mockImplementationOnce(async () => {
        setOAuthCredentials(credentials('new-write'))
        return textResponse('', 401)
      })
      .mockResolvedValueOnce(jsonResponse({ folderId: 'folder-1', fileId: 'ms-1', isLegacy: false }))
      .mockResolvedValueOnce(jsonResponse({ id: 'ms-1', name: 'milestones.json' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', saveFetch)

    await saveMilestones([{ id: 'm1', label: 'Birthday', date: '2026-01-01' }])
    expect(saveFetch.mock.calls[2][0]).toBe('/api/drive/milestones?metadata=1')
    expect(new Headers(saveFetch.mock.calls[3][1].headers).get('Authorization')).toBe('Bearer new-write')
    expect(saveFetch.mock.calls[3][1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' })
  })
})
