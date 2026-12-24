import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { StrictMode } from 'react'
import {
  SILENT_RELOAD_HIDDEN_MS,
  UPDATE_CHECK_INTERVAL_MS,
  useServiceWorkerUpdate,
} from '../../src/hooks/useServiceWorkerUpdate'

describe('silent worker discovery and guarded resume updates', () => {
  const postMessage = vi.fn()
  const update = vi.fn(async () => {})
  const reload = vi.fn()
  let controllerChangeListeners: Array<() => void> = []

  const dispatchControllerChange = () => {
    for (const listener of [...controllerChangeListeners]) listener()
  }

  beforeEach(() => {
    controllerChangeListeners = []
    vi.useFakeTimers()
    vi.stubEnv('DEV', false)
    vi.stubGlobal('navigator', {
      onLine: true,
      serviceWorker: {
        ready: Promise.resolve({ update, waiting: { postMessage } }),
        addEventListener: vi.fn((type: string, listener: () => void) => {
          if (type === 'controllerchange') controllerChangeListeners.push(listener)
        }),
        removeEventListener: vi.fn((type: string, listener: () => void) => {
          if (type === 'controllerchange') {
            controllerChangeListeners = controllerChangeListeners.filter(fn => fn !== listener)
          }
        }),
      },
    })
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, reload },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('checks on resume and version mismatch without activating on short switches', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const { result, unmount } = renderHook(() => useServiceWorkerUpdate(), { wrapper: StrictMode })
    await navigator.serviceWorker.ready
    document.dispatchEvent(new Event('visibilitychange'))
    expect(update).not.toHaveBeenCalled()

    vi.advanceTimersByTime(SILENT_RELOAD_HIDDEN_MS - 1000)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    result.current.triggerUpdateCheck()
    expect(update).toHaveBeenCalledTimes(2)
    expect(postMessage).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()

    unmount()
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('online'))
    expect(update).toHaveBeenCalledTimes(2)
  })

  it('retries after reconnect and tolerates update failures', async () => {
    const { result, unmount } = renderHook(() => useServiceWorkerUpdate())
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

  it('polls periodically only while visible', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const { unmount } = renderHook(() => useServiceWorkerUpdate())
    await navigator.serviceWorker.ready
    vi.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS)
    expect(update).not.toHaveBeenCalled()

    visibility.mockReturnValue('visible')
    vi.advanceTimersByTime(UPDATE_CHECK_INTERVAL_MS)
    expect(update).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('requests linger-skip-waiting after long hidden pause when clean and reloads once on controllerchange', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const { unmount } = renderHook(() => useServiceWorkerUpdate({ canReload: () => true }))
    await navigator.serviceWorker.ready

    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(SILENT_RELOAD_HIDDEN_MS)

    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledWith({ type: 'linger-skip-waiting' })
    expect(reload).not.toHaveBeenCalled()

    dispatchControllerChange()
    dispatchControllerChange()
    expect(reload).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('does not request activation or reload when dirty or local mode blocks reload', async () => {
    let clean = false
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const { unmount } = renderHook(() => useServiceWorkerUpdate({ canReload: () => clean }))
    await navigator.serviceWorker.ready

    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(SILENT_RELOAD_HIDDEN_MS)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(postMessage).not.toHaveBeenCalled()

    // Now allow initial request, then turn dirty before controllerchange arrives.
    clean = true
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(SILENT_RELOAD_HIDDEN_MS)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(postMessage).toHaveBeenCalledTimes(1)

    clean = false
    dispatchControllerChange()
    expect(reload).not.toHaveBeenCalled()
    unmount()
  })
})
