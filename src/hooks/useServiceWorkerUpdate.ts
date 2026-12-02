import { useEffect, useRef, useState } from 'react'
import { useLatestRef } from './useEvent'

export interface ServiceWorkerUpdateHandle {
  triggerUpdateCheck: () => void
  updatePending: boolean
  dismissUpdate: () => void
  applyUpdate: () => void
}

interface WaitingVersionInfo {
  deployVersion: string | null
  cacheName: string | null
}

const DISMISSED_SW_VERSION_KEY = 'linger_dismissed_sw_version'
const VERSION_QUERY_TIMEOUT_MS = 500

function readDismissedVersion(): string | null {
  try {
    return sessionStorage.getItem(DISMISSED_SW_VERSION_KEY)
  } catch {
    return null
  }
}

function writeDismissedVersion(version: string): void {
  try {
    sessionStorage.setItem(DISMISSED_SW_VERSION_KEY, version)
  } catch {
    /* Ignore storage failures in restricted contexts. */
  }
}

function readWaitingVersion(worker: ServiceWorker): Promise<WaitingVersionInfo | null> {
  if (typeof MessageChannel === 'undefined') return Promise.resolve(null)
  return new Promise(resolve => {
    const channel = new MessageChannel()
    const timer = setTimeout(() => {
      channel.port1.onmessage = null
      resolve(null)
    }, VERSION_QUERY_TIMEOUT_MS)

    channel.port1.onmessage = event => {
      clearTimeout(timer)
      channel.port1.onmessage = null
      const data = event.data as { deployVersion?: unknown; cacheName?: unknown } | null | undefined
      resolve({
        deployVersion: typeof data?.deployVersion === 'string' ? data.deployVersion : null,
        cacheName: typeof data?.cacheName === 'string' ? data.cacheName : null,
      })
    }

    try {
      worker.postMessage({ type: 'linger-get-version' }, [channel.port2])
    } catch {
      clearTimeout(timer)
      channel.port1.onmessage = null
      resolve(null)
    }
  })
}

function isSameDeployVersion(waitingDeployVersion: string | null): boolean {
  const current = typeof __DEPLOY_VERSION__ === 'string' ? __DEPLOY_VERSION__ : ''
  return Boolean(
    waitingDeployVersion
    && current
    && current !== 'dev'
    && waitingDeployVersion !== 'dev'
    && waitingDeployVersion !== '__DEPLOY_VERSION__'
    && waitingDeployVersion === current,
  )
}

export function useServiceWorkerUpdate(editorDirty: boolean, sessionActive = false): ServiceWorkerUpdateHandle {
  const regRef = useRef<ServiceWorkerRegistration | null>(null)
  // Reloading discards in-memory credentials as well as unsaved edits.
  const reloadBlocked = useLatestRef(editorDirty || sessionActive)
  const editorDirtyRef = useLatestRef(editorDirty)
  const [updatePending, setUpdatePending] = useState(false)
  const applyUpdateRef = useRef<() => void>(() => {})
  const waitingVersionKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (!('serviceWorker' in navigator) || import.meta.env.DEV) return
    const sw = navigator.serviceWorker
    if (!sw) return
    let cancelled = false
    let activating = false
    let reloadReady = false
    let reloaded = false
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined
    let manualUpdate = false
    let checkedWorker: ServiceWorker | null = null
    let updateAvailable = false
    const listeners: (() => void)[] = []

    function canReload() {
      return !cancelled && (manualUpdate ? !editorDirtyRef.current : !reloadBlocked.current && document.visibilityState === 'hidden')
    }

    function finishActivation() {
      reloadReady = true
      clearTimeout(fallbackTimer)
      // Activation may finish after the user returned, started typing, or
      // signed in. Keep the update ready for a later safe opportunity.
      if (!canReload() || reloaded) return
      reloaded = true
      window.location.reload()
    }

    function maybeApply() {
      if (!updateAvailable || !canReload() || reloaded) return
      if (reloadReady) { finishActivation(); return }
      if (activating) return
      const waiting = regRef.current?.waiting
      if (!waiting) return
      activating = true
      fallbackTimer = setTimeout(finishActivation, 4000)
      sw.addEventListener('controllerchange', finishActivation, { once: true })
      listeners.push(() => sw.removeEventListener('controllerchange', finishActivation))
      waiting.postMessage('SKIP_WAITING')
    }

    async function inspectWaiting(worker: ServiceWorker) {
      if (cancelled || checkedWorker === worker) return
      checkedWorker = worker
      const info = await readWaitingVersion(worker)
      if (cancelled || checkedWorker !== worker) return
      if (isSameDeployVersion(info?.deployVersion ?? null)) {
        updateAvailable = false
        waitingVersionKeyRef.current = null
        setUpdatePending(false)
        return
      }
      updateAvailable = true
      const versionKey = info?.cacheName || info?.deployVersion || null
      waitingVersionKeyRef.current = versionKey
      const dismissed = versionKey !== null && readDismissedVersion() === versionKey
      setUpdatePending(!dismissed)
      maybeApply()
    }

    applyUpdateRef.current = () => {
      if (editorDirtyRef.current) return
      manualUpdate = true
      maybeApply()
    }

    function watchRegistration(reg: ServiceWorkerRegistration) {
      if (cancelled) return
      regRef.current = reg
      if (reg.waiting) {
        void inspectWaiting(reg.waiting)
      }
      const onUpdateFound = () => {
        const installing = reg.installing
        if (!installing) return
        const onStateChange = () => {
          if (!cancelled && installing.state === 'installed' && sw.controller) {
            void inspectWaiting(installing)
          }
        }
        installing.addEventListener('statechange', onStateChange)
        listeners.push(() => installing.removeEventListener('statechange', onStateChange))
      }
      reg.addEventListener('updatefound', onUpdateFound)
      listeners.push(() => reg.removeEventListener('updatefound', onUpdateFound))
    }

    sw.ready.then(watchRegistration)

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        regRef.current?.update()
      } else {
        maybeApply()
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      cancelled = true
      regRef.current = null
      waitingVersionKeyRef.current = null
      document.removeEventListener('visibilitychange', handleVisibility)
      listeners.forEach(remove => remove())
      applyUpdateRef.current = () => {}
      clearTimeout(fallbackTimer)
    }
  }, [reloadBlocked, editorDirtyRef])

  return {
    triggerUpdateCheck: () => regRef.current?.update(),
    updatePending,
    dismissUpdate: () => {
      if (waitingVersionKeyRef.current) writeDismissedVersion(waitingVersionKeyRef.current)
      setUpdatePending(false)
    },
    applyUpdate: () => applyUpdateRef.current(),
  }
}
