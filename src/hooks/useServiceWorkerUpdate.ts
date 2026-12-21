import { useEffect, useRef } from 'react'

export interface ServiceWorkerUpdateHandle {
  triggerUpdateCheck: () => void
}

// Only discover updates. Native waiting covers every controlled window,
// including suspended PWAs that cannot acknowledge a cross-tab handshake.
export function useServiceWorkerUpdate(): ServiceWorkerUpdateHandle {
  const registration = useRef<ServiceWorkerRegistration | null>(null)

  function triggerUpdateCheck() {
    if (navigator.onLine === false) return
    void registration.current?.update().catch(() => {
      // A failed check leaves the installed version intact. Retry on resume.
    })
  }

  useEffect(() => {
    if (import.meta.env.DEV || !navigator.serviceWorker) return
    let cancelled = false
    void navigator.serviceWorker.ready.then(reg => {
      if (!cancelled) registration.current = reg
    })
    function resume() {
      if (document.visibilityState === 'visible') triggerUpdateCheck()
    }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', triggerUpdateCheck)
    return () => {
      cancelled = true
      registration.current = null
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', triggerUpdateCheck)
    }
  }, [])

  return { triggerUpdateCheck }
}
