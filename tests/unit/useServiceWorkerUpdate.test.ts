import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { StrictMode } from 'react'
import { useServiceWorkerUpdate } from '../../src/hooks/useServiceWorkerUpdate'

describe('silent worker discovery', () => {
  const postMessage = vi.fn()
  const update = vi.fn(async () => {})
  beforeEach(() => {
    vi.stubEnv('DEV', false)
    vi.stubGlobal('navigator', {
      onLine: true,
      serviceWorker: { ready: Promise.resolve({ update, waiting: { postMessage } }) },
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('checks on resume and version mismatch without activating a waiting worker', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const { result, unmount } = renderHook(useServiceWorkerUpdate, { wrapper: StrictMode })
    await navigator.serviceWorker.ready
    document.dispatchEvent(new Event('visibilitychange'))
    expect(update).not.toHaveBeenCalled()
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    result.current.triggerUpdateCheck()
    expect(update).toHaveBeenCalledTimes(2)
    expect(postMessage).not.toHaveBeenCalled()
    unmount()
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('online'))
    expect(update).toHaveBeenCalledTimes(2)
  })

  it('retries after reconnect and tolerates update failures', async () => {
    const { result, unmount } = renderHook(useServiceWorkerUpdate)
    await navigator.serviceWorker.ready
    Object.assign(navigator, { onLine: false })
    result.current.triggerUpdateCheck()
    expect(update).not.toHaveBeenCalled()
    Object.assign(navigator, { onLine: true })
    update.mockRejectedValueOnce(new Error('offline'))
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('online'))
    expect(update).toHaveBeenCalledTimes(2)
    expect(postMessage).not.toHaveBeenCalled()
    unmount()
  })
})
