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
  let originalUserActivationDescriptor: PropertyDescriptor | undefined
  let mobileMatches = true

  beforeEach(() => {
    mobileMatches = true
    originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(window, 'matchMedia')
    originalUserActivationDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userActivation')
      ?? Object.getOwnPropertyDescriptor(navigator, 'userActivation')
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
    window.history.replaceState(null, '', '/')
    if (originalMatchMediaDescriptor) {
      Object.defineProperty(window, 'matchMedia', originalMatchMediaDescriptor)
    } else {
      delete (window as { matchMedia?: unknown }).matchMedia
    }
    if (originalUserActivationDescriptor) {
      Object.defineProperty(navigator, 'userActivation', originalUserActivationDescriptor)
    } else {
      delete (navigator as { userActivation?: unknown }).userActivation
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

  it('arms the mobile exit guard only on active user activation and clears prompt on forward/dismiss', () => {
    vi.useFakeTimers()
    let active = false
    Object.defineProperty(navigator, 'userActivation', {
      configurable: true,
      get: () => ({ isActive: active, hasBeenActive: active }),
    })

    const { result, rerender } = renderHook(({ date }) => useMobileSidebar(date), {
      initialProps: { date: '2026-12-01' },
    })
    expect(window.history.state).toBeNull()

    // pointerdown without active userActivation does not arm the guard.
    act(() => {
      window.dispatchEvent(new Event('pointerdown'))
    })
    expect(window.history.state).toBeNull()

    // pointerup / touchend with active userActivation arms the guard once.
    active = true
    act(() => {
      window.dispatchEvent(new Event('pointerup'))
    })
    expect(window.history.state).toEqual({ grassPufferExitGuard: true })

    act(() => {
      result.current.navigateDateUrl('2026-12-02')
    })
    rerender({ date: '2026-12-02' })
    expect(window.history.state).toEqual({ grassPufferExitGuard: true })

    // First back pops exit guard, keeps current date hash, and shows prompt.
    act(() => {
      window.history.replaceState(null, '', '/#2026-12-01')
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
    })
    expect(result.current.exitPromptOpen).toBe(true)
    expect(window.location.hash).toBe('#2026-12-02')

    // Browser forward back onto exit guard clears prompt and syncs hash.
    act(() => {
      window.history.replaceState({ grassPufferExitGuard: true }, '', '/#2026-12-01')
      window.dispatchEvent(new PopStateEvent('popstate', { state: { grassPufferExitGuard: true } }))
    })
    expect(result.current.exitPromptOpen).toBe(false)
    expect(window.location.hash).toBe('#2026-12-02')

    // Popping again re-shows prompt, and dismissExitPrompt hides it immediately.
    act(() => {
      window.history.replaceState(null, '', '/#2026-12-02')
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
    })
    expect(result.current.exitPromptOpen).toBe(true)
    act(() => {
      result.current.dismissExitPrompt()
    })
    expect(result.current.exitPromptOpen).toBe(false)

    // Subsequent activation re-arms the exit guard; timer also auto-clears.
    act(() => {
      window.dispatchEvent(new Event('touchend'))
    })
    expect(window.history.state).toEqual({ grassPufferExitGuard: true })

    act(() => {
      window.history.replaceState(null, '', '/#2026-12-02')
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
    })
    expect(result.current.exitPromptOpen).toBe(true)
    act(() => {
      vi.advanceTimersByTime(2500)
    })
    expect(result.current.exitPromptOpen).toBe(false)
  })

  it('prevents iOS-style edge swipe touchstart on outer margins and overlay while preserving textarea, dialogs, sidebar, and controls', () => {
    const editorMargin = document.createElement('div')
    const overlay = document.createElement('div')
    overlay.className = 'sidebar-overlay'
    overlay.setAttribute('role', 'button')
    const textarea = document.createElement('textarea')
    const button = document.createElement('button')
    const option = document.createElement('li')
    option.setAttribute('role', 'option')
    const sidebar = document.createElement('aside')
    sidebar.className = 'sidebar'
    const sidebarInner = document.createElement('div')
    sidebar.appendChild(sidebarInner)
    const dialog = document.createElement('dialog')
    const dialogInner = document.createElement('div')
    dialog.appendChild(dialogInner)
    document.body.appendChild(editorMargin)
    document.body.appendChild(overlay)
    document.body.appendChild(textarea)
    document.body.appendChild(button)
    document.body.appendChild(option)
    document.body.appendChild(sidebar)
    document.body.appendChild(dialog)

    renderHook(() => useMobileSidebar('2026-12-01'))

    // Outer 16px margin and overlay block Safari edge swipe.
    expect(dispatchDocTouch(editorMargin, 'touchstart', 10, 200).defaultPrevented).toBe(true)
    expect(dispatchDocTouch(editorMargin, 'touchstart', window.innerWidth - 10, 200).defaultPrevented).toBe(true)
    expect(dispatchDocTouch(overlay, 'touchstart', window.innerWidth - 8, 200).defaultPrevented).toBe(true)

    // Non-edge touch is never blocked.
    expect(dispatchDocTouch(editorMargin, 'touchstart', 120, 200).defaultPrevented).toBe(false)

    // Textarea, buttons, ARIA options, sidebar, and dialogs are never blocked.
    expect(dispatchDocTouch(textarea, 'touchstart', 10, 200).defaultPrevented).toBe(false)
    expect(dispatchDocTouch(button, 'touchstart', 10, 20).defaultPrevented).toBe(false)
    expect(dispatchDocTouch(option, 'touchstart', 10, 200).defaultPrevented).toBe(false)
    expect(dispatchDocTouch(sidebarInner, 'touchstart', 10, 200).defaultPrevented).toBe(false)
    expect(dispatchDocTouch(dialogInner, 'touchstart', 10, 200).defaultPrevented).toBe(false)

    editorMargin.remove()
    overlay.remove()
    textarea.remove()
    button.remove()
    option.remove()
    sidebar.remove()
    dialog.remove()
  })

  it('does not arm mobile exit guard or intercept edge touches on desktop layout', () => {
    mobileMatches = false
    const div = document.createElement('div')
    document.body.appendChild(div)

    renderHook(() => useMobileSidebar('2026-12-01'))

    act(() => {
      window.dispatchEvent(new Event('pointerup'))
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

  it('pushes editorFocus marker on focus, blurs on 1st back while keeping exitGuard, and warns on 2nd back', () => {
    const textarea = document.createElement('textarea')
    textarea.className = 'editor-textarea'
    textarea.value = 'writing'
    document.body.appendChild(textarea)

    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))
    act(() => {
      textarea.focus()
    })
    expect(window.history.state).toEqual({ grassPufferEditorFocus: true })

    // 1st back pops editorFocus onto exitGuard and blurs without showing the exit prompt.
    act(() => {
      window.history.replaceState({ grassPufferExitGuard: true }, '', '/#2026-12-01')
      window.dispatchEvent(new PopStateEvent('popstate', { state: { grassPufferExitGuard: true } }))
    })
    expect(document.activeElement).not.toBe(textarea)
    expect(result.current.exitPromptOpen).toBe(false)
    expect(window.history.state).toEqual({ grassPufferExitGuard: true })

    // 2nd back consumes exitGuard and shows the exit warning instead of exiting silently.
    act(() => {
      window.history.replaceState(null, '', '/#2026-11-30')
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
    })
    expect(result.current.exitPromptOpen).toBe(true)
    expect(window.location.hash).toBe('#2026-12-01')
    textarea.remove()
  })

  it('does not blur editor textarea on mobile back while IME composition is active', () => {
    const textarea = document.createElement('textarea')
    textarea.className = 'editor-textarea'
    textarea.value = 'にほ'
    document.body.appendChild(textarea)

    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))
    act(() => {
      textarea.focus()
      window.dispatchEvent(new Event('compositionstart'))
      window.history.replaceState({ grassPufferExitGuard: true }, '', '/#2026-12-01')
      window.dispatchEvent(new PopStateEvent('popstate', { state: { grassPufferExitGuard: true } }))
    })

    expect(document.activeElement).toBe(textarea)
    expect(result.current.exitPromptOpen).toBe(false)
    expect(window.history.state).toEqual({ grassPufferExitGuard: true })

    act(() => {
      window.dispatchEvent(new Event('compositionend'))
    })
    textarea.remove()
  })

  it('shows exit prompt on mobile back when focused editor textarea is readOnly', () => {
    const textarea = document.createElement('textarea')
    textarea.className = 'editor-textarea'
    textarea.readOnly = true
    document.body.appendChild(textarea)
    textarea.focus()
    window.history.replaceState({ grassPufferExitGuard: true }, '', '/#2026-12-01')

    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))
    act(() => {
      window.history.replaceState(null, '', '/#2026-11-30')
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
    })

    expect(result.current.exitPromptOpen).toBe(true)
    expect(window.location.hash).toBe('#2026-12-01')
    textarea.remove()
  })

  it('replaces editorFocus marker with sidebar marker when opening sidebar while editing', () => {
    const textarea = document.createElement('textarea')
    textarea.className = 'editor-textarea'
    textarea.value = 'writing'
    document.body.appendChild(textarea)

    const { result } = renderHook(() => useMobileSidebar('2026-12-01'))
    act(() => {
      textarea.focus()
    })
    expect(window.history.state).toEqual({ grassPufferEditorFocus: true })

    act(() => {
      result.current.openSidebar()
    })
    expect(result.current.sidebarOpen).toBe(true)
    expect(window.history.state).toEqual({ grassPufferSidebar: true })
    expect(document.activeElement).not.toBe(textarea)

    // 1st back closes sidebar onto exitGuard, 2nd back shows exit prompt.
    act(() => {
      window.history.replaceState({ grassPufferExitGuard: true }, '', '/#2026-12-01')
      window.dispatchEvent(new PopStateEvent('popstate', { state: { grassPufferExitGuard: true } }))
    })
    expect(result.current.sidebarOpen).toBe(false)
    expect(result.current.exitPromptOpen).toBe(false)

    act(() => {
      window.history.replaceState(null, '', '/#2026-12-01')
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
    })
    expect(result.current.exitPromptOpen).toBe(true)
    textarea.remove()
  })
})
