import { logClientError } from '../lib/clientLog'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { S3EntrySyncStatus, S3EntryStatusResult } from '../types'
import { isS3Failure, type S3Failure } from '../../functions/_shared/s3'
import { getS3EntryStatus, hasSyncedS3EntryStatus, retryS3EntrySync } from '../api/s3Settings'
import { useLatestRef } from './useEvent'

// The last check must fall outside the 20-second grace period after a save.
const S3_POLL_DELAYS_MS = [1000, 2000, 3000, 5000, 7000, 9000]
const S3_BACKFILL_POLL_DELAYS_MS = [8000, 15000, 30000, 60000]
const S3_SYNCED_REVISIT_TTL_MS = 60_000

export function useEntryBackupStatus(date: string, version: string | null, s3BackupEnabled?: boolean | null) {
  const currentDateRef = useLatestRef(date)
  const baseVersionRef = useLatestRef(version)
  const fileIdRef = useRef<string | null>(null)
  const activeTargetRef = useRef<{ date: string; version: string } | null>(null)
  const [s3Issue, setS3Issue] = useState<S3Failure>()
  const [s3StaleVersion, setS3StaleVersion] = useState(false)
  const [s3Status, setS3Status] = useState<Exclude<S3EntrySyncStatus, 'disabled'> | null>(null)
  const s3StatusRef = useLatestRef(s3Status)
  const [s3PollDirection, setS3PollDirection] = useState<'read' | 'write'>('read')
  const s3BackupEnabledRef = useLatestRef(s3BackupEnabled)
  const s3AvailabilityRef = useRef<'unknown' | 'enabled' | 'disabled'>(
    s3BackupEnabled === true ? 'enabled' : s3BackupEnabled === false ? 'disabled' : 'unknown',
  )
  const s3PollTokenRef = useRef(0)
  const pollActiveRef = useRef(false)
  const pollControllerRef = useRef<AbortController | null>(null)
  const syncedCacheRef = useRef(new Map<string, number>())
  const s3AutoRetryKeyRef = useRef<string | null>(null)
  const [s3Retrying, setS3Retrying] = useState(false)

  const clearSyncedForDate = useCallback((forDate: string) => {
    const prefix = `${forDate}|`
    for (const key of syncedCacheRef.current.keys()) {
      if (key.startsWith(prefix)) syncedCacheRef.current.delete(key)
    }
  }, [])

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const invalidate = useCallback(() => {
    clearTimeout(timer.current)
    pollControllerRef.current?.abort()
    pollControllerRef.current = null
    pollActiveRef.current = false
    s3PollTokenRef.current++
  }, [])
  useEffect(() => invalidate, [invalidate])

  const resetBackup = useCallback(() => {
    invalidate()
    setS3Issue(undefined)
    setS3StaleVersion(false)
    setS3Status(null)
    setS3Retrying(false)
    s3AutoRetryKeyRef.current = null
    fileIdRef.current = null
    activeTargetRef.current = null
  }, [invalidate])

  // A save carries its start time. An open checks the current version directly.
  const pollS3Status = useCallback((forDate: string, version: string | null, since = '', opts: { write?: boolean; retry?: boolean; staleDetect?: boolean; fileId?: string | null; bypassCache?: boolean } = {}) => {
    if (s3AvailabilityRef.current === 'disabled' || s3BackupEnabledRef.current === false || !version) return
    const retry = opts.retry ?? true
    const staleDetect = opts.staleDetect ?? true
    if (opts.fileId !== undefined) fileIdRef.current = opts.fileId
    activeTargetRef.current = { date: forDate, version }
    const targetFileId = opts.fileId ?? fileIdRef.current ?? undefined
    const cacheKey = targetFileId !== undefined ? `${forDate}|${targetFileId}|${version}` : null
    if (since || opts.write || opts.bypassCache) {
      clearSyncedForDate(forDate)
    } else if (cacheKey && retry) {
      const expiresAt = syncedCacheRef.current.get(cacheKey)
      if (expiresAt !== undefined) {
        if (expiresAt > Date.now()) {
          invalidate()
          setS3Issue(undefined)
          setS3StaleVersion(false)
          setS3Status('synced')
          return
        }
        syncedCacheRef.current.delete(cacheKey)
      }
      if (targetFileId !== undefined && hasSyncedS3EntryStatus(forDate, targetFileId, version)) {
        invalidate()
        setS3Issue(undefined)
        setS3StaleVersion(false)
        setS3Status('synced')
        return
      }
    }
    invalidate()
    const pollId = s3PollTokenRef.current
    const controller = new AbortController()
    pollControllerRef.current = controller
    pollActiveRef.current = true
    setS3PollDirection(since || opts.write ? 'write' : 'read')
    // Only show the checking badge eagerly once S3 is confirmed enabled; while
    // availability is still unknown, wait for the first non-'disabled' response so
    // users without S3 configured never see a brief AWS icon flash.
    if (s3AvailabilityRef.current === 'enabled' || s3BackupEnabledRef.current === true) {
      setS3StaleVersion(false)
      setS3Status('pending')
    }

    let backfillAttempt = 0
    let gotRealAnswer = false
    let retriedOpenUnconfirmedOnce = false
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
    const pollStartedAt = since ? now() : undefined

    const attempt = async (i: number) => {
      if (s3PollTokenRef.current !== pollId) return
      let result: S3EntryStatusResult
      try {
        const elapsedMs = pollStartedAt !== undefined ? Math.max(0, now() - pollStartedAt) : undefined
        result = await getS3EntryStatus(forDate, version, since, targetFileId, {
          signal: controller.signal,
          bypassCache: opts.bypassCache,
          ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        })
        gotRealAnswer = true
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          if (s3PollTokenRef.current === pollId) pollActiveRef.current = false
          return
        }
        result = { status: 'pending' }
      }
      if (s3PollTokenRef.current !== pollId) return
      if (result.status === 'disabled') {
        pollActiveRef.current = false
        s3AvailabilityRef.current = 'disabled'
        syncedCacheRef.current.clear()
        setS3Status(null)
        return
      }
      if (gotRealAnswer) {
        s3AvailabilityRef.current = 'enabled'
      }
      if (result.status === 'synced' && cacheKey) {
        syncedCacheRef.current.set(cacheKey, Date.now() + S3_SYNCED_REVISIT_TTL_MS)
      }

      // Confirm a missing mirror once before starting a repair.
      if (result.status === 'unconfirmed' && !since && !retriedOpenUnconfirmedOnce) {
        retriedOpenUnconfirmedOnce = true
        setS3Status('pending')
        timer.current = setTimeout(() => { void attempt(i) }, S3_POLL_DELAYS_MS[0])
        return
      }

      const exhausted = result.status === 'pending' && i >= S3_POLL_DELAYS_MS.length
      // A failed status lookup says nothing about the actual backup.
      const effectiveStatus = exhausted ? 'unverified' : result.status

      // A failed repair must leave a manual retry available, not start a loop.
      if (result.status === 'unconfirmed' && staleDetect) {
        const autoRetryKey = `${forDate}|${targetFileId}|${version}`
        if (s3AutoRetryKeyRef.current !== autoRetryKey) {
          s3AutoRetryKeyRef.current = autoRetryKey
          clearSyncedForDate(forDate)
          setS3PollDirection('write')
          setS3Status('pending')
          await retryS3EntrySync(forDate).catch(e => logClientError('s3_auto_retry', e))
          if (s3PollTokenRef.current !== pollId) return
          pollS3Status(forDate, version, '', { staleDetect: false, write: true, bypassCache: true })
          return
        }
      }

      if (effectiveStatus === 'unverified' && s3AvailabilityRef.current !== 'enabled' && s3BackupEnabledRef.current === null) {
        pollActiveRef.current = false
        return
      }
      if (effectiveStatus !== 'pending' || s3AvailabilityRef.current === 'enabled' || s3BackupEnabledRef.current === true) {
        setS3Issue(isS3Failure(result.error) ? result.error : undefined)
        setS3StaleVersion(effectiveStatus === 'unverified' && result.staleVersion === true)
        setS3Status(effectiveStatus)
      }
      if (!retry) {
        pollActiveRef.current = false
        return
      }
      if (result.status === 'backfilling') {
        const delays = S3_BACKFILL_POLL_DELAYS_MS
        const index = document.hidden ? delays.length - 1 : Math.min(backfillAttempt++, delays.length - 1)
        timer.current = setTimeout(() => { void attempt(i) }, delays[index])
      } else if (result.status === 'pending' && !exhausted) {
        timer.current = setTimeout(() => { void attempt(i + 1) }, S3_POLL_DELAYS_MS[i])
      } else {
        pollActiveRef.current = false
      }
    }
    void attempt(0)
  }, [invalidate, s3BackupEnabledRef, clearSyncedForDate])

  const resetS3ForVersion = useCallback((forDate: string, newVersion: string | null, since = '', newFileId?: string | null) => {
    clearSyncedForDate(forDate)
    setS3StaleVersion(false)
    setS3Status(null)
    if (newFileId !== undefined) fileIdRef.current = newFileId
    if (newVersion) pollS3Status(forDate, newVersion, since, { ...(newFileId !== undefined ? { fileId: newFileId } : {}), bypassCache: true })
    else invalidate()
  }, [pollS3Status, invalidate, clearSyncedForDate])

  useEffect(() => {
    if (s3BackupEnabled === false) {
      s3AvailabilityRef.current = 'disabled'
      syncedCacheRef.current.clear()
      resetBackup()
    } else if (s3BackupEnabled === true) {
      const wasEnabled = s3AvailabilityRef.current === 'enabled'
      s3AvailabilityRef.current = 'enabled'
      const activeTarget = activeTargetRef.current
      const sameEntry = activeTarget !== null
        && activeTarget.date === currentDateRef.current
        && activeTarget.version === baseVersionRef.current
      if (baseVersionRef.current && sameEntry) {
        if (!pollActiveRef.current && (!wasEnabled || s3StatusRef.current === null)) {
          pollS3Status(activeTarget.date, activeTarget.version, '', { fileId: fileIdRef.current })
        } else if (!wasEnabled && s3StatusRef.current === null) {
          setS3Status('pending')
        }
      }
    }
  }, [s3BackupEnabled, pollS3Status, resetBackup, baseVersionRef, currentDateRef, s3StatusRef])

  const handleS3Retry = useCallback(async () => {
    if (s3Retrying) return
    const retryDate = currentDateRef.current
    const token = s3PollTokenRef.current
    clearSyncedForDate(retryDate)
    setS3Retrying(true)
    try {
      if (s3Status === 'failed') {
        await retryS3EntrySync(retryDate)
      } else if (s3Status === 'unconfirmed' && baseVersionRef.current) {
        const check = await getS3EntryStatus(retryDate, baseVersionRef.current, '', fileIdRef.current ?? undefined, { bypassCache: true })
        if (token === s3PollTokenRef.current && check.status === 'unconfirmed') await retryS3EntrySync(retryDate)
      }
    } catch (e) {
      logClientError('s3_retry', e)
    } finally {
      if (token === s3PollTokenRef.current && currentDateRef.current === retryDate) setS3Retrying(false)
    }
    if (token === s3PollTokenRef.current && currentDateRef.current === retryDate && baseVersionRef.current) {
      pollS3Status(retryDate, baseVersionRef.current, '', { staleDetect: false, write: s3Status !== 'unverified', bypassCache: true })
    }
  }, [s3Status, s3Retrying, pollS3Status, baseVersionRef, currentDateRef, clearSyncedForDate])

  return { s3Issue, s3StaleVersion, s3Status, s3PollDirection, s3Retrying, resetBackup, pollS3Status, resetS3ForVersion, handleS3Retry }
}
