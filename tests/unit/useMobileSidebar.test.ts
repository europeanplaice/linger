import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isMobileLayout, useMobileSidebar } from '../../src/hooks/useMobileSidebar'

function dispatchDocTouch(target: EventTarget, type: string, x: number, y = 200): Event {
  const e = new Event(type, { bubbles: true, cancelable: true }) as Event & {
    touches: { clientX: number; clientY: number }[]
    changedTouches: { clientX: number; clientY: number }[]
  }
  const point = { clientX: x, clientY: y }
  e.touches = type === 'touchend' || type === 'touchcancel' ? [] : [point]
  e.changedTouches = [point]
  target.dispatchEvent(e)
  return e
}

describe('useMobileSidebar', () => {
  let originalMatchMediaDescriptor: PropertyDescriptor | undefined
  let mobileMatches = true

  beforeEach(() => {
    mobileMatches = true
    originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(window, 'matchMedia')
    window.history.replaceState(null, '', '/#2026-12-01')
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: mobileMatches && query === '(max-width: 640px)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    if (originalMatchMediaDescriptor) {
      Object.defineProperty(window, 'matchMedia', originalMatchMediaDescriptor)
    } else {
      delete (window as { matchMedia?: unknown }).matchMedia
    }
    vi.restoreAllMocks()
  })

  it('updates date hash with replaceState without adding browser history entries', () => {
    const initialLength = window.history.length
    const pushSpy = vi.spyOn(window.history, 'pushState')
    const replaceSpy = vi.spyOn(window.history, 'replaceState')

    const { result } = renderHook(({ date }) => useMobileSidebar(date), {
      initialProps: { date: '2026-12-01' },
    })

    act(() => {
      result.current.navigateDateUrl('2026-12-02')
      result.current.navigateDateUrl('2026-12-03')
    })

    expect(pushSpy).not.toHaveBeenCalled()
    expect(replaceSpy).toHaveBeenCalledTimes(2)
    expect(window.location.hash).toBe('#2026-12-03')
    expect(window.history.length).toBe(initialLength)
  })

  it('opens the sidebar idempotently, arms the exit guard, and closes on popstate', () => {
    const pushSpy = vi.spyOn(window.history, 'pushState')
    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))

    act(() => {
      result.current.openSidebar()
      result.current.openSidebar()
    })
    expect(result.current.sidebarOpen).toBe(true)
    expect(pushSpy).toHaveBeenNthCalledWith(1, { grassPufferExitGuard: true }, '')
    expect(pushSpy).toHaveBeenNthCalledWith(2, { grassPufferSidebar: true }, '')

    act(() => {
      window.history.replaceState({ grassPufferExitGuard: true }, '', '/#2026-12-01')
      window.dispatchEvent(new PopStateEvent('popstate', { state: { grassPufferExitGuard: true } }))
    })
    expect(result.current.sidebarOpen).toBe(false)
    expect(result.current.exitPromptOpen).toBe(false)
    expect(window.location.hash).toBe('#2026-12-01')
  })

  it('closes an open sidebar via history.back in closeSidebar and preserves the hash', async () => {
    const backSpy = vi.spyOn(window.history, 'back')
    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))

    act(() => {
      result.current.openSidebar()
    })
    expect(result.current.sidebarOpen).toBe(true)

    await act(async () => {
      const popPromise = new Promise<void>(resolve => {
        window.addEventListener('popstate', () => resolve(), { once: true })
      })
      result.current.closeSidebar()
      await popPromise
    })

    expect(backSpy).toHaveBeenCalledTimes(1)
    expect(result.current.sidebarOpen).toBe(false)
    expect(result.current.exitPromptOpen).toBe(false)
    expect(window.location.hash).toBe('#2026-12-01')
    expect(window.history.state).toEqual({ grassPufferExitGuard: true })
  })

  it('pops the temporary sidebar entry via history.back and applies the new date hash while keeping exit guard', async () => {
    const backSpy = vi.spyOn(window.history, 'back')
    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))

    act(() => {
      result.current.openSidebar()
    })
    expect(result.current.sidebarOpen).toBe(true)
    expect(window.history.state).toEqual({ grassPufferSidebar: true })

    await act(async () => {
      const popPromise = new Promise<void>(resolve => {
        window.addEventListener('popstate', () => resolve(), { once: true })
      })
      result.current.navigateDateUrl('2026-12-05')
      await popPromise
    })

    expect(backSpy).toHaveBeenCalledTimes(1)
    expect(result.current.sidebarOpen).toBe(false)
    expect(window.location.hash).toBe('#2026-12-05')
    expect(window.history.state).toEqual({ grassPufferExitGuard: true })
  })

  it('keeps the sidebar open if reopened while closeSidebar popstate is still in flight', async () => {
    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))

    act(() => {
      result.current.openSidebar()
    })

    await act(async () => {
      const popPromise = new Promise<void>(resolve => {
        window.addEventListener('popstate', () => resolve(), { once: true })
      })
      result.current.closeSidebar()
      result.current.openSidebar()
      await popPromise
    })

    expect(result.current.sidebarOpen).toBe(true)
    expect(window.history.state).toEqual({ grassPufferSidebar: true })
  })

  it('handles stale sidebar state safely when history.length <= 1', () => {
    const lengthSpy = vi.spyOn(window.history, 'length', 'get').mockReturnValue(1)
    const backSpy = vi.spyOn(window.history, 'back')
    window.history.replaceState({ grassPufferSidebar: true }, '', '/#2026-12-01')

    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))

    act(() => {
      result.current.navigateDateUrl('2026-12-08')
    })

    expect(lengthSpy).toHaveBeenCalled()
    expect(backSpy).not.toHaveBeenCalled()
    expect(window.location.hash).toBe('#2026-12-08')
    expect(window.history.state).toBeNull()
  })

  it('clears a leftover forward sidebar marker and restores the active date hash', () => {
    renderHook(() => useMobileSidebar('2026-12-05'))

    act(() => {
      window.history.replaceState({ grassPufferSidebar: true }, '', '/#2026-12-01')
      window.dispatchEvent(new PopStateEvent('popstate', { state: { grassPufferSidebar: true } }))
    })

    expect(window.history.state).toBeNull()
    expect(window.location.hash).toBe('#2026-12-05')
  })

  it('arms a 1-step mobile exit guard on user interaction and shows exitPromptOpen on back', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))

    act(() => {
      window.dispatchEvent(new Event('pointerdown'))
    })
    expect(window.history.state).toEqual({ grassPufferExitGuard: true })

    act(() => {
      result.current.navigateDateUrl('2026-12-02')
    })
    expect(window.history.state).toEqual({ grassPufferExitGuard: true })

    act(() => {
      window.history.replaceState(null, '', '/#2026-12-01')
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
    })
    expect(result.current.exitPromptOpen).toBe(true)
    expect(window.location.hash).toBe('#2026-12-02')

    act(() => {
      vi.advanceTimersByTime(2500)
    })
    expect(result.current.exitPromptOpen).toBe(false)

    // Subsequent interaction re-arms the exit guard.
    act(() => {
      window.dispatchEvent(new Event('pointerdown'))
    })
    expect(window.history.state).toEqual({ grassPufferExitGuard: true })
  })

  it('prevents iOS-style edge swipe touchstart on non-interactive mobile targets and preserves textarea tap focus', () => {
    const textarea = document.createElement('textarea')
    const button = document.createElement('button')
    document.body.appendChild(textarea)
    document.body.appendChild(button)
    const focusSpy = vi.spyOn(textarea, 'focus')

    renderHook(() => useMobileSidebar('2026-12-01'))

    const leftEdgeTap = dispatchDocTouch(textarea, 'touchstart', 10, 200)
    expect(leftEdgeTap.defaultPrevented).toBe(true)
    dispatchDocTouch(textarea, 'touchend', 12, 201)
    expect(focusSpy).toHaveBeenCalledTimes(1)

    const rightEdgeSwipe = dispatchDocTouch(textarea, 'touchstart', window.innerWidth - 10, 200)
    expect(rightEdgeSwipe.defaultPrevented).toBe(true)
    dispatchDocTouch(textarea, 'touchend', window.innerWidth - 80, 200)
    expect(focusSpy).toHaveBeenCalledTimes(1)

    const centerTouch = dispatchDocTouch(textarea, 'touchstart', 120, 200)
    expect(centerTouch.defaultPrevented).toBe(false)

    const edgeButtonTap = dispatchDocTouch(button, 'touchstart', 16, 20)
    expect(edgeButtonTap.defaultPrevented).toBe(false)

    textarea.remove()
    button.remove()
  })

  it('does not arm mobile exit guard or intercept edge touches on desktop layout', () => {
    mobileMatches = false
    const div = document.createElement('div')
    document.body.appendChild(div)

    renderHook(() => useMobileSidebar('2026-12-01'))

    act(() => {
      window.dispatchEvent(new Event('pointerdown'))
    })
    expect(window.history.state).toBeNull()

    const edgeTouch = dispatchDocTouch(div, 'touchstart', 10, 200)
    expect(edgeTouch.defaultPrevented).toBe(false)
    div.remove()
  })

  it('blurs active textarea when opening the sidebar on mobile layout', () => {
    expect(isMobileLayout()).toBe(true)
    const textarea = document.createElement('textarea')
    textarea.value = 'draft'
    document.body.appendChild(textarea)
    textarea.focus()
    expect(document.activeElement).toBe(textarea)

    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))
    act(() => {
      result.current.openSidebar()
    })

    expect(document.activeElement).not.toBe(textarea)
    textarea.remove()
  })

  it('does not call history.back in closeSidebar if no sidebar history marker is active', () => {
    const backSpy = vi.spyOn(window.history, 'back')
    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))

    act(() => {
      result.current.closeSidebar()
    })

    expect(backSpy).not.toHaveBeenCalled()
  })
})
