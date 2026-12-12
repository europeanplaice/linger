import { logClientError } from '../lib/clientLog'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { BackfillProgress } from '../types'
import { continueS3Backfill, loadS3Settings } from '../api/s3Settings'
import { s3Failure } from '../api/s3Errors'
import { TokenExpiredError } from '../api/driveEntries'

const BACKFILL_POLL_CONNECTED_MS = 30_000
const BACKFILL_POLL_DISCONNECTED_MS = 5_000
const CHUNK_CONTINUE_DELAY_MS = 500

export interface UseS3BackfillResult {
  backupEnabled: boolean | null
  backfillProgress: BackfillProgress | null
  lastSyncError: string | null
  lastSyncErrorAt: string | null
  backfillActive: boolean
  // Called right after a first-time-enable save, a failed-entries retry, or a full
  // resync kicks off a browser backfill — starts polling immediately instead of
  // waiting for the next scheduled settings load to notice the new progress record.
  startBackfill: () => void
  applySocketProgress: (progress: BackfillProgress | null, lastSyncError?: string | null, lastSyncErrorAt?: string | null) => void
  refreshSettings: () => void
  settingsRevision: number
}

// Drives S3 backfill progress from the open page. The tab exchanges its ID
// token directly with STS for each batch; closing/reloading the page
// pauses the run until the user signs in again.
export function useS3Backfill(isSignedIn: boolean, onTokenExpired?: () => void, tokenExpired = false, socketConnected = false): UseS3BackfillResult {
  const [backfillProgress, setBackfillProgress] = useState<BackfillProgress | null>(null)
  const [lastSyncError, setLastSyncError] = useState<string | null>(null)
  const [lastSyncErrorAt, setLastSyncErrorAt] = useState<string | null>(null)
  const [backupEnabled, setBackupEnabled] = useState<boolean | null>(null)
  // Set right after a backfill-starting action, before the server has had a chance to
  // write the first backfillProgress record — keeps polling started even though
  // backfillProgress is still null at that point. Cleared once any poll response arrives.
  const [expectingBackfill, setExpectingBackfill] = useState(false)
  const [settingsRevision, setSettingsRevision] = useState(0)
  const chunkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const settingsReadRevision = useRef(0)
  const lastProgress = useRef<BackfillProgress | null>(null)
  const continuation = useRef<Promise<void> | null>(null)

  const readSettings = useCallback(async (isCancelled: () => boolean) => {
    const revision = ++settingsReadRevision.current
    const settings = await loadS3Settings()
    if (isCancelled() || revision !== settingsReadRevision.current) return undefined
    lastProgress.current = settings?.backfillProgress ?? null
    setBackupEnabled(settings?.enabled ?? false)
    setLastSyncError(settings?.lastSyncError ?? null)
    setLastSyncErrorAt(settings?.lastSyncErrorAt ?? null)
    setBackfillProgress(lastProgress.current)
    return settings
  }, [])

  const advance = useCallback(async (progress: BackfillProgress) => {
    if (continuation.current) return
    const pending = continueS3Backfill(progress)
    continuation.current = pending
    try {
      await pending
    } catch (error) {
      if (lastProgress.current === progress && !(error instanceof TokenExpiredError)) {
        setLastSyncError(s3Failure(error))
        setLastSyncErrorAt(new Date().toISOString())
      }
      throw error
    } finally { continuation.current = null }
  }, [])

  useEffect(() => {
    if (!isSignedIn) {
      setBackupEnabled(null)
      return
    }
    if (tokenExpired) return
    let cancelled = false
    void readSettings(() => cancelled).catch(e => {
      if (cancelled) return
      if (e instanceof TokenExpiredError) onTokenExpired?.()
      else logClientError('s3_backfill_load', e)
    })
    return () => { cancelled = true }
  }, [isSignedIn, tokenExpired, settingsRevision, onTokenExpired, readSettings])

  const startBackfill = useCallback(() => {
    setExpectingBackfill(true)
  }, [])

  const refreshSettings = useCallback(() => {
    setSettingsRevision(v => v + 1)
  }, [])

  const applySocketProgress = useCallback((
    progress: BackfillProgress | null,
    syncError?: string | null,
    syncErrorAt?: string | null,
  ) => {
    if (!isSignedIn || tokenExpired) return
    const previous = lastProgress.current
    lastProgress.current = progress
    settingsReadRevision.current++
    setBackfillProgress(progress)
    if (syncError !== undefined) setLastSyncError(syncError)
    if (syncErrorAt !== undefined) setLastSyncErrorAt(syncErrorAt)
    if (progress) setBackupEnabled(true)
    setExpectingBackfill(false)
    const advanced = progress && (
      !previous || Boolean(previous.finishedAt) || progress.done > previous.done
      || (progress.done < previous.done && (progress.updatedAt ?? '') > (previous.updatedAt ?? ''))
    )
    if (chunkTimerRef.current && (!progress || progress.finishedAt || advanced)) {
      clearTimeout(chunkTimerRef.current)
      chunkTimerRef.current = null
    }
    if (advanced && progress && !progress.finishedAt) {
      chunkTimerRef.current = setTimeout(() => {
        chunkTimerRef.current = null
        void advance(progress).catch(e => {
          if (e instanceof TokenExpiredError) onTokenExpired?.()
        })
      }, CHUNK_CONTINUE_DELAY_MS)
    }
  }, [isSignedIn, tokenExpired, onTokenExpired, advance])

  useEffect(() => () => {
    if (chunkTimerRef.current) {
      clearTimeout(chunkTimerRef.current)
      chunkTimerRef.current = null
    }
  }, [isSignedIn, tokenExpired])

  const backfillActive = isSignedIn && !tokenExpired && (expectingBackfill || (backupEnabled === true && backfillProgress !== null && !backfillProgress.finishedAt))
  useEffect(() => {
    if (!backfillActive) return
    let cancelled = false
    let polling = false
    const poll = async () => {
      if (polling) return
      polling = true
      try {
        const settings = await readSettings(() => cancelled)
        if (settings === undefined) return
        setExpectingBackfill(false)
        if (settings?.enabled && settings.backfillProgress && !settings.backfillProgress.finishedAt) {
          await advance(settings.backfillProgress)
        }
      } catch (e) {
        if (!cancelled && e instanceof TokenExpiredError) onTokenExpired?.()
        else if (!cancelled) logClientError('s3_backfill_advance', e)
      } finally {
        polling = false
      }
    }
    if (!chunkTimerRef.current) void poll()
    const id = setInterval(poll, socketConnected ? BACKFILL_POLL_CONNECTED_MS : BACKFILL_POLL_DISCONNECTED_MS)
    return () => { cancelled = true; clearInterval(id) }
  }, [backfillActive, onTokenExpired, socketConnected, advance, readSettings])

  return {
    backupEnabled,
    backfillProgress,
    lastSyncError,
    lastSyncErrorAt,
    backfillActive,
    startBackfill,
    applySocketProgress,
    refreshSettings,
    settingsRevision,
  }
}
