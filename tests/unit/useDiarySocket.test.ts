import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import { diaryCrypto } from '../../src/lib/diaryCrypto'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { apiFetch, TokenExpiredError } from '../../src/api/driveEntries'
import { useDiarySocket } from '../../src/hooks/useDiarySocket'

vi.mock('../../src/api/driveEntries', () => ({
  apiFetch: vi.fn(),
  TokenExpiredError: class TokenExpiredError extends Error {},
}))

afterEach(() => {
  cleanup()
  clearVaultKey()
  vi.mocked(apiFetch).mockReset()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function trackSockets() {
  const sockets: TestSocket[] = []
  class TestSocket extends EventTarget {
    static OPEN = 1
    readyState = 1
    sent: string[] = []
    constructor(readonly url: URL) {
      super()
      sockets.push(this)
    }
    send(data: string) {
      this.sent.push(data)
    }
    close(code: number) {
      this.readyState = 3
      this.dispatchEvent(new CloseEvent('close', { code }))
    }
  }
  vi.stubGlobal('WebSocket', TestSocket)
  return sockets
}

it('reconciles on each open and stops permanently when the server revokes the session', async () => {
  vi.useFakeTimers()
  vi.mocked(apiFetch)
    .mockResolvedValueOnce({ data: { connectionId: 'first' }, status: 200, accessToken: null })
    .mockResolvedValueOnce({ data: { connectionId: 'second' }, status: 200, accessToken: null })
  const sockets = trackSockets()
  const onOpen = vi.fn()
  const onEvent = vi.fn()
  renderHook(() => useDiarySocket('account', onEvent, onOpen))
  await act(async () => {})

  expect(sockets[0].url.search).toBe('?connection=first')
  act(() => sockets[0].dispatchEvent(new Event('open')))
  expect(onOpen).toHaveBeenCalledOnce()
  act(() => sockets[0].close(1006))
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
  expect(sockets[1].url.search).toBe('?connection=second')
  act(() => sockets[1].dispatchEvent(new Event('open')))
  expect(onOpen).toHaveBeenCalledTimes(2)

  act(() => sockets[1].close(4401))
  expect(onEvent).toHaveBeenCalledExactlyOnceWith({ type: 'SESSION_REVOKED' })
  window.dispatchEvent(new Event('online'))
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(sockets).toHaveLength(2)
})

it('retries a rejected ticket after credentials recover while the browser stays online', async () => {
  vi.useFakeTimers()
  vi.mocked(apiFetch)
    .mockResolvedValueOnce({ data: { connectionId: 'first' }, status: 200, accessToken: null })
    .mockRejectedValueOnce(new TokenExpiredError())
    .mockResolvedValueOnce({ data: { connectionId: 'recovered' }, status: 200, accessToken: null })
  const sockets = trackSockets()
  const onOpen = vi.fn()
  const onEvent = vi.fn()
  renderHook(() => useDiarySocket('account', onEvent, onOpen))
  await act(async () => {})

  act(() => sockets[0].dispatchEvent(new Event('open')))
  act(() => sockets[0].close(1006))
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
  expect(apiFetch).toHaveBeenCalledTimes(2)
  expect(sockets).toHaveLength(1)

  await act(async () => { await vi.advanceTimersByTimeAsync(1_999) })
  expect(apiFetch).toHaveBeenCalledTimes(2)
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(sockets).toHaveLength(2)
  expect(sockets[1].url.search).toBe('?connection=recovered')
  act(() => sockets[1].dispatchEvent(new Event('open')))
  expect(onOpen).toHaveBeenCalledTimes(2)
  expect(onEvent).not.toHaveBeenCalled()
})

it('tracks connected state, sends client messages, and dispatches new socket events', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce({ data: { connectionId: 'conn-1' }, status: 200, accessToken: null })
  const sockets = trackSockets()
  const onOpen = vi.fn()
  const onEvent = vi.fn()
  const { result } = renderHook(() => useDiarySocket('account', onEvent, onOpen))
  expect(result.current.connected).toBe(false)
  await act(async () => {})

  act(() => sockets[0].dispatchEvent(new Event('open')))
  expect(result.current.connected).toBe(true)

  await unlockVaultWithKey('account', new Uint8Array(32))
  act(() => result.current.send({ type: 'EDITING_STATE', date: '2026-12-01' }))
  await vi.waitFor(() => expect(sockets[0].sent).toHaveLength(1))
  expect(sockets[0].sent[0]).not.toContain('2026-12-01')
  const sealed = JSON.parse(sockets[0].sent[0]).date
  const payload = await diaryCrypto().seal('event', { type: 'DIARY_UPDATED', date: '2026-12-01' })
  sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'SEALED_DIARY', payload }) }))
  sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'EDITING_PRESENCE', dates: [sealed] }) }))
  await vi.waitFor(() => expect(onEvent).toHaveBeenCalledWith({ type: 'EDITING_PRESENCE', dates: ['2026-12-01'] }))
  expect(onEvent).toHaveBeenCalledWith({ type: 'DIARY_UPDATED', date: '2026-12-01' })
  onEvent.mockClear()

  const operationId = crypto.randomUUID()
  const events = [
    { type: 'CONNECTED_SESSIONS', count: 2 },
    { type: 'PASSKEYS_UPDATED', action: 'added' },
    { type: 'FOLDER_CHANGED' },
    { type: 'PREFERENCES_UPDATED' },
    { type: 'BULK_OPERATIONS_ACTIVE', operations: [{ operationId, kind: 'import' }] },
    { type: 'BULK_OPERATION_STARTED', operationId, kind: 'import' },
    { type: 'BULK_OPERATION_FINISHED', operationId, kind: 'import', count: 3 },
  ]
  for (const event of events) {
    act(() => sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) })))
  }
  await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(events.length))
  for (const event of events) expect(onEvent).toHaveBeenCalledWith(event)

  act(() => sockets[0].close(1006))
  expect(result.current.connected).toBe(false)
})
