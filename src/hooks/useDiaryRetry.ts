import { useEffect } from 'react'
import { getAllDrafts, subscribeDraftChanges } from '../lib/draftStorage'
import { subscribeSyncQueueChanges, type SyncQueueManager } from '../lib/syncQueue'
import { isRecoveryOnly } from './useAutoSave'
import { useEvent } from './useEvent'

const RETRY_MS = 5_000
const S3_RETRY_MAX_MS = 300_000

interface RetryOptions {
  isSignedIn: boolean
  freshListLoaded: boolean
  email: string | null
  syncQueue: SyncQueueManager
  replayDrafts: () => Promise<void>
  setQueueError: (failed: boolean) => void
  setS3QueueError: (failed: boolean) => void
}

// A transient failure can leave work pending even while the browser stays
// online. Only submitted drafts and queued operations should keep polling.
export function useDiaryRetry({
  isSignedIn, freshListLoaded, email, syncQueue, replayDrafts, setQueueError, setS3QueueError,
}: RetryOptions) {
  const replay = useEvent(replayDrafts)
  useEffect(() => {
    if (freshListLoaded) void replay().catch(() => {})
  }, [freshListLoaded, replay])

  useEffect(() => {
    if (!isSignedIn) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let s3Delay = RETRY_MS
    let due = Infinity
    const schedule = (delay = RETRY_MS) => {
      const next = Date.now() + delay
      if (stopped || (timer !== undefined && next >= due)) return
      clearTimeout(timer)
      due = next
      timer = setTimeout(poll, delay)
    }
    const wake = (delay = RETRY_MS) => {
      s3Delay = RETRY_MS
      schedule(delay)
    }
    const onOnline = () => {
      wake()
      void replay().catch(() => {})
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        wake(0)
        void replay().catch(() => {})
      }
    }
    const pending = async () => {
      const drafts = await getAllDrafts(email ?? undefined).catch(() => [])
      if (stopped) return
      if (drafts.some(draft => !draft.conflicted && !isRecoveryOnly(draft))) return 'drive'
      const items = await syncQueue.getPending()
      if (stopped) return
      if (!items.length) setQueueError(false)
      const mirror = items.some(item => item.type === 'S3_REMOVE' || item.type === 'S3_SAVE')
      if (!mirror) setS3QueueError(false)
      const drive = items.some(item => item.type === 'REMOVE' || item.type === 'SAVE')
      return drive ? 'drive' : mirror ? 'mirror' : undefined
    }
    const poll = async () => {
      timer = undefined
      if (stopped || !navigator.onLine) return
      try {
        if (!await pending()) return
        await replay()
        const remaining = await pending()
        if (!remaining) return
        // An S3 outage must not delay unrelated Drive work.
        s3Delay = remaining === 'mirror' ? Math.min(s3Delay * 2, S3_RETRY_MAX_MS) : RETRY_MS
        schedule(s3Delay)
      } catch {
        if (!stopped) setQueueError(true)
        schedule()
      }
    }
    schedule()
    const unsubscribe = subscribeDraftChanges(event => {
      if (event?.kind === 'put' && (event.draft.conflicted || isRecoveryOnly(event.draft))) return
      wake()
    })
    const unsubscribeQueue = subscribeSyncQueueChanges(added => {
      if (added === 'S3_SAVE' || added === 'S3_REMOVE') wake(0)
      else if (added) wake()
      else schedule()
    })
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stopped = true
      clearTimeout(timer)
      unsubscribe()
      unsubscribeQueue()
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [isSignedIn, email, syncQueue, replay, setQueueError, setS3QueueError])
}
