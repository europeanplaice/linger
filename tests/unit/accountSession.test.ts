import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apiFetch, deleteEntry } from '../../src/api/driveEntries'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'
import { accountRequest, announceAccount, AUTH_EVENT_KEY, getAccountSnapshot, matchesAuthEventAccount, readAuthEvent, setActiveAccount, subscribeAccountChanges } from '../../src/lib/accountSession'

const tabSyncListeners = new Set<(event: { type: string; id: string; account: string | null; persisted?: boolean }) => void>()
vi.mock('../../src/utils/tabSync', () => ({
  broadcastMessage: vi.fn(),
  subscribeTabSync: (handler: (event: { type: string; id: string; account: string | null; persisted?: boolean }) => void) => {
    tabSyncListeners.add(handler)
    return () => { tabSyncListeners.delete(handler) }
  },
}))

beforeEach(() => { localStorage.clear(); setActiveAccount('sub:a'); setOAuthCredentials({ accessToken: 'tok', idToken: 'id', expiresAt: Date.now() + 60_000 }) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); clearOAuthCredentials() })

it('captures the account for a request rather than reading the cookie account later', () => {
  const request = accountRequest()
  setActiveAccount('sub:b')
  expect(new Headers(request.init.headers).get('X-Linger-Account')).toBe('sub:a')
  expect(request.assertCurrent).toThrow()
})

it('stops a scheduled API retry when the tab account changes', async () => {
  vi.useFakeTimers()
  const fetchMock = vi.fn().mockResolvedValue(new Response('temporary', { status: 503 }))
  vi.stubGlobal('fetch', fetchMock)
  const pending = apiFetch('/api/drive/entries')
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await vi.advanceTimersByTimeAsync(0)
  setActiveAccount('sub:b')
  await vi.runAllTimersAsync()
  await rejected
  expect(fetchMock).toHaveBeenCalledOnce()
})

it.each([
  ['GET', 'X-Linger-Account-Changed'],
  ['DELETE', 'X-Linger-Account-Changed'],
  ['GET', 'X-Linger-Session-Revoked'],
  ['DELETE', 'X-Linger-Session-Revoked'],
])('invalidates local authentication for %s with %s', async (method, header) => {
  const headers = new Headers()
  headers.set(header, '1')
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 401, headers })))
  const invalidated = vi.fn()
  const unsubscribe = subscribeAccountChanges(vi.fn(), invalidated)
  try {
    await expect(method === 'DELETE' ? apiFetch('/api/drive/entry', { method: 'POST', body: JSON.stringify({ action: 'deleted', date: '2026-05-01' }) }) : apiFetch('/api/drive/folders?current=1')).rejects.toMatchObject({ name: 'AbortError' })
    expect(getAccountSnapshot().account).toBeNull()
    expect(invalidated).toHaveBeenCalledOnce()
  } finally { unsubscribe() }
  void deleteEntry
})

it('does not return a successful body if the account changed while reading it', async () => {
  let resolve!: (value: unknown) => void
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true, status: 200, headers: new Headers(), json: () => new Promise(r => { resolve = r }),
  }))
  const pending = apiFetch('/api/drive/entries')
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
  setActiveAccount('sub:b')
  resolve({ private: 'a' })
  await rejected
})

it('ignores older notifications after observing a newer shared auth event', () => {
  const changed = vi.fn()
  const unsubscribe = subscribeAccountChanges(changed, vi.fn())
  try {
    localStorage.setItem(AUTH_EVENT_KEY, JSON.stringify({ id: 'new', account: 'sub:b' }))
    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_EVENT_KEY }))
    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_EVENT_KEY, newValue: JSON.stringify({ id: 'old', account: null }) }))
    expect(changed).toHaveBeenCalledOnce()
    expect(changed).toHaveBeenCalledWith({ id: 'new', account: 'sub:b' })
  } finally { unsubscribe() }
})

it('stores an opaque digest instead of raw Google sub in localStorage auth events', () => {
  announceAccount('sub:google-secret-123')
  const storedRaw = localStorage.getItem(AUTH_EVENT_KEY) ?? ''
  expect(storedRaw).not.toContain('google-secret-123')
  const event = readAuthEvent()
  expect(event?.account).toMatch(/^tag:[0-9a-f]{64}$/)
  expect(matchesAuthEventAccount(event!.account, 'sub:google-secret-123')).toBe(true)
  expect(matchesAuthEventAccount(event!.account, 'sub:other-user')).toBe(false)
  announceAccount(null)
  expect(readAuthEvent()?.account).toBeNull()
})

it('does not let a stale localStorage event overwrite a newer BroadcastChannel logout', () => {
  announceAccount('sub:a')
  const prev = readAuthEvent()!
  const changed = vi.fn()
  const unsubscribe = subscribeAccountChanges(changed, vi.fn())
  try {
    for (const listener of tabSyncListeners) {
      listener({ type: 'AUTH_CHANGED', id: 'logout-msg', account: null, persisted: true })
    }
    expect(changed).toHaveBeenCalledOnce()
    expect(changed).toHaveBeenCalledWith({ type: 'AUTH_CHANGED', id: 'logout-msg', account: null, persisted: true })
    expect(prev.id).not.toBe('logout-msg')
  } finally { unsubscribe() }
})
