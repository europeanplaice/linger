import { useEffect } from 'react'
import { prepareEntryWrite } from '../api/diaryWrites'
import { useLatestRef } from './useEvent'

export interface WriteWarmupEligibility {
  demoMode: boolean
  localMode: boolean
  isSignedIn: boolean
  isOnline: boolean
  loading: boolean
  loadFailed: boolean
  hasConflict: boolean
  editorLockUnavailable: boolean
}

export interface UseWriteWarmupOptions extends WriteWarmupEligibility {
  isDirty: boolean
  date: string
  getFileId: () => string | null
  prepare?: typeof prepareEntryWrite
}

/**
 * Pure predicate deciding whether write-ahead warm-up may run.
 * Intentionally independent of `autoSave` and `isComposing` so manual-save
 * and IME users still warm folder/epoch/fileId state on their first edit.
 */
export function shouldWarmEntryWrite(options: WriteWarmupEligibility): boolean {
  return !options.demoMode
    && !options.localMode
    && options.isSignedIn
    && options.isOnline
    && !options.loading
    && !options.loadFailed
    && !options.hasConflict
    && !options.editorLockUnavailable
}

/**
 * Runs write-ahead warm-up once whenever an eligible dirty streak begins for a
 * given date, aborting the in-flight warm-up if the date changes, the editor
 * becomes clean or ineligible, or the component unmounts.
 */
export function useWriteWarmup({
  demoMode,
  localMode,
  isSignedIn,
  isOnline,
  loading,
  loadFailed,
  hasConflict,
  editorLockUnavailable,
  isDirty,
  date,
  getFileId,
  prepare = prepareEntryWrite,
}: UseWriteWarmupOptions): void {
  const getFileIdRef = useLatestRef(getFileId)
  const prepareRef = useLatestRef(prepare)
  const canWarm = shouldWarmEntryWrite({
    demoMode,
    localMode,
    isSignedIn,
    isOnline,
    loading,
    loadFailed,
    hasConflict,
    editorLockUnavailable,
  })

  useEffect(() => {
    if (!canWarm || !isDirty) return
    const controller = new AbortController()
    void prepareRef.current(getFileIdRef.current() ?? undefined, controller.signal, date).catch(() => {})
    return () => { controller.abort() }
  }, [canWarm, isDirty, date, getFileIdRef, prepareRef])
}
