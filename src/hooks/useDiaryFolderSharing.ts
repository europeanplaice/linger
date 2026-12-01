import { useCallback, useEffect, useRef, useState } from 'react'
import { getCurrentDiaryFolderSharing } from '../api/diaryFolders'
import type { DiaryFolderSharing } from '../types'

const POLL_CONNECTED_MS = 300_000
const POLL_DISCONNECTED_MS = 60_000

export interface UseDiaryFolderSharingOptions {
  socketConnected?: boolean
  onSharingDetected?: (sharing: DiaryFolderSharing) => void
}

export interface UseDiaryFolderSharingResult {
  sharing: DiaryFolderSharing | null
  applyRemoteSharing: (sharing: DiaryFolderSharing) => void
  recheck: () => void
}

export function useDiaryFolderSharing(userId: string | null, options: UseDiaryFolderSharingOptions = {}): UseDiaryFolderSharingResult {
  const { socketConnected = false, onSharingDetected } = options
  const [result, setResult] = useState<{ userId: string; sharing: DiaryFolderSharing | null } | null>(null)
  const onSharingDetectedRef = useRef(onSharingDetected)
  onSharingDetectedRef.current = onSharingDetected
  const controllerRef = useRef<AbortController | null>(null)
  const remoteRevision = useRef(0)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    if (!userId) return
    const controller = new AbortController()
    controllerRef.current = controller
    let checking = false
    let lastChecked = -Infinity
    const check = async () => {
      if (checking || document.visibilityState === 'hidden' || !navigator.onLine) return
      if (Date.now() - lastChecked < 5000) return
      checking = true
      lastChecked = Date.now()
      const revision = remoteRevision.current
      try {
        const sharing = await getCurrentDiaryFolderSharing(controller.signal)
        if (!controller.signal.aborted && revision === remoteRevision.current) {
          setResult(previous => previous?.userId === userId && previous.sharing === sharing ? previous : { userId, sharing })
          if (sharing) onSharingDetectedRef.current?.(sharing)
        }
      } catch {
        // Keep an existing warning through a connection failure.
      } finally { checking = false }
    }
    const onFocusOrVisible = () => { void check() }
    void check()
    const interval = window.setInterval(onFocusOrVisible, socketConnected ? POLL_CONNECTED_MS : POLL_DISCONNECTED_MS)
    window.addEventListener('focus', onFocusOrVisible)
    window.addEventListener('online', onFocusOrVisible)
    document.addEventListener('visibilitychange', onFocusOrVisible)
    return () => {
      controllerRef.current = null
      controller.abort()
      window.clearInterval(interval)
      window.removeEventListener('focus', onFocusOrVisible)
      window.removeEventListener('online', onFocusOrVisible)
      document.removeEventListener('visibilitychange', onFocusOrVisible)
    }
  }, [userId, socketConnected, revision])

  const applyRemoteSharing = useCallback((sharing: DiaryFolderSharing) => {
    if (!userId) return
    remoteRevision.current++
    setResult(previous => previous?.userId === userId && previous.sharing === sharing ? previous : { userId, sharing })
  }, [userId])

  const recheck = useCallback(() => {
    controllerRef.current?.abort()
    if (userId) setResult({ userId, sharing: 'unknown' })
    setRevision(v => v + 1)
  }, [userId])

  return {
    sharing: result?.userId === userId ? result.sharing : null,
    applyRemoteSharing,
    recheck,
  }
}
