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
  vi.mocked(apiFetch).mockReset()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function trackSockets() {
  const sockets: TestSocket[] = []
  class TestSocket extends EventTarget {
    constructor(readonly url: URL) {
      super()
      sockets.push(this)
    }
    close(code: number) {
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
