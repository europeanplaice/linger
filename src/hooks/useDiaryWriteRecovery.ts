import { useCallback, useEffect, useRef, useState } from 'react'
import { DeletionReviewRequired, keepUpdatedEntry, recoverDiaryWrites, type DeletionReview } from '../api/diaryWrites'
import { DriveHttpError, TokenExpiredError } from '../api/driveClient'
import { broadcastMessage, subscribeTabSync } from '../utils/tabSync'
import { useEvent } from './useEvent'

export function useDiaryWriteRecovery(account: string | null, connected: boolean, onRecovered: () => void, onExpired: () => void) {
  const [reviews, setReviews] = useState<DeletionReview[]>([])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const confirmation = useRef<AbortController | null>(null)
  const refresh = useEvent(onRecovered)
  const expire = useEvent(onExpired)
  const report = useCallback((review: DeletionReview) => {
    setReviews(previous => [...previous.filter(item => item.date !== review.date), review])
  }, [])

  useEffect(() => {
    setReviews([])
    setFailed(null)
    setBusy(false)
    return () => {
      confirmation.current?.abort()
      confirmation.current = null
    }
  }, [account])

  useEffect(() => {
    if (!account) return
    return subscribeTabSync(event => {
      if (event.type !== 'DIARY_UPDATED' && event.type !== 'DIARY_REMOVED') return
      setReviews(previous => previous.filter(item => item.date !== event.date))
      setFailed(previous => previous === event.date ? null : previous)
    })
  }, [account])

  useEffect(() => {
    if (!connected || !account) return
    const controller = new AbortController()
    let retry: ReturnType<typeof setTimeout> | undefined
    const check = async () => {
      try {
        const { recovered, active, reviews } = await recoverDiaryWrites(controller.signal)
        if (controller.signal.aborted) return
        reviews.forEach(report)
        if (recovered) refresh()
        if (active) retry = setTimeout(check, 61_000)
      } catch (error) {
        if (!controller.signal.aborted && error instanceof TokenExpiredError) expire()
        // Every write also checks its own pending record.
      }
    }
    void check()
    return () => {
      controller.abort()
      clearTimeout(retry)
    }
  }, [account, connected, report, refresh, expire])

  const keep = async (review: DeletionReview) => {
    if (!account || confirmation.current || !reviews.includes(review)) return
    const controller = new AbortController()
    confirmation.current = controller
    setBusy(true)
    setFailed(null)
    try {
      await keepUpdatedEntry(review, controller.signal)
      if (controller.signal.aborted) return
      setReviews(previous => previous.filter(item => item.pending !== review.pending))
      broadcastMessage({ type: 'DIARY_UPDATED', date: review.date })
      refresh()
    } catch (error) {
      if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
      if (error instanceof TokenExpiredError) return expire()
      if (error instanceof DriveHttpError && error.status === 404) {
        setReviews(previous => previous.filter(item => item.pending !== review.pending))
        broadcastMessage({ type: 'DIARY_REMOVED', date: review.date })
        refresh()
        return
      }
      if (error instanceof DeletionReviewRequired) report(error.review)
      setFailed(review.date)
    } finally {
      if (confirmation.current === controller) {
        confirmation.current = null
        setBusy(false)
      }
    }
  }

  return { reviews, report, keep, busy, failed }
}
