import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useServiceWorkerUpdate } from '../../src/hooks/useServiceWorkerUpdate'
import { StrictMode, createElement } from 'react'

const UPDATE_BANNER_DELAY = 30 * 60 * 1000 // 30 minutes

interface MockWorkerOptions {
  deployVersion?: string | null
  cacheName?: string | null
  replyToVersion?: boolean
}

class MockServiceWorker extends EventTarget {
  state = 'installing'
  postMessage = vi.fn((data: unknown, transfer?: unknown[]) => {
    if (
      this.replyToVersion
      && typeof data === 'object'
      && data !== null
      && (data as { type?: string }).type === 'linger-get-version'
      && Array.isArray(transfer)
      && transfer[0]
    ) {
      const port = transfer[0] as MessagePort
      port.postMessage({ deployVersion: this.deployVersion, cacheName: this.cacheName })
    }
  })
  private deployVersion: string | null
  private cacheName: string | null
  private replyToVersion: boolean

  constructor(options: MockWorkerOptions = {}) {
    super()
    this.deployVersion = options.deployVersion === undefined ? 'new-version' : options.deployVersion
    this.cacheName = options.cacheName === undefined ? 'linger-new' : options.cacheName
    this.replyToVersion = options.replyToVersion ?? true
  }
}

class MockRegistration extends EventTarget {
  waiting: MockServiceWorker | null = null
  installing: MockServiceWorker | null = null
  update = vi.fn()
}

function makeMockContainer(reg: MockRegistration, hasController = true) {
  const et = new EventTarget()
  return Object.assign(et, {
    controller: hasController ? {} : null,
    ready: Promise.resolve(reg),
  })
}

let originalDEV: boolean

beforeEach(() => {
  originalDEV = import.meta.env.DEV
  ;(import.meta.env as Record<string, unknown>).DEV = false
  sessionStorage.clear()
  vi.stubGlobal('location', { reload: vi.fn() })
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  vi.useFakeTimers()
})

afterEach(() => {
  ;(import.meta.env as Record<string, unknown>).DEV = originalDEV
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('useServiceWorkerUpdate', () => {
  it('does not interrupt a visible page when a delayed update finishes installing', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    const reg = new MockRegistration()
    const installing = new MockServiceWorker()
    const container = makeMockContainer(reg)
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
    renderHook(() => useServiceWorkerUpdate(false))
    await act(async () => {})
    act(() => { reg.installing = installing; reg.dispatchEvent(new Event('updatefound')) })
    act(() => {
      installing.state = 'installed'
      reg.waiting = installing
      installing.dispatchEvent(new Event('statechange'))
    })
    expect(installing.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')
    act(() => { vi.advanceTimersByTime(5000) })
    expect(window.location.reload).not.toHaveBeenCalled()
  })

  it.each([
    ['typing', 'controllerchange'], ['typing', 'timeout'],
    ['authentication', 'controllerchange'], ['authentication', 'timeout'],
  ])('postpones a delayed %s reload on %s until a safe opportunity', async (block, completion) => {
    const reg = new MockRegistration()
    reg.waiting = new MockServiceWorker()
    const container = makeMockContainer(reg)
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
    const { rerender } = renderHook(({ dirty, active }) => useServiceWorkerUpdate(dirty, active), {
      initialProps: { dirty: false, active: false },
    })
    await act(async () => {})
    await act(async () => { rerender({ dirty: block === 'typing', active: block === 'authentication' }) })
    act(() => {
      reg.waiting = null
      if (completion === 'controllerchange') container.dispatchEvent(new Event('controllerchange'))
      vi.advanceTimersByTime(5000)
    })
    expect(window.location.reload).not.toHaveBeenCalled()
    await act(async () => { rerender({ dirty: false, active: false }) })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(window.location.reload).toHaveBeenCalledOnce()
  })

  it('preserves authentication even when an idle tab is hidden', async () => {
    const reg = new MockRegistration()
    reg.waiting = new MockServiceWorker()
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: makeMockContainer(reg) })
    const { result } = renderHook(() => useServiceWorkerUpdate(false, true))
    await act(async () => {})
    act(() => { document.dispatchEvent(new Event('visibilitychange')); vi.advanceTimersByTime(UPDATE_BANNER_DELAY) })
    expect(reg.waiting.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')
    expect(window.location.reload).not.toHaveBeenCalled()
    expect(result.current.updatePending).toBe(true)
  })

  it('does not reload a page that becomes visible during activation', async () => {
    const reg = new MockRegistration()
    reg.waiting = new MockServiceWorker()
    const container = makeMockContainer(reg)
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
    renderHook(() => useServiceWorkerUpdate(false))
    await act(async () => {})
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    act(() => { container.dispatchEvent(new Event('controllerchange')); vi.advanceTimersByTime(5000) })
    expect(window.location.reload).not.toHaveBeenCalled()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(window.location.reload).toHaveBeenCalledOnce()
  })

  it('observes updates after StrictMode replays effect setup', async () => {
    const reg = new MockRegistration()
    const container = makeMockContainer(reg)
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
    const { result } = renderHook(() => useServiceWorkerUpdate(false), {
      wrapper: ({ children }) => createElement(StrictMode, null, children),
    })
    await act(async () => {})
    act(() => { result.current.triggerUpdateCheck() })
    expect(reg.update).toHaveBeenCalledOnce()
  })

  it('cancels activation callbacks and timers on unmount', async () => {
    const reg = new MockRegistration()
    reg.waiting = new MockServiceWorker()
    const container = makeMockContainer(reg)
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
    const { unmount } = renderHook(() => useServiceWorkerUpdate(false))
    await act(async () => {})
    unmount()
    act(() => { container.dispatchEvent(new Event('controllerchange')); vi.advanceTimersByTime(5000) })
    expect(window.location.reload).not.toHaveBeenCalled()
  })

  describe('apply on startup', () => {
    it('posts SKIP_WAITING when a waiting SW is present and not dirty', async () => {
      const reg = new MockRegistration()
      const waiting = new MockServiceWorker()
      reg.waiting = waiting
      const container = makeMockContainer(reg)
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
      renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      expect(waiting.postMessage).toHaveBeenCalledWith('SKIP_WAITING')

      act(() => { container.dispatchEvent(new Event('controllerchange')) })
      expect(window.location.reload).toHaveBeenCalledTimes(1)
    })

    it('does not apply on startup when dirty', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      renderHook(() => useServiceWorkerUpdate(true))
      await act(async () => {})

      expect(reg.waiting.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')
    })
  })

  describe('dirty state transition', () => {
    it('does NOT auto-apply when dirty goes false — apply only happens on hidden', async () => {
      const reg = new MockRegistration()
      const waiting = new MockServiceWorker()
      reg.waiting = waiting
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const { rerender } = renderHook(
        ({ dirty }: { dirty: boolean }) => useServiceWorkerUpdate(dirty),
        { initialProps: { dirty: true } },
      )
      await act(async () => {})
      expect(waiting.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')

      await act(async () => { rerender({ dirty: false }) })
      expect(waiting.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')
    })
  })

  describe('apply on hidden', () => {
    it('applies when tab becomes hidden after SW arrived while dirty', async () => {
      const reg = new MockRegistration()
      const installing = new MockServiceWorker()
      const container = makeMockContainer(reg, true)
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })

      const { rerender } = renderHook(
        ({ dirty }: { dirty: boolean }) => useServiceWorkerUpdate(dirty),
        { initialProps: { dirty: true } },
      )
      await act(async () => {})

      // New SW arrives while user is editing — maybeApply blocked by dirty
      act(() => {
        reg.installing = installing
        reg.dispatchEvent(new Event('updatefound'))
      })
      await act(async () => {
        installing.state = 'installed'
        reg.waiting = installing
        installing.dispatchEvent(new Event('statechange'))
      })
      expect(installing.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')

      // User saves (dirty → false) but stays on the tab — still no apply
      await act(async () => { rerender({ dirty: false }) })
      expect(installing.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')

      // User leaves the tab — apply happens now
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })

      expect(installing.postMessage).toHaveBeenCalledWith('SKIP_WAITING')
    })

    it('does not apply when tab becomes hidden but dirty', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      renderHook(() => useServiceWorkerUpdate(true))
      await act(async () => {})

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })

      expect(reg.waiting!.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')
    })
  })

  describe('visibilitychange visible', () => {
    it('calls reg.update() but does not apply when tab becomes visible', async () => {
      const reg = new MockRegistration()
      const waiting = new MockServiceWorker()
      reg.waiting = waiting
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      waiting.postMessage.mockClear()

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })

      expect(reg.update).toHaveBeenCalledTimes(1)
      expect(waiting.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')
    })

    it('removes the visibilitychange listener on unmount', async () => {
      const reg = new MockRegistration()
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const { unmount } = renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})
      unmount()

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })

      expect(reg.update).not.toHaveBeenCalled()
    })
  })

  describe('updatefound / statechange', () => {
    it('applies when a new SW reaches installed state and not dirty', async () => {
      const reg = new MockRegistration()
      const installing = new MockServiceWorker()
      const container = makeMockContainer(reg, true)
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
      renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      act(() => {
        reg.installing = installing
        reg.dispatchEvent(new Event('updatefound'))
      })
      await act(async () => {
        installing.state = 'installed'
        reg.waiting = installing
        installing.dispatchEvent(new Event('statechange'))
      })

      expect(installing.postMessage).toHaveBeenCalledWith('SKIP_WAITING')
    })

    it('does not apply on first install when no existing controller', async () => {
      const reg = new MockRegistration()
      const installing = new MockServiceWorker()
      const container = makeMockContainer(reg, false)
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
      renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      act(() => {
        reg.installing = installing
        reg.dispatchEvent(new Event('updatefound'))
      })
      await act(async () => {
        installing.state = 'installed'
        reg.waiting = installing
        installing.dispatchEvent(new Event('statechange'))
      })

      expect(installing.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')
      expect(window.location.reload).not.toHaveBeenCalled()
    })
  })

  describe('triggerUpdateCheck', () => {
    it('calls reg.update() immediately when invoked', async () => {
      const reg = new MockRegistration()
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const { result } = renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      act(() => { result.current.triggerUpdateCheck() })

      expect(reg.update).toHaveBeenCalledTimes(1)
    })

    it('does nothing if registration is not yet available', () => {
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: undefined,
      })
      const { result } = renderHook(() => useServiceWorkerUpdate(false))
      expect(() => result.current.triggerUpdateCheck()).not.toThrow()
    })
  })

  describe('updatePending banner', () => {
    it('shows a waiting update immediately', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const { result } = renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      expect(result.current.updatePending).toBe(true)
    })

    it('sets updatePending=true after 30 minutes when a waiting SW is present', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const { result } = renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      act(() => { vi.advanceTimersByTime(UPDATE_BANNER_DELAY) })

      expect(result.current.updatePending).toBe(true)
    })

    it('does not set updatePending when no waiting SW after 30 minutes', async () => {
      const reg = new MockRegistration()
      // No waiting SW
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const { result } = renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      act(() => { vi.advanceTimersByTime(UPDATE_BANNER_DELAY) })

      expect(result.current.updatePending).toBe(false)
    })

    it('sets updatePending=true when a new SW arrives and 30 minutes pass', async () => {
      const reg = new MockRegistration()
      const installing = new MockServiceWorker()
      const container = makeMockContainer(reg, true)
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
      const { result } = renderHook(() => useServiceWorkerUpdate(true))
      await act(async () => {})

      // New SW arrives while user is editing
      act(() => {
        reg.installing = installing
        reg.dispatchEvent(new Event('updatefound'))
      })
      await act(async () => {
        installing.state = 'installed'
        reg.waiting = installing
        installing.dispatchEvent(new Event('statechange'))
      })

      act(() => { vi.advanceTimersByTime(UPDATE_BANNER_DELAY) })

      expect(result.current.updatePending).toBe(true)
    })

    it('ignores sw.ready resolution after unmount (cancelled flag)', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      let resolveReady!: (r: MockRegistration) => void
      const readyPromise = new Promise<MockRegistration>((res) => { resolveReady = res })
      const container = Object.assign(new EventTarget(), {
        controller: {},
        ready: readyPromise,
      })
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })

      const { result, unmount } = renderHook(() => useServiceWorkerUpdate(false))
      unmount()

      // sw.ready resolves after unmount
      await act(async () => { resolveReady(reg) })
      act(() => { vi.advanceTimersByTime(UPDATE_BANNER_DELAY) })

      expect(result.current.updatePending).toBe(false)
    })

    it('dismissUpdate resets updatePending to false', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const { result } = renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      act(() => { vi.advanceTimersByTime(UPDATE_BANNER_DELAY) })
      expect(result.current.updatePending).toBe(true)

      act(() => { result.current.dismissUpdate() })
      expect(result.current.updatePending).toBe(false)
    })
  })

  describe('manual update', () => {
    it('activates and reloads a visible signed-in session when requested', async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      const container = makeMockContainer(reg)
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
      const { result } = renderHook(() => useServiceWorkerUpdate(false, true))
      await act(async () => {})
      act(() => { result.current.applyUpdate() })
      expect(reg.waiting.postMessage).toHaveBeenCalledWith('SKIP_WAITING')
      act(() => { container.dispatchEvent(new Event('controllerchange')) })
      expect(window.location.reload).toHaveBeenCalledOnce()
    })

    it('does not apply a manual update while edits are unsaved', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: makeMockContainer(reg) })
      const { result } = renderHook(() => useServiceWorkerUpdate(true, true))
      await act(async () => {})
      act(() => { result.current.applyUpdate() })
      expect(reg.waiting.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')
      expect(window.location.reload).not.toHaveBeenCalled()
    })
  })

  describe('reload safety', () => {
    it('reloads only once even if controllerchange fires multiple times', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      const container = makeMockContainer(reg)
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
      renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      act(() => {
        container.dispatchEvent(new Event('controllerchange'))
        container.dispatchEvent(new Event('controllerchange'))
      })
      expect(window.location.reload).toHaveBeenCalledTimes(1)
    })

    it('clears the fallback timeout when controllerchange fires', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      const container = makeMockContainer(reg)
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
      renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      act(() => { container.dispatchEvent(new Event('controllerchange')) })
      expect(window.location.reload).toHaveBeenCalledTimes(1)

      // Advance past the 4s fallback — should not reload again
      act(() => { vi.advanceTimersByTime(5000) })
      expect(window.location.reload).toHaveBeenCalledTimes(1)
    })

    it('reloads via fallback timeout if controllerchange never fires', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker()
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      act(() => { vi.advanceTimersByTime(4000) })
      expect(window.location.reload).toHaveBeenCalledTimes(1)
    })
  })

  describe('version filtering and dismissal persistence', () => {
    it('suppresses updatePending and auto-apply when waiting SW has the same deployVersion', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker({ deployVersion: 'test-version', cacheName: 'linger-same' })
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const { result } = renderHook(() => useServiceWorkerUpdate(false))
      await act(async () => {})

      expect(result.current.updatePending).toBe(false)
      expect(reg.waiting.postMessage).not.toHaveBeenCalledWith('SKIP_WAITING')
      expect(window.location.reload).not.toHaveBeenCalled()
    })

    it('falls back to updatePending=true when waiting SW does not respond within timeout', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker({ replyToVersion: false })
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const { result } = renderHook(() => useServiceWorkerUpdate(false, true))
      await act(async () => {})
      expect(result.current.updatePending).toBe(false)

      await act(async () => { vi.advanceTimersByTime(500) })
      expect(result.current.updatePending).toBe(true)
    })

    it.each(['dev', '__DEPLOY_VERSION__'])(
      'does not suppress update when waiting SW reports %s',
      async (deployVersion) => {
        const reg = new MockRegistration()
        reg.waiting = new MockServiceWorker({ deployVersion, cacheName: 'linger-other' })
        Object.defineProperty(navigator, 'serviceWorker', {
          configurable: true,
          value: makeMockContainer(reg),
        })
        const { result } = renderHook(() => useServiceWorkerUpdate(false, true))
        await act(async () => {})

        expect(result.current.updatePending).toBe(true)
      },
    )

    it('persists dismissal in sessionStorage per version and re-shows for a newer version', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker({ deployVersion: 'v2', cacheName: 'linger-v2' })
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const first = renderHook(() => useServiceWorkerUpdate(false, true))
      await act(async () => {})
      expect(first.result.current.updatePending).toBe(true)

      act(() => { first.result.current.dismissUpdate() })
      expect(first.result.current.updatePending).toBe(false)
      first.unmount()

      const second = renderHook(() => useServiceWorkerUpdate(false, true))
      await act(async () => {})
      expect(second.result.current.updatePending).toBe(false)
      second.unmount()

      reg.waiting = new MockServiceWorker({ deployVersion: 'v3', cacheName: 'linger-v3' })
      const third = renderHook(() => useServiceWorkerUpdate(false, true))
      await act(async () => {})
      expect(third.result.current.updatePending).toBe(true)
    })

    it('shows updatePending when a newer SW arrives after a same-version waiting SW was suppressed', async () => {
      const reg = new MockRegistration()
      reg.waiting = new MockServiceWorker({ deployVersion: 'test-version', cacheName: 'linger-same' })
      const installing = new MockServiceWorker({ deployVersion: 'v2', cacheName: 'linger-v2' })
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: makeMockContainer(reg),
      })
      const { result } = renderHook(() => useServiceWorkerUpdate(false, true))
      await act(async () => {})
      expect(result.current.updatePending).toBe(false)

      act(() => {
        reg.installing = installing
        reg.dispatchEvent(new Event('updatefound'))
      })
      await act(async () => {
        installing.state = 'installed'
        reg.waiting = installing
        installing.dispatchEvent(new Event('statechange'))
      })
      expect(result.current.updatePending).toBe(true)
    })
  })
})
