import { useEffect, useRef } from 'react'

export const SILENT_RELOAD_HIDDEN_MS = 30 * 60 * 1000
export const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000

export interface ServiceWorkerUpdateOptions {
  canReload?: () => boolean
  hiddenThresholdMs?: number
  checkIntervalMs?: number
}

export interface ServiceWorkerUpdateHandle {
  triggerUpdateCheck: () => void
}

// Discover updates silently. Only ask a waiting worker to skip waiting on a
// resume after a long background pause when the page is clean; the worker
// itself enforces that at most one controlled window is open, and we recheck
// canReload on controllerchange in case editing started in the meantime.
export function useServiceWorkerUpdate(options: ServiceWorkerUpdateOptions = {}): ServiceWorkerUpdateHandle {
  const {
    canReload,
    hiddenThresholdMs = SILENT_RELOAD_HIDDEN_MS,
    checkIntervalMs = UPDATE_CHECK_INTERVAL_MS,
  } = options
  const registration = useRef<ServiceWorkerRegistration | null>(null)
  const canReloadRef = useRef<() => boolean>(canReload ?? (() => true))
  const hiddenAtRef = useRef<number | null>(null)
  const pendingReloadRef = useRef(false)
  const refreshingRef = useRef(false)

  useEffect(() => {
    canReloadRef.current = canReload ?? (() => true)
  }, [canReload])

  function triggerUpdateCheck() {
    if (navigator.onLine === false) return
    void registration.current?.update().catch(() => {
      // A failed check leaves the installed version intact. Retry on resume.
    })
  }

  useEffect(() => {
    if (import.meta.env.DEV || !navigator.serviceWorker) return
    let cancelled = false
    if (document.visibilityState === 'hidden') {
      hiddenAtRef.current = Date.now()
    }
    void navigator.serviceWorker.ready.then(reg => {
      if (!cancelled) registration.current = reg
    })
    function onControllerChange() {
      if (!pendingReloadRef.current || refreshingRef.current) return
      // Recheck cleanliness: typing may have started after posting skip-waiting.
      if (!canReloadRef.current()) {
        pendingReloadRef.current = false
        return
      }
      refreshingRef.current = true
      window.location.reload()
    }
    function onVisibilityChange() {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now()
        return
      }
      if (document.visibilityState !== 'visible') return
      const hiddenAt = hiddenAtRef.current
      hiddenAtRef.current = null
      triggerUpdateCheck()
      const waiting = registration.current?.waiting
      if (
        waiting
        && hiddenAt !== null
        && Date.now() - hiddenAt >= hiddenThresholdMs
        && !refreshingRef.current
        && canReloadRef.current()
      ) {
        pendingReloadRef.current = true
        waiting.postMessage({ type: 'linger-skip-waiting' })
      }
    }
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') triggerUpdateCheck()
    }, checkIntervalMs)
    navigator.serviceWorker.addEventListener?.('controllerchange', onControllerChange)
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('online', triggerUpdateCheck)
    return () => {
      cancelled = true
      registration.current = null
      window.clearInterval(intervalId)
      navigator.serviceWorker.removeEventListener?.('controllerchange', onControllerChange)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('online', triggerUpdateCheck)
    }
  }, [hiddenThresholdMs, checkIntervalMs])

  return { triggerUpdateCheck }
}
