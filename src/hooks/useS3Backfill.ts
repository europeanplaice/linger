import { useCallback, useEffect, useRef, useState } from 'react'
import type { BackfillProgress } from '../types'
import { continueS3Backfill, loadS3Settings } from '../api/s3Settings'
import { TokenExpiredError } from '../api/driveEntries'

const BACKFILL_POLL_CONNECTED_MS = 30_000
const BACKFILL_POLL_DISCONNECTED_MS = 5_000
const CHUNK_CONTINUE_DELAY_MS = 500

export interface UseS3BackfillResult {
  backfillProgress: BackfillProgress | null
  lastSyncError: string | null
  lastSyncErrorAt: string | null
  backfillActive: boolean
  // Called right after a first-time-enable save, a failed-entries retry, or a full
  // resync kicks off a server-side backfill — starts polling immediately instead of
  // waiting for the next scheduled settings load to notice the new progress record.
  startBackfill: () => void
  applySocketProgress: (progress: BackfillProgress | null, lastSyncError?: string | null, lastSyncErrorAt?: string | null) => void
  refreshSettings: () => void
}

// Drives S3 backfill progress from the open page. Each bounded chunk receives the
// current in-memory Google credentials from this tab; closing/reloading the page
// pauses the run until the user signs in again.
export function useS3Backfill(isSignedIn: boolean, onTokenExpired?: () => void, tokenExpired = false, socketConnected = false): UseS3BackfillResult {
  const [backfillProgress, setBackfillProgress] = useState<BackfillProgress | null>(null)
  const [lastSyncError, setLastSyncError] = useState<string | null>(null)
  const [lastSyncErrorAt, setLastSyncErrorAt] = useState<string | null>(null)
  const [backupEnabled, setBackupEnabled] = useState(false)
  // Set right after a backfill-starting action, before the server has had a chance to
  // write the first backfillProgress record — keeps polling started even though
  // backfillProgress is still null at that point. Cleared once any poll response arrives.
  const [expectingBackfill, setExpectingBackfill] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const chunkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (!isSignedIn || tokenExpired) return
    let cancelled = false
    loadS3Settings().then(settings => {
      if (cancelled || !settings) return
      setBackupEnabled(settings.enabled)
      setLastSyncError(settings.lastSyncError ?? null)
      setLastSyncErrorAt(settings.lastSyncErrorAt ?? null)
      setBackfillProgress(settings.backfillProgress ?? null)
    }).catch(e => {
      if (e instanceof TokenExpiredError) onTokenExpired?.()
      else console.error('Failed to load S3 backfill state:', e)
    })
    return () => { cancelled = true }
  }, [isSignedIn, tokenExpired, reloadToken, onTokenExpired])

  const startBackfill = useCallback(() => {
    setBackfillProgress(null)
    setExpectingBackfill(true)
  }, [])

  const refreshSettings = useCallback(() => {
    setReloadToken(v => v + 1)
  }, [])

  const applySocketProgress = useCallback((
    progress: BackfillProgress | null,
    syncError?: string | null,
    syncErrorAt?: string | null,
  ) => {
    setBackfillProgress(progress)
    if (syncError !== undefined) setLastSyncError(syncError)
    if (syncErrorAt !== undefined) setLastSyncErrorAt(syncErrorAt)
    if (progress) {
      setBackupEnabled(true)
      setExpectingBackfill(false)
    }
    if (chunkTimerRef.current) {
      clearTimeout(chunkTimerRef.current)
      chunkTimerRef.current = null
    }
    if (isSignedIn && !tokenExpired && progress && !progress.finishedAt) {
      chunkTimerRef.current = setTimeout(() => {
        chunkTimerRef.current = null
        void continueS3Backfill().catch(e => {
          if (e instanceof TokenExpiredError) onTokenExpired?.()
        })
      }, CHUNK_CONTINUE_DELAY_MS)
    }
  }, [isSignedIn, tokenExpired, onTokenExpired])

  useEffect(() => () => {
    if (chunkTimerRef.current) {
      clearTimeout(chunkTimerRef.current)
      chunkTimerRef.current = null
    }
  }, [])

  const backfillActive = isSignedIn && !tokenExpired && (expectingBackfill || (backupEnabled && backfillProgress !== null && !backfillProgress.finishedAt))
  useEffect(() => {
    if (!backfillActive) return
    let cancelled = false
    let polling = false
    const poll = async () => {
      if (polling) return
      polling = true
      try {
        const settings = await loadS3Settings()
        if (cancelled) return
        setBackupEnabled(settings?.enabled ?? false)
        setLastSyncError(settings?.lastSyncError ?? null)
        setLastSyncErrorAt(settings?.lastSyncErrorAt ?? null)
        setBackfillProgress(settings?.backfillProgress ?? null)
        setExpectingBackfill(false)
        if (settings?.enabled && settings.backfillProgress && !settings.backfillProgress.finishedAt) {
          await continueS3Backfill()
        }
      } catch (e) {
        if (!cancelled && e instanceof TokenExpiredError) onTokenExpired?.()
        else if (!cancelled) console.error('Failed to advance S3 backfill:', e)
      } finally {
        polling = false
      }
    }
    poll()
    const id = setInterval(poll, socketConnected ? BACKFILL_POLL_CONNECTED_MS : BACKFILL_POLL_DISCONNECTED_MS)
    return () => { cancelled = true; clearInterval(id) }
  }, [backfillActive, onTokenExpired, socketConnected])

  return {
    backfillProgress,
    lastSyncError,
    lastSyncErrorAt,
    backfillActive,
    startBackfill,
    applySocketProgress,
    refreshSettings,
  }
}
