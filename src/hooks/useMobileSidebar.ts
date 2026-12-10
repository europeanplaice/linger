import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

const MOBILE_MEDIA_QUERY = '(max-width: 640px)'
const EDGE_SWIPE_GUARD_PX = 24
const TAP_SLOP_PX = 10
const PINCH_ZOOM_THRESHOLD = 1.05
const EXIT_CONFIRM_TIMEOUT_MS = 2500

export interface SidebarHistoryState {
  grassPufferSidebar?: boolean
  grassPufferExitGuard?: boolean
}

export function isMobileLayout(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(MOBILE_MEDIA_QUERY).matches
}

function dismissActiveTextCursor() {
  const activeElement = document.activeElement
  if (!(activeElement instanceof HTMLElement)) return

  if (activeElement instanceof HTMLInputElement || activeElement instanceof HTMLTextAreaElement) {
    const wasReadOnly = activeElement.readOnly
    activeElement.readOnly = true
    try {
      activeElement.setSelectionRange(0, 0)
    } catch {
      // Some input types do not support text selection.
    }
    activeElement.blur()
    requestAnimationFrame(() => {
      activeElement.readOnly = wasReadOnly
    })
  } else {
    activeElement.blur()
  }

  window.getSelection()?.removeAllRanges()
}

function hasSidebarHistoryState(): boolean {
  return Boolean((history.state as SidebarHistoryState | null)?.grassPufferSidebar)
}

function hasExitGuardState(): boolean {
  return Boolean((history.state as SidebarHistoryState | null)?.grassPufferExitGuard)
}

function canPopHistoryEntry(): boolean {
  return typeof window !== 'undefined' && window.history.length > 1
}

function isPinchZoomed(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.visualViewport?.scale === 'number' &&
    window.visualViewport.scale > PINCH_ZOOM_THRESHOLD
  )
}

function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return target.closest('button, a, input, select, label, summary, [role="button"], [role="link"]') !== null
}

/**
 * Manages mobile sidebar drawer visibility, temporary back-to-close browser
 * history entries, hash-only (`replaceState`) date URL updates, and mobile
 * edge-swipe / back-exit guards so swiping near the screen edge never exits
 * the app unintentionally.
 */
export function useMobileSidebar(currentDate: string) {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [exitPromptOpen, setExitPromptOpen] = useState(false)
  const sidebarOpenRef = useRef(false)
  const currentDateRef = useRef(currentDate)
  currentDateRef.current = currentDate
  const pendingSidebarPopRef = useRef(false)
  const pendingDateHashRef = useRef<string | null>(null)
  const reopenAfterPopRef = useRef(false)
  const exitGuardActiveRef = useRef(hasExitGuardState())
  const exitConfirmPendingRef = useRef(false)
  const exitConfirmTimerRef = useRef<number | null>(null)

  const clearExitPrompt = useCallback(() => {
    if (exitConfirmTimerRef.current !== null) {
      window.clearTimeout(exitConfirmTimerRef.current)
      exitConfirmTimerRef.current = null
    }
    exitConfirmPendingRef.current = false
    setExitPromptOpen(false)
  }, [])

  const armExitGuard = useCallback(() => {
    if (!isMobileLayout()) return
    if (exitConfirmPendingRef.current || pendingSidebarPopRef.current || sidebarOpenRef.current) return
    if (hasExitGuardState() || hasSidebarHistoryState()) {
      exitGuardActiveRef.current = hasExitGuardState()
      return
    }
    history.pushState({ grassPufferExitGuard: true } as SidebarHistoryState, '')
    exitGuardActiveRef.current = true
  }, [])

  useEffect(() => {
    sidebarOpenRef.current = sidebarOpen
  }, [sidebarOpen])

  useLayoutEffect(() => {
    if (!sidebarOpen || !isMobileLayout()) return
    dismissActiveTextCursor()
  }, [sidebarOpen])

  useEffect(() => () => {
    if (exitConfirmTimerRef.current !== null) {
      window.clearTimeout(exitConfirmTimerRef.current)
    }
  }, [])

  // Prevent browser edge-swipe back/forward on touch devices (notably iOS Safari)
  // while keeping buttons, links, and textarea tap-to-focus responsive.
  useEffect(() => {
    let pendingTextareaTap: { target: HTMLTextAreaElement; x: number; y: number } | null = null

    const onTouchStart = (e: TouchEvent) => {
      pendingTextareaTap = null
      if (!isMobileLayout() || e.touches.length !== 1 || isPinchZoomed()) return
      const t = e.touches[0]
      if (t.clientX >= EDGE_SWIPE_GUARD_PX && t.clientX <= window.innerWidth - EDGE_SWIPE_GUARD_PX) return
      if (isInteractiveControl(e.target)) return
      e.preventDefault()
      if (e.target instanceof HTMLTextAreaElement) {
        pendingTextareaTap = { target: e.target, x: t.clientX, y: t.clientY }
      }
    }

    const onTouchEnd = (e: TouchEvent) => {
      const pending = pendingTextareaTap
      pendingTextareaTap = null
      if (!pending) return
      const t = e.changedTouches[0]
      if (!t) return
      if (Math.hypot(t.clientX - pending.x, t.clientY - pending.y) < TAP_SLOP_PX) {
        pending.target.focus()
      }
    }

    const onTouchCancel = () => {
      pendingTextareaTap = null
    }

    document.addEventListener('touchstart', onTouchStart, { passive: false })
    document.addEventListener('touchend', onTouchEnd, { passive: true })
    document.addEventListener('touchcancel', onTouchCancel, { passive: true })
    return () => {
      document.removeEventListener('touchstart', onTouchStart)
      document.removeEventListener('touchend', onTouchEnd)
      document.removeEventListener('touchcancel', onTouchCancel)
    }
  }, [])

  // Arm a single user-activated exit guard on mobile so an accidental OS
  // edge-back swipe shows a confirmation toast instead of exiting immediately.
  useEffect(() => {
    if (isMobileLayout() && navigator.userActivation?.hasBeenActive) {
      armExitGuard()
    }

    const onUserActivity = () => {
      if (!isMobileLayout()) return
      if (exitConfirmPendingRef.current) clearExitPrompt()
      armExitGuard()
    }

    const onHashChange = () => {
      exitGuardActiveRef.current = hasExitGuardState()
    }

    window.addEventListener('pointerdown', onUserActivity, { capture: true })
    window.addEventListener('keydown', onUserActivity, { capture: true })
    window.addEventListener('hashchange', onHashChange)
    return () => {
      window.removeEventListener('pointerdown', onUserActivity, { capture: true })
      window.removeEventListener('keydown', onUserActivity, { capture: true })
      window.removeEventListener('hashchange', onHashChange)
    }
  }, [armExitGuard, clearExitPrompt])

  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      const state = event.state as SidebarHistoryState | null
      const hadExitGuard = exitGuardActiveRef.current
      exitGuardActiveRef.current = Boolean(state?.grassPufferExitGuard)

      if (pendingSidebarPopRef.current) {
        pendingSidebarPopRef.current = false
        const pendingDate = pendingDateHashRef.current
        pendingDateHashRef.current = null
        if (pendingDate) {
          history.replaceState(history.state, '', '#' + pendingDate)
          exitGuardActiveRef.current = hasExitGuardState()
        }
        if (reopenAfterPopRef.current) {
          reopenAfterPopRef.current = false
          if (sidebarOpenRef.current && !hasSidebarHistoryState()) {
            history.pushState({ grassPufferSidebar: true } as SidebarHistoryState, '')
          }
          return
        }
        sidebarOpenRef.current = false
        setSidebarOpen(false)
        return
      }

      if (sidebarOpenRef.current) {
        sidebarOpenRef.current = false
        setSidebarOpen(false)
        return
      }

      if (state?.grassPufferSidebar) {
        // Browser forward landed on a leftover sidebar marker; clear it and keep
        // the URL hash aligned with the currently displayed entry.
        setSidebarOpen(false)
        history.replaceState(null, '', '#' + currentDateRef.current)
        exitGuardActiveRef.current = false
        return
      }

      if (hadExitGuard && !state?.grassPufferExitGuard && isMobileLayout()) {
        history.replaceState(history.state, '', '#' + currentDateRef.current)
        clearExitPrompt()
        exitConfirmPendingRef.current = true
        setExitPromptOpen(true)
        exitConfirmTimerRef.current = window.setTimeout(() => {
          exitConfirmTimerRef.current = null
          exitConfirmPendingRef.current = false
          setExitPromptOpen(false)
        }, EXIT_CONFIRM_TIMEOUT_MS)
      }
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [clearExitPrompt])

  const openSidebar = useCallback(() => {
    if (sidebarOpenRef.current) return
    clearExitPrompt()
    if (pendingSidebarPopRef.current) {
      sidebarOpenRef.current = true
      setSidebarOpen(true)
      reopenAfterPopRef.current = true
      return
    }
    armExitGuard()
    sidebarOpenRef.current = true
    setSidebarOpen(true)
    if (!hasSidebarHistoryState()) {
      history.pushState({ grassPufferSidebar: true } as SidebarHistoryState, '')
    }
  }, [armExitGuard, clearExitPrompt])

  const closeSidebar = useCallback(() => {
    sidebarOpenRef.current = false
    reopenAfterPopRef.current = false
    setSidebarOpen(false)
    if (!pendingSidebarPopRef.current && hasSidebarHistoryState()) {
      pendingDateHashRef.current = null
      if (canPopHistoryEntry()) {
        pendingSidebarPopRef.current = true
        history.back()
      } else {
        history.replaceState(null, '', window.location.pathname + window.location.search + window.location.hash)
        exitGuardActiveRef.current = false
      }
    }
  }, [])

  const navigateDateUrl = useCallback((date: string) => {
    currentDateRef.current = date
    clearExitPrompt()
    sidebarOpenRef.current = false
    reopenAfterPopRef.current = false
    setSidebarOpen(false)
    if (pendingSidebarPopRef.current) {
      pendingDateHashRef.current = date
      return
    }
    if (hasSidebarHistoryState() && canPopHistoryEntry()) {
      pendingDateHashRef.current = date
      pendingSidebarPopRef.current = true
      history.back()
      return
    }
    pendingDateHashRef.current = null
    const nextState = hasSidebarHistoryState() ? null : history.state
    history.replaceState(nextState, '', '#' + date)
    exitGuardActiveRef.current = hasExitGuardState()
  }, [clearExitPrompt])

  return {
    sidebarOpen,
    exitPromptOpen,
    dismissExitPrompt: clearExitPrompt,
    openSidebar,
    closeSidebar,
    navigateDateUrl,
  }
}
