import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

const MOBILE_MEDIA_QUERY = '(max-width: 640px)'

export interface SidebarHistoryState {
  grassPufferSidebar?: boolean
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

function canPopHistoryEntry(): boolean {
  return typeof window !== 'undefined' && window.history.length > 1
}

/**
 * Manages mobile sidebar drawer visibility, temporary back-to-close browser
 * history entries, and hash-only (`replaceState`) date URL updates so date
 * navigation never pollutes browser history.
 */
export function useMobileSidebar(currentDate: string) {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const sidebarOpenRef = useRef(false)
  const currentDateRef = useRef(currentDate)
  currentDateRef.current = currentDate
  const pendingSidebarPopRef = useRef(false)
  const pendingDateHashRef = useRef<string | null>(null)
  const reopenAfterPopRef = useRef(false)

  useEffect(() => {
    sidebarOpenRef.current = sidebarOpen
  }, [sidebarOpen])

  useLayoutEffect(() => {
    if (!sidebarOpen || !isMobileLayout()) return
    dismissActiveTextCursor()
  }, [sidebarOpen])

  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      const state = event.state as SidebarHistoryState | null
      if (pendingSidebarPopRef.current) {
        pendingSidebarPopRef.current = false
        const pendingDate = pendingDateHashRef.current
        pendingDateHashRef.current = null
        if (pendingDate) {
          history.replaceState(history.state, '', '#' + pendingDate)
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
      }
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  const openSidebar = useCallback(() => {
    if (sidebarOpenRef.current) return
    sidebarOpenRef.current = true
    setSidebarOpen(true)
    if (pendingSidebarPopRef.current) {
      reopenAfterPopRef.current = true
      return
    }
    if (!hasSidebarHistoryState()) {
      history.pushState({ grassPufferSidebar: true } as SidebarHistoryState, '')
    }
  }, [])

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
      }
    }
  }, [])

  const navigateDateUrl = useCallback((date: string) => {
    currentDateRef.current = date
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
  }, [])

  return {
    sidebarOpen,
    openSidebar,
    closeSidebar,
    navigateDateUrl,
  }
}
