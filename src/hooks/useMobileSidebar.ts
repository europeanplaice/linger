import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { dateFromHash } from '../utils/date'
import { useLatestRef } from './useEvent'

const MOBILE_MEDIA_QUERY = '(max-width: 640px)'
const EDGE_SWIPE_GUARD_PX = 16
const PINCH_ZOOM_THRESHOLD = 1.05
const EXIT_CONFIRM_TIMEOUT_MS = 2500

export interface SidebarHistoryState {
  grassPufferSidebar?: boolean
  grassPufferExitGuard?: boolean
  grassPufferEditorFocus?: boolean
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

function isEditorTextareaFocused(): boolean {
  const active = document.activeElement
  return active instanceof HTMLTextAreaElement
    && active.classList.contains('editor-textarea')
    && !active.readOnly
}

function isEditableEditorTextarea(target: EventTarget | null): target is HTMLTextAreaElement {
  return target instanceof HTMLTextAreaElement
    && target.classList.contains('editor-textarea')
    && !target.readOnly
}

function hasSidebarHistoryState(): boolean {
  return Boolean((history.state as SidebarHistoryState | null)?.grassPufferSidebar)
}

function hasExitGuardState(): boolean {
  return Boolean((history.state as SidebarHistoryState | null)?.grassPufferExitGuard)
}

function hasEditorFocusHistoryState(): boolean {
  return Boolean((history.state as SidebarHistoryState | null)?.grassPufferEditorFocus)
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

function hasActiveUserActivation(): boolean {
  if (typeof navigator === 'undefined') return true
  const activation = (navigator as Navigator & {
    userActivation?: { isActive?: boolean; hasBeenActive?: boolean }
  }).userActivation
  if (!activation) return true
  return Boolean(activation.isActive)
}

function shouldBlockEdgeTouch(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true
  if (target.classList.contains('sidebar-overlay')) return true
  if (target.closest('.sidebar, dialog')) return false
  return target.closest(
    'button, a, input, select, textarea, label, summary, [role="button"], [role="link"], [role="option"], [role="tab"], [role="menuitem"], [role="switch"]',
  ) === null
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
  const currentDateRef = useLatestRef(currentDate)
  const pendingSidebarPopRef = useRef(false)
  const pendingDateHashRef = useRef<string | null>(null)
  const reopenAfterPopRef = useRef(false)
  const exitGuardActiveRef = useRef(hasExitGuardState())
  const editorFocusMarkerActiveRef = useRef(hasEditorFocusHistoryState())
  const pendingEditorFocusPopRef = useRef(false)
  const exitConfirmPendingRef = useRef(false)
  const exitConfirmTimerRef = useRef<number | null>(null)
  const isComposingRef = useRef(false)

  const clearExitPrompt = useCallback(() => {
    if (exitConfirmTimerRef.current !== null) {
      window.clearTimeout(exitConfirmTimerRef.current)
      exitConfirmTimerRef.current = null
    }
    exitConfirmPendingRef.current = false
    setExitPromptOpen(false)
  }, [])

  const armExitGuard = useCallback(() => {
    if (!isMobileLayout() || !hasActiveUserActivation()) return
    if (exitConfirmPendingRef.current || pendingSidebarPopRef.current || pendingEditorFocusPopRef.current || sidebarOpenRef.current) return
    if (hasExitGuardState() || hasSidebarHistoryState() || hasEditorFocusHistoryState()) {
      exitGuardActiveRef.current = hasExitGuardState()
      editorFocusMarkerActiveRef.current = hasEditorFocusHistoryState()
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

  // Prevent browser edge-swipe back/forward on non-interactive outer margins
  // and overlay (notably iOS Safari) without interfering with textarea caret,
  // text selection, dialogs, sidebar scrolling, or interactive controls.
  useEffect(() => {
    const onTouchStart = (e: TouchEvent) => {
      if (!isMobileLayout() || e.touches.length !== 1 || isPinchZoomed()) return
      const t = e.touches[0]
      if (t.clientX >= EDGE_SWIPE_GUARD_PX && t.clientX <= window.innerWidth - EDGE_SWIPE_GUARD_PX) return
      if (!shouldBlockEdgeTouch(e.target)) return
      e.preventDefault()
    }

    document.addEventListener('touchstart', onTouchStart, { passive: false })
    return () => {
      document.removeEventListener('touchstart', onTouchStart)
    }
  }, [])

  // Arm a single user-activated exit guard on mobile so an accidental OS
  // edge-back swipe shows a confirmation toast instead of exiting immediately.
  // Push only from activation-granting events (pointerup/touchend/keydown) so
  // Chromium's History Manipulation Intervention does not skip the guard.
  useEffect(() => {
    const onPointerDown = () => {
      if (exitConfirmPendingRef.current) clearExitPrompt()
    }

    const onUserActivation = () => {
      if (!isMobileLayout()) {
        if (exitConfirmPendingRef.current) clearExitPrompt()
        return
      }
      if (exitConfirmPendingRef.current) clearExitPrompt()
      armExitGuard()
    }

    const onHashChange = () => {
      exitGuardActiveRef.current = hasExitGuardState()
    }

    const mediaQuery = typeof window !== 'undefined' ? window.matchMedia(MOBILE_MEDIA_QUERY) : null
    const onViewportChange = () => {
      if (!isMobileLayout()) clearExitPrompt()
    }

    const onCompositionStart = () => { isComposingRef.current = true }
    const onCompositionEnd = () => { isComposingRef.current = false }

    const onFocusIn = (e: FocusEvent) => {
      if (!isMobileLayout() || !hasActiveUserActivation()) return
      if (sidebarOpenRef.current || exitConfirmPendingRef.current || pendingSidebarPopRef.current || pendingEditorFocusPopRef.current) return
      if (!isEditableEditorTextarea(e.target)) return
      armExitGuard()
      if (!hasEditorFocusHistoryState() && !hasSidebarHistoryState()) {
        history.pushState({ grassPufferEditorFocus: true } as SidebarHistoryState, '')
        editorFocusMarkerActiveRef.current = true
      }
    }

    const onFocusOut = (e: FocusEvent) => {
      if (!isEditableEditorTextarea(e.target)) return
      if (isEditableEditorTextarea(e.relatedTarget)) return
      if (!hasEditorFocusHistoryState() || pendingEditorFocusPopRef.current || pendingSidebarPopRef.current) return
      if (canPopHistoryEntry()) {
        pendingEditorFocusPopRef.current = true
        history.back()
      } else {
        history.replaceState({ grassPufferExitGuard: true } as SidebarHistoryState, '', '#' + currentDateRef.current)
        editorFocusMarkerActiveRef.current = false
        exitGuardActiveRef.current = true
      }
    }

    window.addEventListener('pointerdown', onPointerDown, { capture: true })
    window.addEventListener('pointerup', onUserActivation, { capture: true })
    window.addEventListener('touchend', onUserActivation, { capture: true })
    window.addEventListener('keydown', onUserActivation, { capture: true })
    window.addEventListener('compositionstart', onCompositionStart, { capture: true })
    window.addEventListener('compositionend', onCompositionEnd, { capture: true })
    window.addEventListener('focusin', onFocusIn, { capture: true })
    window.addEventListener('focusout', onFocusOut, { capture: true })
    window.addEventListener('hashchange', onHashChange)
    mediaQuery?.addEventListener?.('change', onViewportChange)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, { capture: true })
      window.removeEventListener('pointerup', onUserActivation, { capture: true })
      window.removeEventListener('touchend', onUserActivation, { capture: true })
      window.removeEventListener('keydown', onUserActivation, { capture: true })
      window.removeEventListener('compositionstart', onCompositionStart, { capture: true })
      window.removeEventListener('compositionend', onCompositionEnd, { capture: true })
      window.removeEventListener('focusin', onFocusIn, { capture: true })
      window.removeEventListener('focusout', onFocusOut, { capture: true })
      window.removeEventListener('hashchange', onHashChange)
      mediaQuery?.removeEventListener?.('change', onViewportChange)
    }
  }, [armExitGuard, clearExitPrompt])

  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      const state = event.state as SidebarHistoryState | null
      const hadExitGuard = exitGuardActiveRef.current
      const hadEditorFocus = editorFocusMarkerActiveRef.current
      exitGuardActiveRef.current = Boolean(state?.grassPufferExitGuard)
      editorFocusMarkerActiveRef.current = Boolean(state?.grassPufferEditorFocus)

      if (pendingEditorFocusPopRef.current) {
        pendingEditorFocusPopRef.current = false
        if (dateFromHash() !== currentDateRef.current) {
          history.replaceState(history.state, '', '#' + currentDateRef.current)
          exitGuardActiveRef.current = hasExitGuardState()
        }
        return
      }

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
        clearExitPrompt()
        setSidebarOpen(false)
        history.replaceState(null, '', '#' + currentDateRef.current)
        exitGuardActiveRef.current = false
        editorFocusMarkerActiveRef.current = false
        return
      }

      if (hadEditorFocus && !state?.grassPufferEditorFocus && isMobileLayout()) {
        // First back while editing pops only the editorFocus marker and leaves
        // the underlying exitGuard intact for the next back press.
        if (dateFromHash() !== currentDateRef.current) {
          history.replaceState(history.state, '', '#' + currentDateRef.current)
          exitGuardActiveRef.current = hasExitGuardState()
        }
        clearExitPrompt()
        if (isEditorTextareaFocused() && !isComposingRef.current) {
          dismissActiveTextCursor()
        }
        return
      }

      if (state?.grassPufferEditorFocus) {
        // Browser forward landed on a leftover editorFocus marker; clear it to
        // exitGuard so the next back press warns before leaving.
        clearExitPrompt()
        history.replaceState({ grassPufferExitGuard: true } as SidebarHistoryState, '', '#' + currentDateRef.current)
        editorFocusMarkerActiveRef.current = false
        exitGuardActiveRef.current = true
        return
      }

      if (state?.grassPufferExitGuard) {
        // Browser forward landed back on the exit guard; clear any stale prompt
        // and keep the URL hash aligned with the currently displayed entry.
        clearExitPrompt()
        if (dateFromHash() !== currentDateRef.current) {
          history.replaceState(history.state, '', '#' + currentDateRef.current)
        }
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
    if (hasEditorFocusHistoryState()) {
      editorFocusMarkerActiveRef.current = false
      sidebarOpenRef.current = true
      setSidebarOpen(true)
      history.replaceState({ grassPufferSidebar: true } as SidebarHistoryState, '')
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
