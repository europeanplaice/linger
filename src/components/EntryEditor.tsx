import { insertTimestamp } from '../lib/editorTimestamp'
import { logClientError } from '../lib/clientLog'
import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, Suspense } from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent } from 'react'
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react'
import { EntryConflictError } from '../lib/diaryErrors'
import { QueuedDeletionError, type DiarySaveOptions } from '../hooks/useDiary'
import { ResponseTooLargeError } from '../api/limitedResponse'
import { TokenExpiredError } from '../api/driveEntries'
import { prepareEntryWrite } from '../api/diaryWrites'
import { isTransientDriveError } from '../lib/replaySyncQueue'
import { DRAFT_STORAGE_ERROR_EVENT, getDraft, putDraft, deleteDraft, markDraftConflicted, nextDraftCheckpointTime } from '../lib/draftStorage'
import { DraftKeyMismatchError } from '../lib/encryptedLocalStore'
import type { DraftEntry } from '../lib/diaryCache'
import { MAX_MILESTONE_BADGES, MAX_MILESTONES, type DiaryFolderSharing, type Milestone, type LoadedDiaryEntry } from '../types'
import { todayYmd, weekdayLabel, diaryDateLabel, diaryDateParts, sameMonthDayInPastYears, milestonesNearEntry, shiftDate, findAdjacentEntryDate } from '../utils/date'
import { diffConflictDetailed, mergeConflictTexts, reviewConflict, type ConflictChoice, type DetailedDiffLine } from '../utils/conflictDiff'
import { highlightText } from '../utils/highlight'
import { HistoryModal, MilestoneFormModal, loadRecollectionJourney } from './lazy'
import { StartupEntryPreview } from './StartupEntryPreview'
import { shareEntry } from '../utils/share'
import { useI18n } from '../i18n'
import { preserveConflict } from '../lib/conflictBackup'
import { useConflictBackup } from '../hooks/useConflictBackup'
import { EASE_LINGER, SKELETON_DELAY_MS, preventFocusSteal, SpinnerIcon, SavedIcon, DeviceSavedIcon, SyncBadgesSlot, SaveActionSlot, SaveStatusSlot } from './EntrySaveStatus'
import { driveBadgeForFrame, resolveDriveSyncBadgeState } from '../lib/localFirstSave'
import {
  INITIAL_EDITOR_FOCUS_STATE,
  shouldKeepMobileMetaVisible,
  transitionEditorFocusIn,
  transitionEditorFocusOut,
  transitionEditorFocusTick,
  type EditorFocusSignals,
  type EditorFocusState,
} from '../lib/editorFocus'
import { useEntryBackupStatus } from '../hooks/useEntryBackupStatus'
import { useSaveProgress } from '../hooks/useSaveProgress'
import { useEvent, useLatestRef } from '../hooks/useEvent'
import { isRecoveryOnly, useAutoSave, type AutoSaveSaveOptions } from '../hooks/useAutoSave'
import { useWriteWarmup } from '../hooks/useWriteWarmup'
import { useKeyboardInset } from '../hooks/useKeyboardInset'
import { useFooterInset } from '../hooks/useFooterInset'
import { useScrollEdges } from '../hooks/useScrollEdges'
import { useDismissOnOutside } from '../hooks/useDismissOnOutside'
import { rubberBandOffset, useSwipeNav, type SwipeDragState } from '../hooks/useSwipeNav'
import { useHolidays } from '../hooks/useHolidays'
import type { HolidayCountry } from '../utils/holidays'
import { haptics } from '../utils/haptics'
import { broadcastMessage, subscribeTabSync } from '../utils/tabSync'
import { Check, History, Clock3, ExternalLink, FileText, Flag, MoreHorizontal, Search, Share2, Sparkles, Trash2 } from 'lucide-react'

const dayNavWhileTap = { scale: 0.82 }
const dayNavTransition = { type: 'spring' as const, stiffness: 600, damping: 25 }
const DAY_NAV_LONG_PRESS_MS = 380
const DAY_NAV_LONG_PRESS_MOVE_PX = 10
const MOBILE_TAP_MOVE_PX = 10
const MILESTONE_DRAG_THRESHOLD_PX = 5

// How long after this tab's own save its `since` timestamp is still trusted
// for a later open-poll of the same date (see lastSaveAtRef) — comfortably
// longer than the server's ~20s pending grace window.
const S3_RECENT_SAVE_CARRY_MS = 30_000
// Lightweight metadata-only freshness check cadence while an entry stays open.
const FRESHNESS_POLL_INTERVAL_MS = 30_000
const FIRST_EDIT_CHECK_COOLDOWN_MS = 30_000
// Wait for typing to genuinely pause before swapping "Editing" to "Saved on this
// device" (while keeping the 350ms local recovery draft write fast in the background).
const LOCAL_STATUS_SETTLE_MS = 1500

export interface ReauthSaveFailure {
  date: string
  error: unknown
  draftRetained: boolean
}

interface PendingShareAppend {
  date: string
  text: string
  previousOccurrences: number
}

type RelatedPreview =
  | { date: string; kind: 'pending' | 'empty' }
  | { date: string; kind: 'entry'; targetDate: string }

// Per-date Web Lock held by the one tab allowed to edit the open entry.
// 'checking' while probing, 'held' while this tab owns editing, 'blocked'
// when a sibling tab owns it (read-only here), 'unsupported' when Web Locks
// or a durable owner are unavailable (legacy editable behaviour).
type EditorLockState = 'checking' | 'held' | 'blocked' | 'unsupported'

function countOccurrences(content: string, text: string): number {
  let count = 0
  let position = content.indexOf(text)
  while (position !== -1) {
    count++
    position = content.indexOf(text, position + text.length)
  }
  return count
}

interface Props {
  date: string
  peekCachedEntry?: (date: string) => LoadedDiaryEntry | null
  getContent: (date: string, options?: { forceNetwork?: boolean }) => Promise<LoadedDiaryEntry | null>
  cachedCharCount?: number
  startupCachedContent?: string
  onStartupEntryLoaded?: () => void
  onCheckRemoteFreshness?: (date: string, knownVersion: string | null) => Promise<boolean>
  onSave: (date: string, content: string, baseVersion: string | null, force?: boolean, baseContent?: string | null, options?: DiarySaveOptions) => Promise<LoadedDiaryEntry>
  onDelete: (date: string, target?: { fileId: string; baseVersion: string }) => Promise<void>
  onMenuClick: () => void
  canReturnToSearch?: boolean
  onReturnToSearch?: () => void
  onDirtyChange: (isDirty: boolean) => void
  autoSave: boolean
  onPrevDay: () => void
  onNextDay: () => void
  onSelectDate: (date: string) => void
  pendingNavDate: string | null
  onPendingNavigate: () => void
  onCancelNavigation: () => void
  reauthSaveResult: LoadedDiaryEntry | null
  reauthSaveFailure?: ReauthSaveFailure | null
  isSignedIn: boolean
  draftOwner: string | null
  isOnline: boolean
  onExpired: () => void
  onGoToToday?: () => void
  refreshSignal?: number
  knownDates?: Set<string>
  diaryListLoaded?: boolean
  holidayCountry?: HolidayCountry
  milestones?: Milestone[]
  onMilestoneAdd?: (label: string, date: string, emoji?: string, recurring?: boolean) => void
  onOpenRecollection?: () => void
  showRecollection?: boolean
  recollectionYearsAgo?: number
  relatedDates?: string[]
  relatedDatesPending?: boolean
  onSelectRelated?: (date: string) => void
  getRelatedTokens?: (previewDate: string) => string[]
  backDate?: string
  onGoBack?: () => void
  pendingSharedText?: string | null | false
  s3BackupEnabled?: boolean | null
  sharedEntryId?: string | null
  folderSharing?: DiaryFolderSharing | null
  editingElsewhere?: boolean
  onConsumeSharedText?: () => void
  onShareAppended?: (date: string) => void
  onBackgroundSavingChange?: (saving: boolean) => void
  onBackgroundSaveError?: (info: { date: string; kind: 'conflict' | 'error' }) => void
  demoMode?: boolean
  localMode?: boolean
  localFilePath?: string
  onOpenS3Integrity?: () => void
}

function renderDiffLines(lines: DetailedDiffLine[]) {
  return lines.map((line, idx) => (
    <span
      key={idx}
      className={`conflict-diff-line${line.changed ? (line.segments ? ' conflict-diff-line--changed-inline' : ' conflict-diff-line--changed') : ''}`}
    >
      {line.segments
        ? line.segments.map((seg, segIdx) =>
            seg.changed
              ? <mark key={segIdx} className="conflict-diff-inline">{seg.text}</mark>
              : seg.text,
          )
        : line.text}
      {idx < lines.length - 1 ? '\n' : ''}
    </span>
  ))
}

function DiscardIcon() {
  return (
    <svg className="btn-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
      <path d="M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z"/>
    </svg>
  )
}



interface EntryTransitionCustom {
  dir: number
  fromSwipe: boolean
  reducedMotion: boolean
}

const entryVariants = {
  enter: ({ dir, fromSwipe, reducedMotion }: EntryTransitionCustom) => ({
    x: reducedMotion ? 0 : dir * (fromSwipe ? 68 : 44),
    opacity: 0,
  }),
  center: {
    x: 0,
    opacity: 1,
    transition: {
      x: { duration: 0.24, ease: EASE_LINGER },
      opacity: { duration: 0.2, ease: 'easeOut' as const },
    },
  },
  exit: ({ dir, fromSwipe, reducedMotion }: EntryTransitionCustom) => ({
    x: reducedMotion ? 0 : dir * (fromSwipe ? -72 : -36),
    opacity: 0,
    transition: {
      x: { duration: 0.18, ease: EASE_LINGER },
      opacity: { duration: 0.15, ease: 'easeIn' as const },
    },
  }),
}

interface EntrySlidePaneProps {
  custom: EntryTransitionCustom
  onEnterComplete: () => void
  hasLoadedBody: boolean
  text: string
  lang: string
  placeholder: string
  children: React.ReactNode
}

// Replaces the live textarea with a read-only text snapshot during exit so
// two editable textareas never overlap in the DOM across rapid transitions.
function EntrySlidePane({
  custom,
  onEnterComplete,
  hasLoadedBody,
  text,
  lang,
  placeholder,
  children,
}: EntrySlidePaneProps) {
  const isPresent = useIsPresent()
  const scrollTopRef = useRef(0)

  return (
    <motion.div
      custom={custom}
      variants={entryVariants}
      initial="enter"
      animate="center"
      exit="exit"
      onScrollCapture={(e) => {
        if (e.target instanceof HTMLTextAreaElement) {
          scrollTopRef.current = e.target.scrollTop
        }
      }}
      onAnimationComplete={(definition) => {
        if (definition === 'center') onEnterComplete()
      }}
      style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column' }}
    >
      {isPresent ? children : hasLoadedBody ? (
        <div
          ref={(el) => { if (el) el.scrollTop = scrollTopRef.current }}
          className="editor-textarea editor-textarea-exiting entry-typography"
          lang={lang}
          dir="auto"
          aria-hidden="true"
        >
          {text || <span className="editor-textarea-exiting-placeholder">{placeholder}</span>}
        </div>
      ) : (
        <div className="entry-loading-hold" aria-hidden="true" />
      )}
    </motion.div>
  )
}

const SAVED_STATUS_VISIBLE_MS = 1600
const DRIVE_LABEL_VISIBLE_MS = 2000
const LOCAL_LABEL_VISIBLE_MS = 2500
const SAVED_STATUS_EXIT_MS = 220


function TodayIcon() {
  return (
    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
      <rect x="3" y="4" width="18" height="18" rx="2"/>
      <line x1="16" y1="2" x2="16" y2="6"/>
      <line x1="8" y1="2" x2="8" y2="6"/>
      <line x1="3" y1="10" x2="21" y2="10"/>
      <circle cx="12" cy="16" r="1.5" fill="currentColor" stroke="none"/>
    </svg>
  )
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

export function EntryEditor({ date, getContent, peekCachedEntry, cachedCharCount, startupCachedContent, onStartupEntryLoaded, onCheckRemoteFreshness, onSave, onDelete, onMenuClick, canReturnToSearch = false, onReturnToSearch, onDirtyChange, autoSave, onPrevDay, onNextDay, onSelectDate, pendingNavDate, onPendingNavigate, onCancelNavigation, reauthSaveResult, reauthSaveFailure, isSignedIn, draftOwner, isOnline, onExpired, onGoToToday, refreshSignal = 0, knownDates, diaryListLoaded, holidayCountry = 'off', milestones = [], onMilestoneAdd, onOpenRecollection, showRecollection = Boolean(onOpenRecollection), recollectionYearsAgo, relatedDates, relatedDatesPending = false, onSelectRelated, getRelatedTokens, backDate, onGoBack, pendingSharedText, s3BackupEnabled, sharedEntryId, folderSharing, editingElsewhere = false, onConsumeSharedText, onShareAppended, onBackgroundSavingChange, onBackgroundSaveError, demoMode = false, localMode = false, localFilePath, onOpenS3Integrity }: Props) {
  const { t, locale, language, writing } = useI18n()
  const writingLanguageRef = useLatestRef(writing.language)
  const { progress: saveProgress, startSave, completeSave } = useSaveProgress()
  const savedStatus = t.entry.savedStatus
  const [text, setTextState] = useState('')
  const [savedBaseContent, setSavedBaseContent] = useState<string | null>('')
  const savedText = savedBaseContent ?? ''
  const [baseVersion, setBaseVersion] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [syncedDate, setSyncedDate] = useState(date)
  const [skeletonDelayReady, setSkeletonDelayReady] = useState(true)
  const [hadSkeleton, setHadSkeleton] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState('')
  const [entryTooLarge, setEntryTooLarge] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [draftReadFailed, setDraftReadFailed] = useState(false)
  const [draftKeyMismatch, setDraftKeyMismatch] = useState(false)
  const [draftWriteFailed, setDraftWriteFailed] = useState(false)
  const draftWriteGenRef = useRef(0)
  const draftMayExistRef = useRef(false)
  const saveDraftOverwrittenRef = useRef(false)
  const [draftWrite, setDraftWrite] = useState<{ date: string; content: string; state: 'pending' | 'saved' | 'failed' } | null>(null)
  const [localStatusSettled, setLocalStatusSettled] = useState<{ date: string; content: string } | null>(null)
  const [localCommitted, setLocalCommitted] = useState<{ date: string; content: string; savedAt: number } | null>(null)
  useEffect(() => {
    const warn = () => setDraftWriteFailed(true)
    window.addEventListener(DRAFT_STORAGE_ERROR_EVENT, warn)
    return () => window.removeEventListener(DRAFT_STORAGE_ERROR_EVENT, warn)
  }, [])
  const [showDeleteModal, setShowDeleteModal] = useState(false)
  const [deleteInput, setDeleteInput] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [discardedText, setDiscardedText] = useState<string | null>(null)
  const discardToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [discardingNav, setDiscardingNav] = useState(false)
  const discardingNavRef = useRef<{ date: string; revision: number; target: string } | null>(null)
  const [discardedConflict, setDiscardedConflict] = useState<{
    text: string
    sharedAppend: PendingShareAppend | undefined
    savedBaseContent: string | null
    baseVersion: string | null
    fileId: string | null
    conflictRemote: LoadedDiaryEntry | null
    followupMergeBase: string | null
    autoSavePaused: boolean
    pendingOfflineSave: boolean
    focusUndo: boolean
  } | null>(null)
  const discardedConflictRef = useRef<typeof discardedConflict>(null)
  const conflictUndoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const conflictUndoButtonRef = useRef<HTMLButtonElement>(null)
  // Briefly true right after a save completes so the Drive badge plays a single
  // confirmation pulse rather than popping in flatly (off on plain entry loads).
  const [justSaved, setJustSaved] = useState(false)
  const [localLabelVisible, setLocalLabelVisible] = useState(true)
  const [localLabelTrigger, setLocalLabelTrigger] = useState(0)
  const [saveConfirmation, setSaveConfirmation] = useState<{ date: string } | null>(null)
  const justSavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [pathCopied, setPathCopied] = useState(false)
  const pathCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    setPathCopied(false)
    if (pathCopiedTimerRef.current) {
      clearTimeout(pathCopiedTimerRef.current)
      pathCopiedTimerRef.current = null
    }
    return () => {
      if (pathCopiedTimerRef.current) {
        clearTimeout(pathCopiedTimerRef.current)
        pathCopiedTimerRef.current = null
      }
    }
  }, [date, localFilePath])
  const handleCopyLocalFilePath = useCallback(async () => {
    if (!localFilePath || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return
    try {
      await navigator.clipboard.writeText(localFilePath)
      setPathCopied(true)
      if (pathCopiedTimerRef.current) clearTimeout(pathCopiedTimerRef.current)
      pathCopiedTimerRef.current = setTimeout(() => {
        pathCopiedTimerRef.current = null
        setPathCopied(false)
      }, 1600)
    } catch { /* ignore clipboard errors */ }
  }, [localFilePath])
  const triggerJustSaved = useCallback((savedDate: string) => {
    setJustSaved(true)
    if (localMode) {
      setLocalLabelVisible(true)
      setLocalLabelTrigger(n => n + 1)
    } else if (!demoMode) {
      setSaveConfirmation({ date: savedDate })
    }
    if (justSavedTimerRef.current) clearTimeout(justSavedTimerRef.current)
    justSavedTimerRef.current = setTimeout(() => {
      justSavedTimerRef.current = null
      setJustSaved(false)
    }, 950)
  }, [localMode, demoMode])
  const [failedAutoNavDate, setFailedAutoNavDate] = useState<string | null>(null)
  // Pauses automatic Drive saves after the user clicks "Keep local" on a conflict
  // so auto-save doesn't immediately re-send the stale baseVersion and re-open
  // the conflict panel. Cleared on the next explicit/manual save or resolution.
  const [autoSavePaused, setAutoSavePaused] = useState(false)
  // True while an IME composition (e.g. Japanese kana-kanji conversion) is in
  // progress so uncommitted composition text isn't written as a draft/revision.
  const [isComposing, setIsComposing] = useState(false)
  const [showMoreMenu, setShowMoreMenu] = useState(false)
  const [showMilestoneModal, setShowMilestoneModal] = useState(false)
  const [showHistoryModal, setShowHistoryModal] = useState(false)
  const { s3Issue, s3StaleVersion, s3Status, s3PollDirection, s3Retrying, resetBackup, pollS3Status, resetS3ForVersion, handleS3Retry } =
    useEntryBackupStatus(date, baseVersion, s3BackupEnabled)
  const s3StatusRef = useLatestRef(s3Status)
  const autoStaleReloadKeyRef = useRef<string | null>(null)

  const [relatedPreview, setRelatedPreview] = useState<RelatedPreview | null>(null)
  const activeRelatedPreview = relatedPreview?.date === date ? relatedPreview : null
  const previewDate = activeRelatedPreview?.kind === 'entry' ? activeRelatedPreview.targetDate : null
  const pendingRelatedPreview = activeRelatedPreview?.kind === 'pending'
  const [previewContent, setPreviewContent] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const previewDialogRef = useRef<HTMLDialogElement>(null)
  const previewBodyRef = useRef<HTMLDivElement>(null)
  const mobileButtonTouch = useRef<{
    date: string
    button: HTMLButtonElement
    identifier: number
    x: number
    y: number
  } | null>(null)
  const openRelatedPreview = useCallback((targetDate: string) => {
    setPreviewContent(null)
    setPreviewLoading(true)
    setRelatedPreview({ date, kind: 'entry', targetDate })
  }, [date])
  const moreMenuRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const scrollWrapRef = useRef<HTMLDivElement>(null)
  const dateHeaderRef = useRef<HTMLDivElement>(null)
  const swipeTrackRef = useRef<HTMLDivElement>(null)
  const swipePeekRef = useRef<HTMLDivElement>(null)
  const swipeProgressRef = useRef(0)
  const swipeTrackCleanupRef = useRef<number | null>(null)
  const [swipePeek, setSwipePeek] = useState<{ direction: 'left' | 'right'; reached: boolean; deepReached: boolean } | null>(null)
  const longPressTimerRef = useRef<number | null>(null)
  const longPressFiredRef = useRef(false)
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null)
  const reducedMotion = useReducedMotion()
  useEffect(() => {
    if (!previewDate || previewLoading || !previewContent) return
    const body = previewBodyRef.current
    if (!body) return
    const firstMark = body.querySelector<HTMLElement>('.related-preview-highlight')
    if (firstMark && typeof firstMark.scrollIntoView === 'function') {
      firstMark.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' })
    } else {
      body.scrollTop = 0
    }
  }, [previewDate, previewLoading, previewContent, reducedMotion])
  const footerRef = useRef<HTMLDivElement>(null)
  const deleteDialogRef = useRef<HTMLDialogElement>(null)
  const fileIdRef = useRef<string | null>(null)
  const deleteTargetRef = useRef<{ date: string; fileId: string; baseVersion: string } | null>(null)
  // Records when this tab last saved which date, so the load effect's re-poll
  // (fired if it re-runs for a date this tab just saved — e.g. from a future
  // trigger like tab sync) can still pass `since` and get the server's pending
  // grace window, instead of an immediate false 'unconfirmed' verdict.
  const lastSaveAtRef = useRef<{ date: string; at: string } | null>(null)
  const recentSaveSinceFor = useCallback((forDate: string) => {
    const recentSave = lastSaveAtRef.current
    return recentSave?.date === forDate && Date.now() - Date.parse(recentSave.at) < S3_RECENT_SAVE_CARRY_MS
      ? recentSave.at : ''
  }, [])
  const [hasConflict, setHasConflictState] = useState(false)
  const [conflictRemote, setConflictRemote] = useState<LoadedDiaryEntry | null>(null)
  const conflictRemoteRef = useLatestRef(conflictRemote)
  const { backup, forget } = useConflictBackup(draftOwner, date)
  const [choices, setChoices] = useState<ConflictChoice[]>([])
  const [newerConflict, setNewerConflict] = useState<{ entry: LoadedDiaryEntry | null } | null>(null)
  const newerConflictRef = useLatestRef(newerConflict)
  const [preserving, setPreserving] = useState(false)
  const preservingRef = useRef(false)
  const comparisonRequest = useRef(0)
  const [remoteCopied, setRemoteCopied] = useState(false)
  const remoteCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [remoteUpdateAvailable, setRemoteUpdateAvailable] = useState(false)
  const remoteUpdateAvailableRef = useLatestRef(remoteUpdateAvailable)
  const [editorLockState, setEditorLockState] = useState<EditorLockState>('checking')
  const editorLockStateRef = useRef<EditorLockState>('checking')
  const editorLockReleaseRef = useRef<(() => void) | null>(null)
  const editorLockGenerationRef = useRef(0)
  const editorLockAttemptQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  const editorLockReleaseInFlightRef = useRef(false)
  const forceNetworkOnReloadRef = useRef(false)
  const editorLockTabIdRef = useRef<string>(
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `tab-${Date.now()}-${Math.random()}`,
  )
  const [lockTakeoverPending, setLockTakeoverPending] = useState(false)
  const applyEditorLockState = useCallback((next: EditorLockState) => {
    editorLockStateRef.current = next
    setEditorLockState(next)
  }, [])
  const editorLockUnavailable = editorLockState === 'checking' || editorLockState === 'blocked'
  const clearedConflictRef = useRef(false)
  const laggingLocalBaseRef = useRef(false)
  const [keptLocal, setKeptLocal] = useState(false)
  const keptLocalRef = useLatestRef(keptLocal)
  const setKeptLocalValue = useCallback((value: boolean) => {
    keptLocalRef.current = value
    setKeptLocal(value)
  }, [keptLocalRef])
  const textEditGenRef = useRef(0)
  const [followupMergeBase, setFollowupMergeBase] = useState<string | null>(null)
  const lastFreshnessCheckRef = useRef<{ date: string; at: number } | null>(null)
  const onCheckRemoteFreshnessRef = useLatestRef(onCheckRemoteFreshness)
  // Set when a save couldn't reach Drive because the device is offline; the
  // edits stay dirty and are retried automatically once connectivity returns.
  const [pendingOfflineSave, setPendingOfflineSaveState] = useState(false)
  const autoSaveRef = useLatestRef(autoSave)
  const pendingOfflineSaveRef = useLatestRef(pendingOfflineSave)
  const setPendingOfflineSave = useCallback((value: boolean) => {
    pendingOfflineSaveRef.current = value
    setPendingOfflineSaveState(value)
  }, [pendingOfflineSaveRef])
  const expiredEntryLoadRef = useRef<{ date: string; forceNetwork: boolean } | null>(null)
  const weekday = weekdayLabel(date, locale)
  const dateParts = diaryDateParts(date, locale, true)
  const dateHasYear = dateParts.year !== null
  const dateYear = date.slice(0, 4)
  // Invisible copies of the widest possible labels (every month × every weekday)
  // stacked under the real date so the heading keeps a constant width and the
  // ‹ › buttons stay put while tapping through days. Labels with and without the
  // year are sized separately so current-year dates don't leave a wide gap.
  const dateSizerLabels = useMemo(() => {
    const y = Number(dateYear)
    if (!Number.isFinite(y)) return []
    const weekdays = Array.from({ length: 7 }, (_, i) => weekdayLabel(`${dateYear}-01-${String(i + 1).padStart(2, '0')}`, locale))
    const labels: Array<{ key: string; parts: ReturnType<typeof diaryDateParts>; weekday: string }> = []
    for (let m = 1; m <= 12; m++) {
      const withYear = diaryDateParts(`${dateYear}-${String(m).padStart(2, '0')}-28`, locale, false)
      const parts = dateHasYear ? withYear : { ...withYear, year: null, yearFirst: false }
      for (const wd of weekdays) labels.push({ key: `${m}-${wd}`, parts, weekday: wd })
    }
    return labels
  }, [dateYear, dateHasYear, locale])
  const today = todayYmd()
  const isToday = date === today
  const yearHolidays = useHolidays(holidayCountry, Number(date.slice(0, 4)))
  const isHoliday = !!yearHolidays[date]
  const isFuture = date > today
  // 'unconfirmed', 'unverified' and 'failed' are all terminal states nothing will
  // resolve on its own — retrying is offered for all three, so they all get the
  // 'retrying' label while a retry is in flight.
  const s3Retryable = s3Status === 'unconfirmed' || s3Status === 'unverified' || s3Status === 'failed'
  const s3BadgeLabel = s3Status === 'synced' ? t.entry.s3BadgeSynced
    : s3Status === 'failed' ? (s3Retrying ? t.entry.s3BadgeRetrying : s3Issue ? `${t.entry.s3BadgeFailed} ${t.settings.s3Issues[s3Issue]}` : t.entry.s3BadgeFailed)
    : s3Status === 'unconfirmed' ? (s3Retrying ? t.entry.s3BadgeRetrying : t.entry.s3BadgeUnconfirmed)
    : s3Status === 'unverified' ? (s3Issue === 'conflict' ? t.entry.s3BadgeConflict : t.entry.s3BadgeUnverified)
    : s3Status === 'backfilling' || s3PollDirection === 'write' ? t.entry.s3BadgePending : t.entry.s3BadgeChecking
  const activeMilestones = useMemo(
    () => (milestones ?? []).filter(a => a.showBadge !== false),
    [milestones],
  )
  const milestoneBadges = useMemo(
    () => milestonesNearEntry(date, activeMilestones).slice(0, MAX_MILESTONE_BADGES),
    [date, activeMilestones],
  )
  const milestoneScrollRef = useRef<HTMLDivElement>(null)
  const milestoneDrag = useRef<{ pointerId: number; x: number; y: number; scrollLeft: number } | null>(null)
  const suppressMilestoneClick = useRef(false)
  function startMilestoneDrag(e: ReactPointerEvent<HTMLDivElement>) {
    suppressMilestoneClick.current = false
    const row = e.currentTarget
    if (e.pointerType !== 'mouse' || e.button !== 0 || row.scrollWidth <= row.clientWidth) return
    if (!(e.target instanceof Element)) return
    e.preventDefault()
    // Capture on the original target so a stationary click still reaches the button.
    e.target.setPointerCapture(e.pointerId)
    milestoneDrag.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, scrollLeft: row.scrollLeft }
  }
  function moveMilestoneDrag(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = milestoneDrag.current
    if (drag?.pointerId !== e.pointerId) return
    const dx = e.clientX - drag.x
    if (!suppressMilestoneClick.current && Math.hypot(dx, e.clientY - drag.y) < MILESTONE_DRAG_THRESHOLD_PX) return
    suppressMilestoneClick.current = true
    e.currentTarget.scrollLeft = drag.scrollLeft - dx
  }
  const [milestoneScrollEdges, setMilestoneScrollEdges] = useState({ start: false, end: false })
  useEffect(() => {
    const element = milestoneScrollRef.current
    if (!element) return
    const update = () => {
      const start = element.scrollLeft > 1
      const end = element.scrollLeft + element.clientWidth < element.scrollWidth - 1
      setMilestoneScrollEdges(previous => previous.start === start && previous.end === end ? previous : { start, end })
    }
    update()
    element.addEventListener('scroll', update, { passive: true })
    const observer = new ResizeObserver(update)
    observer.observe(element)
    for (const child of element.children) observer.observe(child)
    return () => {
      element.removeEventListener('scroll', update)
      observer.disconnect()
    }
  }, [milestoneBadges, language])
  const atMilestoneLimit = milestones.length >= MAX_MILESTONES
  const daysDiff = (() => {
    const today = todayYmd()
    const [ty, tm, td] = today.split('-').map(Number)
    const [ey, em, ed] = date.split('-').map(Number)
    const ms = new Date(ey, em - 1, ed).getTime() - new Date(ty, tm - 1, td).getTime()
    return Math.round(ms / 86400000)
  })()

  // Latest-value mirrors so debounce timers, listeners, and async save flows can
  // read current props/state without being torn down on every change.
  const onSaveRef = useLatestRef(onSave)
  const onShareAppendedRef = useLatestRef(onShareAppended)
  const shareAppends = useRef(new Map<string, PendingShareAppend>())
  const reauthShareAppend = useRef<PendingShareAppend | undefined>(undefined)
  const discardedShareAppend = useRef<PendingShareAppend | undefined>(undefined)
  const captureShareAppend = useCallback((date: string, content: string) => {
    const append = shareAppends.current.get(date)
    if (append && countOccurrences(content, append.text) > append.previousOccurrences) return append
    shareAppends.current.delete(date)
    return undefined
  }, [])
  const notifySavedShare = useCallback((append: PendingShareAppend | undefined, saved: LoadedDiaryEntry) => {
    if (!append || saved.entry.date !== append.date || countOccurrences(saved.entry.content, append.text) <= append.previousOccurrences) return
    if (shareAppends.current.get(append.date) === append) shareAppends.current.delete(append.date)
    onShareAppendedRef.current?.(append.date)
  }, [onShareAppendedRef])
  const getContentRef = useLatestRef(getContent)
  const startupCachedContentRef = useLatestRef(startupCachedContent)
  const onStartupEntryLoadedRef = useLatestRef(onStartupEntryLoaded)
  const textRef = useLatestRef(text)
  const savedTextRef = useLatestRef(savedText)
  const baseContentRef = useRef<string | null>('')
  const baseVersionRef = useLatestRef(baseVersion)
  const savingRef = useLatestRef(saving)
  const hasConflictRef = useLatestRef(hasConflict)
  const autoSavePausedRef = useLatestRef(autoSavePaused)
  const isComposingRef = useLatestRef(isComposing)
  const showDeleteModalRef = useLatestRef(showDeleteModal)
  const showHistoryModalRef = useLatestRef(showHistoryModal)
  const loadingRef = useLatestRef(loading)
  const loadFailedRef = useLatestRef(loadFailed)
  const refreshingRef = useLatestRef(refreshing)
  const pendingNavDateRef = useLatestRef(pendingNavDate)

  const clearConflictUndo = useCallback(() => {
    if (discardedConflictRef.current === null) return
    discardedConflictRef.current = null
    setDiscardedConflict(null)
    if (conflictUndoTimerRef.current !== null) {
      clearTimeout(conflictUndoTimerRef.current)
      conflictUndoTimerRef.current = null
    }
    const button = conflictUndoButtonRef.current
    if (button && document.activeElement === button && button.matches(':focus-visible')) {
      textareaRef.current?.focus()
    }
  }, [])

  useEffect(() => {
    if (discardedConflict?.focusUndo && discardedConflictRef.current === discardedConflict) {
      conflictUndoButtonRef.current?.focus()
    }
  }, [discardedConflict])

  // Write through to the ref so a synchronous read later in the same handler
  // (before React commits the state update) sees the new value.
  // Conflict undo applies only while the just-loaded text and Drive base are current.
  const setText = useCallback((value: string) => {
    if (textRef.current !== value) {
      clearConflictUndo()
      setDraftWrite(null)
      setLocalStatusSettled(null)
      // A manual save only covers the text the user submitted.
      if (pendingOfflineSaveRef.current && !autoSaveRef.current) setPendingOfflineSave(false)
      if (hasConflictRef.current) setChoices([])
      textEditGenRef.current += 1
    }
    textRef.current = value
    setTextState(value)
  }, [clearConflictUndo, textRef, hasConflictRef, pendingOfflineSaveRef, autoSaveRef, setPendingOfflineSave])

  const setSavedTextValue = useCallback((value: string | null) => {
    if (baseContentRef.current !== value) clearConflictUndo()
    savedTextRef.current = value ?? ''
    baseContentRef.current = value
    setSavedBaseContent(value)
  }, [clearConflictUndo, savedTextRef])

  const setBaseVersionValue = useCallback((value: string | null) => {
    if (baseVersionRef.current !== value) clearConflictUndo()
    baseVersionRef.current = value
    setBaseVersion(value)
  }, [baseVersionRef, clearConflictUndo])

  const setFileIdValue = useCallback((value: string | null) => {
    if (fileIdRef.current !== value) clearConflictUndo()
    fileIdRef.current = value
  }, [clearConflictUndo])

  const setHasConflict = useCallback((value: boolean) => {
    if (value) {
      clearedConflictRef.current = false
      clearConflictUndo()
    }
    comparisonRequest.current++
    setNewerConflict(null)
    setChoices([])
    hasConflictRef.current = value
    setHasConflictState(value)
  }, [clearConflictUndo, hasConflictRef])

  const setAutoSavePausedValue = useCallback((value: boolean) => {
    autoSavePausedRef.current = value
    setAutoSavePaused(value)
  }, [autoSavePausedRef])

  const setLoadingValue = useCallback((value: boolean) => {
    loadingRef.current = value
    setLoading(value)
  }, [loadingRef])

  useEffect(() => {
    if (!autoSave) setAutoSavePausedValue(false)
  }, [autoSave, setAutoSavePausedValue])

  const applyLoadedEntry = useCallback((entry: LoadedDiaryEntry | null) => {
    clearedConflictRef.current = false
    laggingLocalBaseRef.current = false
    setKeptLocalValue(false)
    setLocalCommitted(null)
    const driveText = entry?.entry.content ?? ''
    setText(driveText)
    setSavedTextValue(driveText)
    setBaseVersionValue(entry?.meta.version ?? null)

    setFileIdValue(entry?.meta.id ?? null)
  }, [setBaseVersionValue, setFileIdValue, setKeptLocalValue, setSavedTextValue, setText])

  // Restore the draft's original file identity, version, and text so that
  // a later save checks for changes since the draft was made.
  const submittedRef = useRef<Pick<DraftEntry, 'date' | 'content' | 'baseFileId' | 'baseVersion' | 'operationId'> | null>(null)
  const applyDraft = useCallback((draft: DraftEntry) => {
    draftMayExistRef.current = true
    submittedRef.current = draft
    laggingLocalBaseRef.current = true
    setKeptLocalValue(Boolean(draft.reviewPending && !draft.conflicted))
    setText(draft.content)
    setDraftWrite({ date: draft.date, content: draft.content, state: 'saved' })
    setLocalStatusSettled({ date: draft.date, content: draft.content })
    setSavedTextValue(draft.baseContent)
    setBaseVersionValue(draft.baseVersion)
    setFileIdValue(draft.baseFileId ?? null)
    setAutoSavePausedValue(Boolean(draft.reviewPending))
    setPendingOfflineSave(!isRecoveryOnly(draft))
    setStatus(t.entry.draftRestored)
  }, [setAutoSavePausedValue, setBaseVersionValue, setFileIdValue, setKeptLocalValue, setPendingOfflineSave, setSavedTextValue, setText, t])

  const dateKnownAbsent = diaryListLoaded === true && knownDates !== undefined && !knownDates.has(date)
  const isNewEmptyEntry = dateKnownAbsent && text === '' && savedText === '' && baseVersion === null
  // Read (not depended on) by the load effect below — see its comment. Kept fresh
  // every render, same pattern as the other useLatestRef snapshots in this file.
  const dateKnownAbsentRef = useLatestRef(dateKnownAbsent)

  useEffect(() => {
    // Deliberately *not* keyed on dateKnownAbsent (read via a ref instead, below) —
    // only on `date`. dateKnownAbsent flips false→true right after this tab's own
    // save of a brand-new date (useDiary.save updates the cache before returning);
    // if it were a dependency, that flip would re-run this whole effect for the
    // *same* date a save() just handled, resetting s3Status and reissuing
    // pollS3Status with no `since` — invalidating the save-scoped poll started in
    // save() via the s3PollTokenRef bump, since the server treats a since-less
    // check as "nothing is actively working on this" and answers an immediate
    // false 'unconfirmed' instead of 'pending'. (An earlier fix guarded this with
    // a "loaded for this date already" ref instead of dropping the dependency —
    // that ref persisted across React StrictMode's dev-only double-invoke of this
    // effect on mount, so the second, real invocation saw it already "loaded" and
    // returned immediately, permanently stranding the editor on its skeleton.)
    let cancelled = false
    const fromStartupPreview = startupCachedContentRef.current !== undefined
    if (expiredEntryLoadRef.current?.date !== date) expiredEntryLoadRef.current = null
    const forceNetworkFromLock = forceNetworkOnReloadRef.current
    forceNetworkOnReloadRef.current = false
    const forceNetwork = fromStartupPreview || expiredEntryLoadRef.current?.forceNetwork === true || forceNetworkFromLock
    const pendingBgSave = bgSavesByDateRef.current.get(date)
    const resumeBgSave = !forceNetwork && pendingBgSave !== undefined
    const finishLoading = () => {
      expiredEntryLoadRef.current = null
      if (fromStartupPreview) onStartupEntryLoadedRef.current?.()
      setLoadingValue(false)
    }
    // If we already know this date has no entry (list is loaded and date absent),
    // skip the skeleton — show the empty editor immediately.
    // Even a date missing from Drive may have an encrypted local draft. Do not
    // let typing begin until its asynchronous lookup has completed.
    // When returning to a date whose background save is still in flight, restore
    // its snapshot immediately without showing the loading skeleton.
    const isNav = directionRef.current !== 0
    setSyncedDate(date)
    setRelatedPreview(previous => previous?.date === date ? previous : null)
    setHadSkeleton(false)
    setSkeletonDelayReady(!isNav)
    setLoadingValue(forceNetwork || (!resumeBgSave && (!dateKnownAbsentRef.current || !!draftOwner)))
    setRefreshing(false)
    setRemoteUpdateAvailable(false)
    if (resumeBgSave) {
      draftMayExistRef.current = true
      saveDraftOverwrittenRef.current = Boolean(pendingBgSave.draftOverwritten)
      setText(pendingBgSave.latestText)
      setSavedTextValue(pendingBgSave.savedText)
      setBaseVersionValue(pendingBgSave.baseVersion)
      setFileIdValue(pendingBgSave.fileId)
      savingContentRef.current = pendingBgSave.latestText
      savingRef.current = true
      setSaving(true)
      const reattached = pendingBgSave.resultPromise.then(r => r.kind === 'saved').finally(() => {
        if (saveInFlightRef.current === reattached) saveInFlightRef.current = null
        if (saveInFlightResultRef.current === pendingBgSave.resultPromise) saveInFlightResultRef.current = null
      })
      saveInFlightRef.current = reattached
      saveInFlightResultRef.current = pendingBgSave.resultPromise
    } else {
      savingRef.current = false
      savingContentRef.current = null
      saveInFlightRef.current = null
      saveInFlightResultRef.current = null
      setSaving(false)
      setText('')
      setSavedTextValue('')
      setBaseVersionValue(null)
      setFileIdValue(null)
    }

    setDiscardingNav(false)
    discardingNavRef.current = null
    setStatus('')
    setEntryTooLarge(false)
    setLoadFailed(false)
    setDraftReadFailed(false)
    setDraftKeyMismatch(false)
    setDraftWriteFailed(false)
    setDraftWrite(null)
    setLocalStatusSettled(null)
    setLocalCommitted(null)
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    draftWriteGenRef.current++
    if (!resumeBgSave) {
      draftMayExistRef.current = false
      saveDraftOverwrittenRef.current = false
    }
    setHasConflict(false)
    clearedConflictRef.current = false
    laggingLocalBaseRef.current = false
    setKeptLocalValue(false)
    setConflictRemote(null)
    setFollowupMergeBase(null)
    setAutoSavePausedValue(false)
    isComposingRef.current = false
    setIsComposing(false)
    setPendingOfflineSave(false)
    resetBackup()
    setShowHistoryModal(false)
    setDiscardedText(null)
    discardedShareAppend.current = undefined
    clearConflictUndo()
    if (discardToastTimerRef.current) { clearTimeout(discardToastTimerRef.current); discardToastTimerRef.current = null }
    if (justSavedTimerRef.current) { clearTimeout(justSavedTimerRef.current); justSavedTimerRef.current = null }
    setJustSaved(false)
    void (async () => {
      if (isSignedIn && !draftOwner) {
        if (!cancelled) { setDraftReadFailed(true); setLoadFailed(true); finishLoading() }
        return
      }
      if (resumeBgSave) {
        try {
          const result = await pendingBgSave.resultPromise
          if (cancelled) return
          await applyBackgroundSaveOutcomeRef.current(date, result, pendingBgSave.latestText)
        } catch (e) {
          if (!cancelled) {
            logClientError('save_resume', e)
            setStatus(t.entry.saveFailed)
          }
        } finally {
          if (!cancelled) {
            savingContentRef.current = null
            savingRef.current = false
            setSaving(false)
          }
        }
        return
      }
      if (pendingBgSave) {
        await pendingBgSave.promise
        if (cancelled) return
      }
      let entry: LoadedDiaryEntry | null = null
      const skipLookup = !forceNetwork && dateKnownAbsentRef.current && !pendingBgSave
      let loadError: unknown = null
      try {
        // A fresh list already establishes absence. Still read the local draft
        // below before enabling editing, but avoid a redundant Drive lookup.
        if (forceNetwork) entry = await getContentRef.current(date, { forceNetwork: true })
        else if (!skipLookup) entry = await getContentRef.current(date)
      } catch (e) {
        loadError = e
      }
      if (cancelled) return
      if (loadError instanceof TokenExpiredError) {
        expiredEntryLoadRef.current = { date, forceNetwork }
        // Keep the read-only preview on screen while Google credentials recover.
        if (!forceNetwork) setLoadingValue(false)
        return
      }
      let draft: DraftEntry | undefined
      try {
        draft = draftOwner ? await getDraft(date, draftOwner) : undefined
      } catch (error) {
        if (!cancelled) { setDraftReadFailed(true); setDraftKeyMismatch(error instanceof DraftKeyMismatchError); setLoadFailed(true); finishLoading() }
        return
      }
      if (cancelled) return
      // A new entry can finish syncing during getDraft. Save publishes the
      // cache before deleting the draft, even if the date list hasn't rendered.
      if (skipLookup && !draft) entry = peekCachedEntry?.(date) ?? null
      if (loadError === null) {
        if (draft && draft.content !== (entry?.entry.content ?? '')) {
          applyDraft(draft)
          if (draft.conflicted) {
            setHasConflict(true)
            setConflictRemote(entry)
            setStatus(t.entry.changedElsewhere)
          }
        } else {
          // No draft, or the draft already made it to Drive — drop it.
          if (draft && draftOwner) deleteDraft(date, draftOwner, draft.content, draft.savedAt).catch(() => {})
          applyLoadedEntry(entry)
          if (entry?.meta.version) {
            // Defence in depth alongside dropping dateKnownAbsent from this effect's
            // dependencies above: if this tab just saved this exact date, carry that
            // save's `since` into the open-poll so a still-in-flight mirror gets the
            // server's pending grace window instead of an immediate false
            // 'unconfirmed'.
            const since = recentSaveSinceFor(date)
            pollS3Status(date, entry.meta.version, since, { fileId: entry.meta.id })
          }
        }
      } else if (draft) {
        // Couldn't reach Drive but an offline draft exists — let the user keep
        // editing it, even if it has not been submitted for sync.
        applyDraft(draft)
      } else if (!forceNetwork && dateKnownAbsentRef.current && typeof navigator !== 'undefined' && !navigator.onLine) {
        // Offline on a date known to have no entry: writing is safe, the text
        // is preserved as a draft on the first save attempt.
        applyLoadedEntry(null)
      } else {
        setLoadFailed(true)
        setEntryTooLarge(loadError instanceof ResponseTooLargeError)
        setStatus(t.entry.failedToLoad)
      }
      finishLoading()
    })()
    return () => { cancelled = true }
  }, [date, loadAttempt, localMode, draftOwner, peekCachedEntry, applyLoadedEntry, applyDraft, pollS3Status, recentSaveSinceFor, resetBackup, clearConflictUndo, setAutoSavePausedValue, setBaseVersionValue, setFileIdValue, setHasConflict, setKeptLocalValue, setLoadingValue, setSavedTextValue, setText, textRef, writingLanguageRef, isComposingRef, startupCachedContentRef, onStartupEntryLoadedRef])

  const addSharedText = () => {
    if (loading || loadFailed || editorLockUnavailable || !pendingSharedText) return
    const previous = textRef.current.trimEnd()
    setText(previous ? `${previous}\n\n${pendingSharedText}` : pendingSharedText)
    shareAppends.current.set(date, { date, text: pendingSharedText, previousOccurrences: countOccurrences(previous, pendingSharedText) })
    onConsumeSharedText?.()
  }

  const directionRef = useRef(0)
  const navFromSwipeRef = useRef(false)
  const pendingSwipeCommitRef = useRef(false)
  const prevDateRef = useRef(date)
  if (date !== prevDateRef.current) {
    directionRef.current = date > prevDateRef.current ? 1 : -1
    navFromSwipeRef.current = pendingSwipeCommitRef.current
    pendingSwipeCommitRef.current = false
    prevDateRef.current = date
  }
  const hasNavigated = directionRef.current !== 0
  const entryTransitionCustom: EntryTransitionCustom = {
    dir: directionRef.current,
    fromSwipe: navFromSwipeRef.current,
    reducedMotion: Boolean(reducedMotion),
  }
  const isSwiping = swipePeek !== null
  const isDatePending = syncedDate !== date
  const showLoading = loading || isDatePending
  // Never flash the outgoing day's length or the temporary empty editor.
  // Keep the label in place until this date's content or draft is ready.
  const showLocalFilePath = Boolean(localMode && localFilePath) && !showLoading && !loadFailed && baseVersion !== null
  const showCharCount = showLoading ? !dateKnownAbsent : !loadFailed && !isNewEmptyEntry
  const charCount = showLoading ? startupCachedContent?.length ?? cachedCharCount ?? null : text.length
  const showSkeletonNow = showLoading && !isDatePending && startupCachedContent === undefined && skeletonDelayReady

  useEffect(() => {
    if (!loading || syncedDate !== date || startupCachedContent !== undefined) return
    if (skeletonDelayReady) {
      setHadSkeleton(true)
      return
    }
    const timer = window.setTimeout(() => {
      setSkeletonDelayReady(true)
      setHadSkeleton(true)
    }, SKELETON_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [date, loading, syncedDate, skeletonDelayReady, startupCachedContent])
  const currentDateRef = useRef(date)
  const dateGenerationRef = useRef(0)
  if (currentDateRef.current !== date) dateGenerationRef.current += 1
  currentDateRef.current = date

  const isDirty = text !== savedText
  const draftTimerRef = useRef<number | null>(null)
  const savingContentRef = useRef<string | null>(null)

  const cancelPendingDraftWrite = useCallback(() => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    draftWriteGenRef.current += 1
  }, [])

  const isActiveNavDiscard = useCallback((forDate: string) => {
    const active = discardingNavRef.current
    return active !== null && active.date === forDate && active.revision === textEditGenRef.current && pendingNavDateRef.current === active.target
  }, [pendingNavDateRef])

  const persistLocalDraft = useCallback(async (content: string, forDate: string, conflicted = false, options?: { force?: boolean; unsubmitted?: boolean }): Promise<boolean> => {
    if (!draftOwner) return false
    if (currentDateRef.current !== forDate) return true
    // A tab that does not own the edit lock must not overwrite the owner's
    // shared draft. The takeover flush runs while still 'held', before the
    // state flips to 'blocked', so it is unaffected.
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return true
    if (isActiveNavDiscard(forDate)) return true
    // An online Drive request in flight is already the recovery path for its
    // snapshot (unless a newer draft already overwrote it). Offline edits still
    // need a completed encrypted local write. Takeover flushes pass force=true
    // so an in-flight save is still persisted to IDB before handing over.
    const alreadyPreserved = () => !conflicted && !options?.force && (
      content === savedTextRef.current ||
      (isOnline && savingRef.current && savingContentRef.current === content && !saveDraftOverwrittenRef.current)
    )
    if (alreadyPreserved()) return true
    const gen = ++draftWriteGenRef.current
    if (!conflicted && !isOnline && currentDateRef.current === forDate && textRef.current === content) {
      setDraftWrite({ date: forDate, content, state: 'pending' })
    }
    const isCurrent = () => draftWriteGenRef.current === gen && currentDateRef.current === forDate && textRef.current === content
    try {
      const existing = await getDraft(forDate, draftOwner)
      if (!isCurrent() || alreadyPreserved()) return true
      draftMayExistRef.current = true
      saveDraftOverwrittenRef.current = true
      const nextConflicted = conflicted ? true : (clearedConflictRef.current ? false : existing?.conflicted)
      // A late pagehide/lock flush must not demote the same submitted snapshot.
      const submitted = !keptLocalRef.current && !options?.unsubmitted && (
        savingContentRef.current === content || pendingOfflineSaveRef.current ||
        (existing?.content === content && existing.recoveryOnly === false)
      )
      await putDraft({
        owner: draftOwner,
        date: forDate,
        content,
        recoveryOnly: autoSavePausedRef.current || keptLocalRef.current || (!autoSaveRef.current && !submitted),
        ...((autoSavePausedRef.current || keptLocalRef.current) ? { reviewPending: true } : {}),
        baseFileId: fileIdRef.current,
        baseVersion: baseVersionRef.current,
        baseContent: baseContentRef.current,
        savedAt: nextDraftCheckpointTime(),
        ...(nextConflicted ? { conflicted: true } : {}),
      })
      if (isCurrent()) {
        setDraftWriteFailed(false)
        if (!conflicted) setDraftWrite({ date: forDate, content, state: 'saved' })
      }
      return true
    } catch {
      if (isCurrent()) {
        setDraftWriteFailed(true)
        if (!conflicted) setDraftWrite({ date: forDate, content, state: 'failed' })
      }
      return false
    }
  }, [draftOwner, baseVersionRef, keptLocalRef, savedTextRef, savingRef, textRef, isOnline, autoSaveRef, pendingOfflineSaveRef, autoSavePausedRef, isActiveNavDiscard])

  const flushLocalDraft = useCallback((options?: { force?: boolean; settle?: boolean }): Promise<boolean> => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    if (loadingRef.current) return Promise.resolve(false)
    const conflicted = hasConflictRef.current
    if (!conflicted && textRef.current === savedTextRef.current) return Promise.resolve(true)
    const forDate = currentDateRef.current
    if (isActiveNavDiscard(forDate)) return Promise.resolve(true)
    const content = textRef.current
    return persistLocalDraft(content, forDate, conflicted, options).then(ok => {
      const settled = ok && !conflicted
      if (settled && options?.settle && currentDateRef.current === forDate && textRef.current === content) {
        setLocalStatusSettled({ date: forDate, content })
      }
      return settled
    })
  }, [hasConflictRef, loadingRef, persistLocalDraft, savedTextRef, textRef, isActiveNavDiscard])

  // Keep a small, account-scoped local recovery point while typing, and remove
  // any stale non-conflicted draft if the user edits back to the saved text.
  useEffect(() => {
    if (!draftOwner || loading || isComposing || editorLockUnavailable) return
    if (!isDirty && !hasConflict) {
      if (!draftMayExistRef.current) return
      cancelPendingDraftWrite()
      const gen = draftWriteGenRef.current
      const forDate = date
      const expectedCleanText = text
      if (laggingLocalBaseRef.current) {
        const keepCurrentCleanDraft = keptLocalRef.current
        // A restored draft's baseContent or keepLocal base can lag Drive; avoid
        // dropping a kept-local draft equal to the clean editor text, and replace
        // or drop any stale non-conflicted edit that differs from it.
        void getDraft(forDate, draftOwner).then(existing => {
          if (draftWriteGenRef.current !== gen || currentDateRef.current !== forDate || textRef.current !== expectedCleanText) return
          if (keepCurrentCleanDraft) {
            if (existing?.conflicted) return
            if (existing && existing.content === expectedCleanText && existing.recoveryOnly === true && existing.reviewPending === true) return
            return putDraft({
              owner: draftOwner,
              date: forDate,
              content: expectedCleanText,
              recoveryOnly: true,
              reviewPending: true,
              baseFileId: fileIdRef.current,
              baseVersion: baseVersionRef.current,
              baseContent: baseContentRef.current,
              savedAt: nextDraftCheckpointTime(),
            })
          }
          if (!existing || existing.conflicted || existing.content === expectedCleanText) return
          return deleteDraft(forDate, draftOwner, existing.content, existing.savedAt)
        }).then(() => {
          if (!keepCurrentCleanDraft && draftWriteGenRef.current === gen && currentDateRef.current === forDate && textRef.current === expectedCleanText) {
            draftMayExistRef.current = false
          }
        }).catch(() => {})
        return
      }
      draftMayExistRef.current = false
      void deleteDraft(forDate, draftOwner).catch(() => {})
      return
    }
    const content = text
    if (!isOnline && isDirty) setDraftWrite({ date, content, state: 'pending' })
    const timer = window.setTimeout(() => {
      if (draftTimerRef.current === timer) draftTimerRef.current = null
      void persistLocalDraft(content, date, hasConflict)
    }, 350)
    draftTimerRef.current = timer
    return () => {
      window.clearTimeout(timer)
      if (draftTimerRef.current === timer) draftTimerRef.current = null
    }
  }, [date, draftOwner, isDirty, loading, hasConflict, keptLocal, isComposing, editorLockUnavailable, text, cancelPendingDraftWrite, persistLocalDraft, isOnline, textRef, keptLocalRef])

  useEffect(() => {
    if (autoSave || !draftOwner || loading || isComposing || editorLockUnavailable || !isDirty || hasConflict) return
    const forDate = date
    const content = text
    const timer = window.setTimeout(() => {
      if (currentDateRef.current === forDate && textRef.current === content && !isComposingRef.current) {
        setLocalStatusSettled({ date: forDate, content })
      }
    }, LOCAL_STATUS_SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [autoSave, date, draftOwner, editorLockUnavailable, hasConflict, isComposing, isComposingRef, isDirty, loading, text, textRef])

  // Flush the 350ms debounced local draft immediately when the tab is hidden or
  // leaving so keystrokes typed in the last moments are still recovered locally.
  useEffect(() => {
    if (!draftOwner) return
    const onVisibility = () => { if (document.visibilityState === 'hidden') void flushLocalDraft() }
    const onPageHide = () => { void flushLocalDraft() }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [draftOwner, flushLocalDraft])

  const isLocallyCommitted = Boolean(
    !demoMode && !localMode && draftOwner &&
    localCommitted?.date === date && localCommitted.content === text &&
    !hasConflict && !keptLocal && !draftWriteFailed,
  )

  useEffect(() => {
    onDirtyChange(((isDirty && !isLocallyCommitted) || hasConflict || keptLocal) && !editorLockUnavailable)
  }, [isDirty, isLocallyCommitted, hasConflict, keptLocal, editorLockUnavailable, onDirtyChange])

  const displayedReauthResult = useRef<LoadedDiaryEntry | null>(null)
  useEffect(() => {
    if (!reauthSaveResult || reauthSaveResult.entry.date !== date || displayedReauthResult.current === reauthSaveResult) return
    displayedReauthResult.current = reauthSaveResult
    notifySavedShare(reauthShareAppend.current, reauthSaveResult)
    reauthShareAppend.current = undefined

    const content = reauthSaveResult.entry.content
    const currentText = textRef.current
    const previousSavedText = savedTextRef.current

    const newVersion = reauthSaveResult.meta.version ?? null
    clearedConflictRef.current = false
    laggingLocalBaseRef.current = false
    setKeptLocalValue(false)
    setSavedTextValue(content)
    setBaseVersionValue(newVersion)

    setFileIdValue(reauthSaveResult.meta.id)

    // This landed via a real Drive write (the retried save), which schedules a
    // mirror server-side same as any other save — give it the same since-scoped
    // pending grace window as save()/overwriteRemote instead of an immediate,
    // possibly-false 'unconfirmed' check. Anchored to Drive's own modifiedTime
    // rather than the local clock — see save()'s identical comment below.
    const attemptStartedAt = reauthSaveResult.meta.modifiedTime ?? new Date().toISOString()
    lastSaveAtRef.current = { date, at: attemptStartedAt }
    resetS3ForVersion(date, newVersion, attemptStartedAt, reauthSaveResult.meta.id)

    if (currentText === previousSavedText || currentText === content) {
      setText(content)
      triggerJustSaved(date)
      setStatus(t.session.saveRestored)
    }
  }, [date, reauthSaveResult, triggerJustSaved, notifySavedShare, t.session.saveRestored, setBaseVersionValue, setFileIdValue, setSavedTextValue, setText, resetS3ForVersion])

  const displayedReauthFailure = useRef<ReauthSaveFailure | null>(null)
  useEffect(() => {
    if (!reauthSaveFailure || reauthSaveFailure.date !== date || displayedReauthFailure.current === reauthSaveFailure) return
    displayedReauthFailure.current = reauthSaveFailure
    if (reauthSaveFailure.error instanceof EntryConflictError) {
      setHasConflict(true)
      setConflictRemote(reauthSaveFailure.error.remote)
    }
    if (reauthSaveFailure.draftRetained) draftMayExistRef.current = true
    setStatus(reauthSaveFailure.draftRetained ? t.session.saveStillDraft : t.session.saveStillUnsaved)
  }, [date, reauthSaveFailure, setHasConflict, t.session.saveStillDraft, t.session.saveStillUnsaved])

  const onCancelNavigationRef = useLatestRef(onCancelNavigation)
  const onBackgroundSavingChangeRef = useLatestRef(onBackgroundSavingChange)
  const onBackgroundSaveErrorRef = useLatestRef(onBackgroundSaveError)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  type InFlightSaveResult =
    | { kind: 'saved'; entry: LoadedDiaryEntry }
    | { kind: 'conflict'; remote: LoadedDiaryEntry | null }
    | { kind: 'expired' }
    | { kind: 'failed'; error?: unknown }

  interface BackgroundSaveRecord {
    promise: Promise<void>
    resultPromise: Promise<InFlightSaveResult>
    latestText: string
    savedText: string | null
    baseVersion: string | null
    fileId: string | null
    draftOverwritten?: boolean
  }

  const saveInFlightRef = useRef<Promise<boolean> | null>(null)
  const saveInFlightResultRef = useRef<Promise<InFlightSaveResult> | null>(null)
  const bgSavesByDateRef = useRef<Map<string, BackgroundSaveRecord>>(new Map())

  const reportBackgroundSaveError = useCallback((forDate: string, error: unknown) => {
    if (!mountedRef.current) return
    if (error instanceof TokenExpiredError) return
    if (error instanceof DOMException && error.name === 'AbortError') return
    if (isTransientDriveError(error)) return
    onBackgroundSaveErrorRef.current?.({
      date: forDate,
      kind: error instanceof EntryConflictError ? 'conflict' : 'error',
    })
  }, [onBackgroundSaveErrorRef])

  const trackBackgroundSave = useCallback((
    forDate: string,
    task: Promise<unknown>,
    snapshot: Omit<BackgroundSaveRecord, 'promise'>,
  ) => {
    const record: BackgroundSaveRecord = {
      ...snapshot,
      promise: Promise.resolve(),
    }
    const tracked = task.then(() => {}, () => {}).finally(() => {
      if (bgSavesByDateRef.current.get(forDate) === record) {
        bgSavesByDateRef.current.delete(forDate)
        if (mountedRef.current) onBackgroundSavingChangeRef.current?.(bgSavesByDateRef.current.size > 0)
      }
    })
    record.promise = tracked
    bgSavesByDateRef.current.set(forDate, record)
    if (mountedRef.current) onBackgroundSavingChangeRef.current?.(true)
    return tracked
  }, [onBackgroundSavingChangeRef])

  const applySavedResult = useEvent(async (
    forDate: string,
    saved: LoadedDiaryEntry,
    baselineText: string,
    explicit: boolean,
  ): Promise<boolean> => {
    const newVersion = saved.meta.version ?? null
    const savedContent = saved.entry.content
    const merged = savedContent !== baselineText
    const rebased = merged ? mergeConflictTexts(textRef.current, savedContent, baselineText) : null
    const needsReview = rebased?.kind === 'combined'
    if (needsReview) {
      // Keep the working text and its original Drive base until the user
      // resolves the overlap with the version that was just saved.
      setFollowupMergeBase(baselineText)
      setHasConflict(true)
      setConflictRemote(saved)
    } else {
      if (rebased) {
        setText(rebased.text)
      }
      setSavedTextValue(savedContent)
      setBaseVersionValue(newVersion)
      setFileIdValue(saved.meta.id)
    }
    setPendingOfflineSave(false)
    setAutoSavePausedValue(false)
    setRemoteUpdateAvailable(false)
    setLocalCommitted(null)
    if (!needsReview) {
      clearedConflictRef.current = false
      laggingLocalBaseRef.current = false
      setKeptLocalValue(false)
      triggerJustSaved(forDate)
    }
    // Captured only once the Drive save itself has resolved — the mirror is
    // scheduled server-side after that response, so starting the clock any
    // earlier would burn part of the poll/grace budget on the Drive round
    // trip instead of the mirror's own latency. Anchored to Drive's own
    // modifiedTime (a server-side timestamp) rather than the local clock —
    // a skewed browser clock would otherwise throw off the server's
    // PENDING_GRACE_MS/freshSaveError comparisons against `since`.
    const attemptStartedAt = saved.meta.modifiedTime ?? new Date().toISOString()
    lastSaveAtRef.current = { date: forDate, at: attemptStartedAt }
    pollS3Status(forDate, newVersion, attemptStartedAt, { fileId: saved.meta.id })
    if (needsReview) {
      setStatus(t.entry.changedElsewhere)
      haptics.warning()
      if (draftOwner) await persistLocalDraft(textRef.current, forDate, true)
      return false
    }
    setStatus(merged ? t.entry.mergedAndSaved : savedStatus)
    if (draftOwner && textRef.current !== savedContent && !isComposingRef.current && (rebased || saveDraftOverwrittenRef.current)) {
      await persistLocalDraft(textRef.current, forDate, false, { force: true })
    } else if (!saveDraftOverwrittenRef.current && textRef.current === savedContent) {
      draftMayExistRef.current = false
    }
    if (explicit) haptics.success()
    return true
  })

  const applySaveError = useEvent((error: unknown, explicit: boolean) => {
    // Offline: the fetch never reached Drive. Keep the edits dirty and let the
    // reconnect effect retry rather than reporting a hard failure.
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setPendingOfflineSave(true)
      setStatus(t.entry.offlineSavePending)
      return
    }
    if (error instanceof EntryConflictError) {
      setFollowupMergeBase(null)
      setHasConflict(true)
      setConflictRemote(error.remote)
      setRemoteUpdateAvailable(false)
      setStatus(t.entry.changedElsewhere)
      haptics.warning()
    } else if (!(error instanceof DOMException && error.name === 'AbortError')) {
      setStatus(t.entry.saveFailed)
      if (explicit) haptics.error()
    }
  })

  const applyBackgroundSaveOutcome = useEvent(async (
    forDate: string,
    result: InFlightSaveResult,
    baselineText: string,
  ) => {
    if (result.kind === 'saved') {
      await applySavedResult(forDate, result.entry, baselineText, false)
    } else if (result.kind === 'conflict') {
      setFollowupMergeBase(null)
      setHasConflict(true)
      setConflictRemote(result.remote)
      setRemoteUpdateAvailable(false)
      setStatus(t.entry.changedElsewhere)
      haptics.warning()
    } else if (result.kind === 'failed') {
      applySaveError(result.error, false)
    }
  })
  const applyBackgroundSaveOutcomeRef = useLatestRef(applyBackgroundSaveOutcome)

  const save = useCallback((explicit = true, options?: AutoSaveSaveOptions): Promise<boolean> => {
    if (saveInFlightRef.current) return saveInFlightRef.current
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return Promise.resolve(false)
    if (savingRef.current || loadFailedRef.current || hasConflictRef.current) return Promise.resolve(false)
    cancelPendingDraftWrite()
    saveDraftOverwrittenRef.current = false
    draftMayExistRef.current = true
    const currentText = textRef.current
    const sharedAppend = captureShareAppend(date, currentText)
    const currentFileId = fileIdRef.current
    const currentBaseVersion = baseVersionRef.current
    const currentBaseContent = baseContentRef.current
    const canUseLocalFirstCommit = !demoMode && !localMode && Boolean(draftOwner)
    const previous = submittedRef.current
    const operationId = canUseLocalFirstCommit
      ? (previous?.date === date && previous.content === currentText && previous.baseVersion === currentBaseVersion &&
          previous.baseFileId === currentFileId && previous.operationId) || crypto.randomUUID()
      : undefined
    submittedRef.current = { date, content: currentText, baseVersion: currentBaseVersion, baseFileId: currentFileId, operationId }
    savingContentRef.current = currentText
    savingRef.current = true
    setSaving(true)
    if (explicit && !canUseLocalFirstCommit) startSave()
    if (explicit) {
      setStatus('')
      setAutoSavePausedValue(false)
      setKeptLocalValue(false)
    }
    let resolveResult!: (value: InFlightSaveResult) => void
    const resultPromise = new Promise<InFlightSaveResult>(resolve => { resolveResult = resolve })
    const run = async (): Promise<boolean> => {
      let success = false
      const dateGeneration = dateGenerationRef.current
      let preCommittedTime: number | undefined
      let saveSettled = false
      let draftCommitError: Error | undefined
      let draftPromise: Promise<{ ok: true } | { ok: false; error: unknown }> | undefined
      try {
        if (canUseLocalFirstCommit && draftOwner) {
          const checkpointTime = nextDraftCheckpointTime()
          preCommittedTime = checkpointTime
          draftPromise = putDraft({
            owner: draftOwner,
            operationId,
            date,
            content: currentText,
            baseFileId: currentFileId,
            baseVersion: currentBaseVersion,
            baseContent: currentBaseContent,
            savedAt: checkpointTime,
            recoveryOnly: false,
          }).then(
            () => {
              if (!saveSettled && dateGenerationRef.current === dateGeneration && textRef.current === currentText) {
                setLocalCommitted({ date, content: currentText, savedAt: checkpointTime })
                setDraftWrite({ date, content: currentText, state: 'saved' })
                setDraftWriteFailed(false)
              }
              if (!saveSettled && explicit) haptics.success()
              return { ok: true as const }
            },
            (error: unknown) => {
              if (dateGenerationRef.current === dateGeneration) {
                setDraftWriteFailed(true)
                setStatus(t.entry.offlineDraftFailed)
                if (explicit) haptics.error()
              }
              return { ok: false as const, error }
            },
          )
        }
        const pendingDraft = draftPromise
        const waitForDraft = pendingDraft
          ? async () => {
              const result = await pendingDraft
              if (!result.ok) {
                draftCommitError = new Error('Could not save local draft', { cause: result.error })
                throw draftCommitError
              }
            }
          : undefined
        const saved = await onSaveRef.current(date, currentText, currentBaseVersion, undefined, currentBaseContent, {
          ...options,
          ...(operationId ? { operationId } : {}),
          keepalive: options?.keepalive ?? canUseLocalFirstCommit,
          controlKeepalive: options?.keepalive ?? false,
          baseFileId: currentFileId,
          mergeOnConflict: true,
          ...(preCommittedTime !== undefined ? { skipDraftCheckpoint: true, draftSavedAt: preCommittedTime } : {}),
          ...(!options?.keepalive && waitForDraft ? { beforeAcquire: waitForDraft } : {}),
        })
        saveSettled = true
        notifySavedShare(sharedAppend, saved)
        if (dateGenerationRef.current !== dateGeneration) {
          lastSaveAtRef.current = { date, at: saved.meta.modifiedTime ?? new Date().toISOString() }
          resolveResult({ kind: 'saved', entry: saved })
          return true
        }
        const savedContent = saved.entry.content
        const merged = savedContent !== currentText
        const rebased = merged ? mergeConflictTexts(textRef.current, savedContent, currentText) : null
        const needsReview = rebased?.kind === 'combined'
        success = await applySavedResult(date, saved, currentText, explicit)
        if (needsReview) {
          resolveResult({ kind: 'conflict', remote: saved })
          return false
        }
        resolveResult({ kind: 'saved', entry: saved })
        return true
      } catch (e) {
        saveSettled = true
        if (draftPromise) await draftPromise
        if (draftCommitError && e === draftCommitError) {
          resolveResult({ kind: 'failed', error: e })
          return false
        }
        if (e instanceof TokenExpiredError) {
          reauthShareAppend.current = sharedAppend
          resolveResult({ kind: 'expired' })
        } else if (e instanceof EntryConflictError) {
          resolveResult({ kind: 'conflict', remote: e.remote })
        } else {
          resolveResult({ kind: 'failed', error: e })
        }
        if (dateGenerationRef.current !== dateGeneration) {
          if (currentDateRef.current !== date) reportBackgroundSaveError(date, e)
          return false
        }
        if (navigator.onLine || autoSaveRef.current || textRef.current === currentText) applySaveError(e, explicit)
        return false
      } finally {
        saveSettled = true
        if (draftPromise) await draftPromise
        if (dateGenerationRef.current === dateGeneration) {
          savingContentRef.current = null
          savingRef.current = false
          setSaving(false)
        }
        if (explicit && !canUseLocalFirstCommit && mountedRef.current) completeSave(success)
      }
    }
    const pending = run().finally(() => {
      if (saveInFlightRef.current === pending) saveInFlightRef.current = null
      if (saveInFlightResultRef.current === resultPromise) saveInFlightResultRef.current = null
    })
    saveInFlightRef.current = pending
    saveInFlightResultRef.current = resultPromise
    return pending
  }, [date, draftOwner, savedStatus, t, captureShareAppend, notifySavedShare, setAutoSavePausedValue, setBaseVersionValue, setFileIdValue, setHasConflict, setSavedTextValue, setText, startSave, completeSave, pollS3Status, triggerJustSaved, persistLocalDraft, reportBackgroundSaveError])

  const handleExplicitSave = useCallback(async () => {
    const ok = await save(true)
    if (ok && pendingNavDateRef.current) {
      onCancelNavigationRef.current()
    }
  }, [save])

  const handleSaveAndNavigate = useCallback(async () => {
    const target = pendingNavDateRef.current
    if (!demoMode && !localMode && draftOwner) {
      const leavingDate = date
      const latestText = textRef.current
      const savedAtLeave = savedTextRef.current
      const leaveBaseVersion = baseVersionRef.current
      const leaveFileId = fileIdRef.current
      const leaveBaseContent = baseContentRef.current
      const checkpointTime = nextDraftCheckpointTime()
      try {
        await putDraft({
          owner: draftOwner,
          date: leavingDate,
          content: latestText,
          baseFileId: leaveFileId,
          baseVersion: leaveBaseVersion,
          baseContent: leaveBaseContent,
          savedAt: checkpointTime,
          recoveryOnly: false,
        })
      } catch {
        setDraftWriteFailed(true)
        if (pendingNavDateRef.current === target) onCancelNavigation()
        return
      }
      if (pendingNavDateRef.current !== target) return
      if (!saveInFlightRef.current && latestText !== savedAtLeave) {
        const pending = save(false)
        const resultPromise = saveInFlightResultRef.current ?? pending.then((): InFlightSaveResult => ({ kind: 'failed' }))
        trackBackgroundSave(leavingDate, pending, {
          resultPromise,
          latestText,
          savedText: savedAtLeave,
          baseVersion: leaveBaseVersion,
          fileId: leaveFileId,
        })
      }
      onPendingNavigate()
      return
    }
    let ok: boolean
    do {
      ok = await save(true)
    } while (ok && pendingNavDateRef.current === target && textRef.current !== savedTextRef.current)
    if (pendingNavDateRef.current !== target) return
    if (ok) onPendingNavigate()
    else onCancelNavigation()
  }, [demoMode, localMode, draftOwner, date, save, trackBackgroundSave, onPendingNavigate, onCancelNavigation, pendingNavDateRef, textRef, savedTextRef, baseVersionRef])

  const handleDiscardAndNavigate = useCallback(async () => {
    const target = pendingNavDateRef.current
    if (!target || discardingNavRef.current !== null) return
    const capturedDate = date
    const generation = dateGenerationRef.current
    const revision = textEditGenRef.current
    const isLockUnavailable = () =>
      editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked'
    if (isLockUnavailable()) {
      onPendingNavigate()
      return
    }
    cancelPendingDraftWrite()
    draftMayExistRef.current = false
    shareAppends.current.delete(capturedDate)
    if (!draftOwner) {
      onPendingNavigate()
      return
    }
    const lock = { date: capturedDate, revision, target }
    discardingNavRef.current = lock
    setDiscardingNav(true)
    try {
      await deleteDraft(capturedDate, draftOwner)
      if (dateGenerationRef.current !== generation || isLockUnavailable()) return
      if (textEditGenRef.current !== revision || pendingNavDateRef.current !== target) {
        if (discardingNavRef.current === lock) discardingNavRef.current = null
        if (textRef.current !== savedTextRef.current || hasConflictRef.current || keptLocalRef.current) {
          void persistLocalDraft(textRef.current, capturedDate, hasConflictRef.current, { force: true })
        }
        return
      }
      onPendingNavigate()
    } catch {
      if (dateGenerationRef.current === generation) {
        draftMayExistRef.current = true
        setDraftWriteFailed(true)
      }
    } finally {
      if (discardingNavRef.current === lock) {
        discardingNavRef.current = null
      }
      if (dateGenerationRef.current === generation) {
        setDiscardingNav(false)
      }
    }
  }, [date, draftOwner, cancelPendingDraftWrite, onPendingNavigate, pendingNavDateRef, persistLocalDraft, textRef, savedTextRef, hasConflictRef, keptLocalRef])

  const isOfflineForNav = !isOnline || (typeof navigator !== 'undefined' && !navigator.onLine)
  const autoNavHandled = pendingNavDate !== null && autoSave && !autoSavePaused && !hasConflict && !loadFailed && failedAutoNavDate !== pendingNavDate
  const autoNavSaving = autoNavHandled && isOfflineForNav

  // Persist before switching dates offline; when online in auto-save mode,
  // snapshot & dispatch the save in the background and navigate immediately.
  useEffect(() => {
    setFailedAutoNavDate(null)
    if (!pendingNavDate || !autoSave || autoSavePaused || hasConflict || loadFailed) return
    if (!isOnline || (typeof navigator !== 'undefined' && !navigator.onLine)) {
      let active = true
      void (async () => {
        const draftOk = await flushLocalDraft()
        if (!active) return
        if (draftOk) onPendingNavigate()
        else setFailedAutoNavDate(pendingNavDate)
      })()
      return () => { active = false }
    }

    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    const leavingDate = date
    const latestText = textRef.current
    const savedAtLeave = savedTextRef.current
    const leaveBaseVersion = baseVersionRef.current
    const leaveFileId = fileIdRef.current

    if (!saveInFlightRef.current && latestText !== savedAtLeave) {
      const pending = save(false)
      const resultPromise = saveInFlightResultRef.current ?? pending.then((): InFlightSaveResult => ({ kind: 'failed' }))
      trackBackgroundSave(leavingDate, pending, {
        resultPromise,
        latestText,
        savedText: savedAtLeave,
        baseVersion: leaveBaseVersion,
        fileId: leaveFileId,
      })
    } else if (saveInFlightRef.current) {
      const prevPromise = saveInFlightResultRef.current
      const prevText = savingContentRef.current
      if (latestText === prevText && prevPromise) {
        if (saveDraftOverwrittenRef.current && draftOwner) {
          const origFileId = leaveFileId
          const origBaseVersion = leaveBaseVersion
          const origBaseContent = baseContentRef.current
          const checkpointTime = nextDraftCheckpointTime()
          const checkpointPromise = putDraft({
            owner: draftOwner,
            recoveryOnly: false,
            date: leavingDate,
            content: latestText,
            baseFileId: origFileId,
            baseVersion: origBaseVersion,
            baseContent: origBaseContent,
            savedAt: checkpointTime,
          }).catch(() => {})
          const cleanupTask = (async () => {
            const [prevResult] = await Promise.all([prevPromise, checkpointPromise])
            if (prevResult.kind === 'saved') {
              if (currentDateRef.current !== leavingDate) {
                await deleteDraft(leavingDate, draftOwner, latestText, checkpointTime).catch(() => {})
              }
            } else if (prevResult.kind === 'conflict') {
              await markDraftConflicted({
                owner: draftOwner,
                date: leavingDate,
                content: latestText,
                baseFileId: origFileId,
                baseVersion: origBaseVersion,
                baseContent: origBaseContent,
                savedAt: checkpointTime,
              }).catch(() => {})
            }
          })()
          trackBackgroundSave(leavingDate, cleanupTask, {
            resultPromise: prevPromise,
            latestText,
            savedText: savedAtLeave,
            baseVersion: leaveBaseVersion,
            fileId: leaveFileId,
            draftOverwritten: true,
          })
        } else {
          trackBackgroundSave(leavingDate, saveInFlightRef.current, {
            resultPromise: prevPromise,
            latestText,
            savedText: savedAtLeave,
            baseVersion: leaveBaseVersion,
            fileId: leaveFileId,
            draftOverwritten: false,
          })
        }
      } else if (prevPromise) {
        const origFileId = leaveFileId
        const origBaseVersion = leaveBaseVersion
        const origBaseContent = baseContentRef.current
        const checkpointTime = draftOwner ? nextDraftCheckpointTime() : undefined
        const checkpointPromise = draftOwner && checkpointTime !== undefined
          ? putDraft({
              owner: draftOwner,
              recoveryOnly: false,
              date: leavingDate,
              content: latestText,
              baseFileId: origFileId,
              baseVersion: origBaseVersion,
              baseContent: origBaseContent,
              savedAt: checkpointTime,
            }).catch(() => {})
          : Promise.resolve()
        let resolveFollowUp!: (value: InFlightSaveResult) => void
        const followUpResultPromise = new Promise<InFlightSaveResult>(resolve => { resolveFollowUp = resolve })
        const followUp = (async () => {
          const [prevResult] = await Promise.all([prevPromise, checkpointPromise])
          if (prevResult.kind !== 'saved') {
            if (prevResult.kind === 'conflict' && draftOwner && checkpointTime !== undefined) {
              await markDraftConflicted({
                owner: draftOwner,
                date: leavingDate,
                content: latestText,
                baseFileId: origFileId,
                baseVersion: origBaseVersion,
                baseContent: origBaseContent,
                savedAt: checkpointTime,
              }).catch(() => {})
            }
            resolveFollowUp(prevResult)
            return
          }
          const prevSaved = prevResult.entry
          let textToSave = latestText
          if (prevText !== null && prevSaved.entry.content !== prevText) {
            const rebased = mergeConflictTexts(latestText, prevSaved.entry.content, prevText)
            if (rebased.kind === 'combined') {
              if (draftOwner) {
                await putDraft({
                  owner: draftOwner,
                  date: leavingDate,
                  content: latestText,
                  baseFileId: prevSaved.meta.id,
                  baseVersion: prevSaved.meta.version ?? null,
                  baseContent: prevSaved.entry.content,
                  savedAt: nextDraftCheckpointTime(),
                  conflicted: true,
                }).catch(() => {})
              }
              if (mountedRef.current && currentDateRef.current !== leavingDate) {
                onBackgroundSaveErrorRef.current?.({ date: leavingDate, kind: 'conflict' })
              }
              resolveFollowUp({ kind: 'conflict', remote: prevSaved })
              return
            }
            textToSave = rebased.text
          }
          if (textToSave === prevSaved.entry.content) {
            if (draftOwner && checkpointTime !== undefined) {
              await deleteDraft(leavingDate, draftOwner, latestText, checkpointTime).catch(() => {})
            }
            resolveFollowUp({ kind: 'saved', entry: prevSaved })
            return
          }
          const sharedAppend = captureShareAppend(leavingDate, textToSave)
          try {
            const saved = await onSaveRef.current(
              leavingDate,
              textToSave,
              prevSaved.meta.version ?? null,
              undefined,
              prevSaved.entry.content,
              { baseFileId: prevSaved.meta.id, mergeOnConflict: true },
            )
            notifySavedShare(sharedAppend, saved)
            lastSaveAtRef.current = { date: leavingDate, at: saved.meta.modifiedTime ?? new Date().toISOString() }
            resolveFollowUp({ kind: 'saved', entry: saved })
          } catch (e) {
            if (e instanceof TokenExpiredError) {
              reauthShareAppend.current = sharedAppend
              resolveFollowUp({ kind: 'expired' })
              return
            }
            if (currentDateRef.current !== leavingDate) reportBackgroundSaveError(leavingDate, e)
            if (e instanceof EntryConflictError) {
              resolveFollowUp({ kind: 'conflict', remote: e.remote })
            } else {
              resolveFollowUp({ kind: 'failed', error: e })
            }
          }
        })()
        trackBackgroundSave(leavingDate, followUp, {
          resultPromise: followUpResultPromise,
          latestText,
          savedText: savedAtLeave,
          baseVersion: leaveBaseVersion,
          fileId: leaveFileId,
          draftOverwritten: true,
        })
      }
    }

    onPendingNavigate()
  }, [pendingNavDate, autoSave, autoSavePaused, hasConflict, loadFailed, isOnline, date, draftOwner, flushLocalDraft, save, onPendingNavigate, trackBackgroundSave, captureShareAppend, notifySavedShare, onBackgroundSaveErrorRef, reportBackgroundSaveError])

  // Retain both sides before any destructive decision. If the editor
  // changed during encryption the decision no longer covers what is shown.
  const withBackup = async (action: () => void | Promise<void>) => {
    if (preservingRef.current || !hasConflictRef.current || savingRef.current || editorLockUnavailable || currentDateRef.current !== date) return
    const generation = dateGenerationRef.current
    const revision = textEditGenRef.current
    preservingRef.current = true
    setPreserving(true)
    try {
      if (draftOwner) await preserveConflict(draftOwner, date, text, conflictRemote?.entry.content ?? null)
      if (dateGenerationRef.current !== generation || textEditGenRef.current !== revision || textRef.current !== text ||
        conflictRemoteRef.current !== conflictRemote || newerConflictRef.current !== newerConflict || !hasConflictRef.current || savingRef.current ||
        editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return
      await action()
    } catch {
      if (dateGenerationRef.current === generation) setDraftWriteFailed(true)
    } finally {
      preservingRef.current = false
      setPreserving(false)
    }
  }

  const deferConflict = async () => {
    const target = pendingNavDate
    if (!draftOwner || !target) return
    cancelPendingDraftWrite()
    if (!await persistLocalDraft(text, date, true, { force: true })) return
    const stored = await getDraft(date, draftOwner)
    if (stored?.conflicted && stored.content === text && currentDateRef.current === date && textRef.current === text &&
      hasConflictRef.current && pendingNavDateRef.current === target) onPendingNavigate()
  }

  const restoreBackup = (content: string) => {
    if (currentDateRef.current !== date || editorLockUnavailable || savingRef.current || loadingRef.current || textRef.current !== savedTextRef.current || hasConflictRef.current) return
    if (content === savedTextRef.current) return
    // Reopen comparison against the current base, so even an autosave user
    // gets a chance to review before uploading a recovered copy.
    const remote = fileIdRef.current ? {
      entry: { date, content: savedTextRef.current },
      meta: { id: fileIdRef.current, name: '', version: baseVersionRef.current ?? undefined },
    } : null
    setShowHistoryModal(false)
    setText(content)
    setConflictRemote(remote)
    setHasConflict(true)
    setStatus(t.entry.draftRestored)
    void persistLocalDraft(content, date, true)
  }

  const loadRemote = (focusUndo: boolean) => {
    // The exiting conflict panel can still dispatch clicks until it unmounts.
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return
    if (!hasConflictRef.current || currentDateRef.current !== date) return
    cancelPendingDraftWrite()
    draftMayExistRef.current = false
    clearedConflictRef.current = false
    laggingLocalBaseRef.current = false
    setKeptLocalValue(false)
    const discardedDraft = textRef.current
    const snapshot = {
      text: discardedDraft,
      sharedAppend: shareAppends.current.get(date),
      savedBaseContent: baseContentRef.current,
      baseVersion: baseVersionRef.current,
      fileId: fileIdRef.current,
      conflictRemote,
      followupMergeBase,
      autoSavePaused: autoSavePausedRef.current,
      pendingOfflineSave: pendingOfflineSaveRef.current,
      focusUndo,
    }
    shareAppends.current.delete(date)
    setHasConflict(false)
    const remoteText = conflictRemote?.entry.content ?? ''
    setText(remoteText)
    setSavedTextValue(remoteText)
    setBaseVersionValue(conflictRemote?.meta.version ?? null)
    setFileIdValue(conflictRemote?.meta.id ?? null)
    setConflictRemote(null)
    setFollowupMergeBase(null)
    setRemoteUpdateAvailable(false)
    setAutoSavePausedValue(false)
    setPendingOfflineSave(false)
    if (draftOwner) deleteDraft(date, draftOwner).catch(() => setDraftWriteFailed(true))
    setStatus(conflictRemote ? t.entry.loadedLatest : t.entry.remoteDeleted)
    setDiscardedText(null)
    if (discardToastTimerRef.current) { clearTimeout(discardToastTimerRef.current); discardToastTimerRef.current = null }
    discardedConflictRef.current = snapshot
    setDiscardedConflict(snapshot)
    conflictUndoTimerRef.current = setTimeout(clearConflictUndo, 8000)
  }

  const handleUndoLoadRemote = () => {
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return
    if (!discardedConflict || discardedConflictRef.current !== discardedConflict || currentDateRef.current !== date) return
    const snapshot = discardedConflict
    clearConflictUndo()
    setText(snapshot.text)
    if (snapshot.sharedAppend) shareAppends.current.set(date, snapshot.sharedAppend)
    setSavedTextValue(snapshot.savedBaseContent)
    setBaseVersionValue(snapshot.baseVersion)
    setFileIdValue(snapshot.fileId)
    setConflictRemote(snapshot.conflictRemote)
    setFollowupMergeBase(snapshot.followupMergeBase)
    setHasConflict(true)
    setRemoteUpdateAvailable(false)
    setAutoSavePausedValue(snapshot.autoSavePaused)
    setPendingOfflineSave(snapshot.pendingOfflineSave)
    setStatus(t.entry.changedElsewhere)
    if (draftOwner) void persistLocalDraft(snapshot.text, date, true)
  }

  const keepLocal = () => {
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return
    clearedConflictRef.current = true
    laggingLocalBaseRef.current = true
    setKeptLocalValue(true)
    setHasConflict(false)
    setConflictRemote(null)
    setFollowupMergeBase(null)
    if (autoSave) setAutoSavePausedValue(true)
    setStatus(t.entry.localKept)
    if (draftOwner) {
      void persistLocalDraft(textRef.current, date, false, { force: true })
    }
  }

  const mergeRemote = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return
    if (!conflictRemote) return
    const merged = conflictMerge
    if (!merged) return
    if (merged.text === conflictRemote.entry.content) {
      loadRemote(event.detail === 0)
      return
    }
    clearedConflictRef.current = true
    laggingLocalBaseRef.current = false
    setKeptLocalValue(false)
    setPendingOfflineSave(false)
    setText(merged.text)
    setSavedTextValue(conflictRemote.entry.content)
    setBaseVersionValue(conflictRemote.meta.version ?? null)
    setFileIdValue(conflictRemote.meta.id)
    setHasConflict(false)
    setConflictRemote(null)
    setFollowupMergeBase(null)
    setRemoteUpdateAvailable(false)
    setAutoSavePausedValue(autoSave)
    setStatus(t.entry.mergedReady)
    if (draftOwner) {
      void persistLocalDraft(merged.text, date, false, { unsubmitted: true })
    }
  }

  const copyRemoteVersion = async () => {
    const content = conflictRemote?.entry.content
    if (!content || typeof navigator === 'undefined' || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(content)
      setRemoteCopied(true)
      if (remoteCopiedTimerRef.current) clearTimeout(remoteCopiedTimerRef.current)
      remoteCopiedTimerRef.current = setTimeout(() => {
        remoteCopiedTimerRef.current = null
        setRemoteCopied(false)
      }, 2000)
    } catch { /* ignore clipboard errors */ }
  }

  const overwriteRemote = async () => {
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return
    if (savingRef.current) return
    cancelPendingDraftWrite()
    saveDraftOverwrittenRef.current = false
    draftMayExistRef.current = true
    const currentText = textRef.current
    savingContentRef.current = currentText
    savingRef.current = true
    setSaving(true)
    setStatus('')
    const dateGeneration = dateGenerationRef.current
    try {
      const sharedAppend = captureShareAppend(date, currentText)
      // Save against the remote version the user just reviewed instead of blind
      // force=true, so a newer edit arriving while the conflict panel was open
      // still surfaces as a conflict instead of being silently clobbered.
      const targetVersion = conflictRemote?.meta.version ?? null
      const targetBaseContent = conflictRemote?.entry.content ?? null
      const saved = await onSaveRef.current(date, currentText, targetVersion, false, targetBaseContent, {
        baseFileId: conflictRemote?.meta.id ?? null,
        preserveConflict: true,
      })
      notifySavedShare(sharedAppend, saved)
      if (dateGenerationRef.current !== dateGeneration) {
        lastSaveAtRef.current = { date, at: saved.meta.modifiedTime ?? new Date().toISOString() }
        return
      }
      const newVersion = saved.meta.version ?? null
      const typedDuringSave = textRef.current !== currentText
      setSavedTextValue(currentText)
      setBaseVersionValue(newVersion)
      setFileIdValue(saved.meta.id)
      setHasConflict(false)
      setConflictRemote(null)
      setFollowupMergeBase(null)
      setRemoteUpdateAvailable(false)
      setAutoSavePausedValue(false)
      setPendingOfflineSave(false)
      clearedConflictRef.current = typedDuringSave
      laggingLocalBaseRef.current = false
      setKeptLocalValue(false)
      if (typedDuringSave) {
        if (draftOwner) void persistLocalDraft(textRef.current, date, false, { force: true })
      } else if (!saveDraftOverwrittenRef.current) {
        draftMayExistRef.current = false
      }
      setStatus(savedStatus)
      triggerJustSaved(date)
      // Same rationale as save() above: this is a genuine write, so give the
      // mirror it schedules server-side the same since-scoped pending grace
      // window instead of resetS3ForVersion's default since-less check, and
      // anchor it to Drive's own modifiedTime for the same clock-skew reason.
      const attemptStartedAt = saved.meta.modifiedTime ?? new Date().toISOString()
      lastSaveAtRef.current = { date, at: attemptStartedAt }
      resetS3ForVersion(date, newVersion, attemptStartedAt, saved.meta.id)
    } catch (e) {
      if (dateGenerationRef.current !== dateGeneration) {
        reportBackgroundSaveError(date, e)
        return
      }
      if (e instanceof EntryConflictError) {
        setHasConflict(true)
        setConflictRemote(e.remote)
        setStatus(t.entry.changedElsewhere)
        haptics.warning()
      } else {
        setStatus(t.entry.saveFailed)
      }
    } finally {
      if (dateGenerationRef.current === dateGeneration) {
        savingContentRef.current = null
        savingRef.current = false
        setSaving(false)
      }
    }
  }

  const loadFreshEntry = useCallback(async (mode: 'manual' | 'silent' | 'compare' = 'manual') => {
    const silent = mode === 'silent'
    const capturedDate = date
    const capturedGeneration = dateGenerationRef.current
    const capturedText = textRef.current
    const capturedTextEditGen = textEditGenRef.current
    const capturedSavedText = savedTextRef.current
    const capturedVersion = baseVersionRef.current
    const capturedFileId = fileIdRef.current
    if (!silent) {
      setRefreshing(true)
      setStatus('')
    }
    try {
      const entry = await getContentRef.current(date, { forceNetwork: !silent })
      const draft = draftOwner && (mode !== 'compare' || entry?.entry.content === textRef.current)
        ? await getDraft(date, draftOwner)
        : undefined
      if (dateGenerationRef.current !== capturedGeneration || (silent && (loadingRef.current || isComposingRef.current)) || savingRef.current || hasConflictRef.current) return
      if (savedTextRef.current !== capturedSavedText || baseVersionRef.current !== capturedVersion || fileIdRef.current !== capturedFileId) return
      if (mode !== 'compare' && (textRef.current !== capturedText || textEditGenRef.current !== capturedTextEditGen)) return
      const remoteChanged = (entry?.entry.content ?? '') !== savedTextRef.current
      const fileChanged = (capturedFileId !== null || capturedVersion === null) && (entry?.meta.id ?? null) !== capturedFileId
      const dirty = textRef.current !== savedTextRef.current
      const syncedEdit = dirty && entry?.entry.content === textRef.current && !isComposingRef.current
      if (silent) {
        if (showDeleteModalRef.current) {
          // Keep the version on screen pinned to the deletion being confirmed.
          if (remoteChanged || (entry?.meta.version ?? null) !== capturedVersion || fileChanged) {
            setRemoteUpdateAvailable(true)
          }
          return
        }
        if (dirty && !syncedEdit) {
          if (remoteChanged || fileChanged) setRemoteUpdateAvailable(true)
          return
        }
      } else if (mode === 'compare' && dirty && !syncedEdit) {
        setRemoteUpdateAvailable(false)
        if (remoteChanged || fileChanged) {
          setFollowupMergeBase(null)
          setConflictRemote(entry)
          setHasConflict(true)
          setStatus(t.entry.changedElsewhere)
          haptics.warning()
        }
        return
      } else if (dirty && !syncedEdit && !loadFailedRef.current) return

      // If Drive already has the working text, leave any different stored draft for recovery.
      const restoredDraft = !syncedEdit && draft && draft.content !== (entry?.entry.content ?? '') ? draft : undefined
      if (restoredDraft) applyDraft(restoredDraft)
      else {
        applyLoadedEntry(entry)
        setPendingOfflineSave(false)
        if (draftOwner && draft && (entry?.entry.content ?? '') === draft.content) {
          void deleteDraft(capturedDate, draftOwner, draft.content, draft.savedAt).catch(() => {
            if (dateGenerationRef.current === capturedGeneration) setDraftWriteFailed(true)
          })
        }
      }
      setRemoteUpdateAvailable(false)
      const nextVersion = entry?.meta.version ?? null
      const nextFileId = entry?.meta.id ?? null
      const silentSince = silent ? recentSaveSinceFor(capturedDate) : ''
      const keepActiveSavePoll = silent
        && silentSince !== ''
        && s3StatusRef.current === 'pending'
        && nextVersion === capturedVersion
        && nextFileId === capturedFileId
      if (!keepActiveSavePoll) {
        resetS3ForVersion(capturedDate, nextVersion, silentSince, nextFileId)
      }
      setEntryTooLarge(false)
      setLoadFailed(false)
      setDraftReadFailed(false)
      setDraftKeyMismatch(false)
      setHasConflict(Boolean(restoredDraft?.conflicted))
      setConflictRemote(restoredDraft?.conflicted ? entry : null)
      setFollowupMergeBase(null)
      if (!restoredDraft) setAutoSavePausedValue(false)
      if (restoredDraft?.conflicted) setStatus(t.entry.changedElsewhere)
      else if (syncedEdit) setStatus('')
      else if (silent && remoteChanged && !restoredDraft) {
        setStatus(t.entry.updatedFromOtherDevice)
      }
    } catch (error) {
      if (dateGenerationRef.current === capturedGeneration && !silent) {
        if (mode === 'manual' && error instanceof DraftKeyMismatchError) { setDraftReadFailed(true); setDraftKeyMismatch(true); setLoadFailed(true) }
        setStatus(t.entry.failedToRefresh)
      }
    } finally {
      if (dateGenerationRef.current === capturedGeneration && !silent) setRefreshing(false)
    }
  }, [date, draftOwner, applyDraft, applyLoadedEntry, resetS3ForVersion, recentSaveSinceFor, s3StatusRef, setHasConflict])

  const checkComparison = useEvent(async (network: boolean) => {
    const request = ++comparisonRequest.current
    const generation = dateGenerationRef.current
    try {
      const entry = await getContentRef.current(date, { forceNetwork: network })
      if (request !== comparisonRequest.current || dateGenerationRef.current !== generation ||
        !hasConflictRef.current || savingRef.current) return
      const changed = entry?.meta.id !== conflictRemote?.meta.id || entry?.meta.version !== conflictRemote?.meta.version ||
        entry?.entry.content !== conflictRemote?.entry.content
      setNewerConflict(changed ? { entry } : null)
    } catch { /* Keep both reviewed versions and retry on the next update. */ }
  })

  useEffect(() => {
    if (!hasConflict || (!isSignedIn && !localMode) || !isOnline) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !savingRef.current) void checkComparison(true)
    }, FRESHNESS_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [hasConflict, isSignedIn, localMode, isOnline, checkComparison])

  const loadFreshEntryRef = useLatestRef(loadFreshEntry)
  useEffect(() => {
    if (refreshSignal <= 0) return
    if (loadingRef.current || savingRef.current || refreshingRef.current) return
    if (hasConflictRef.current) void checkComparison(false)
    else void loadFreshEntryRef.current('silent')
  }, [refreshSignal, loadFreshEntryRef, hasConflictRef, checkComparison])

  useEffect(() => {
    if (s3Status !== 'unverified' || !s3StaleVersion || !baseVersion || loading || saving || hasConflict || isComposing) return
    if (textRef.current !== savedTextRef.current) return
    const reloadKey = `${date}|${fileIdRef.current ?? ''}|${baseVersion}`
    if (autoStaleReloadKeyRef.current === reloadKey) return
    autoStaleReloadKeyRef.current = reloadKey
    void loadFreshEntryRef.current('silent')
  }, [date, baseVersion, s3Status, s3StaleVersion, loading, saving, hasConflict, isComposing, textRef, savedTextRef, fileIdRef, loadFreshEntryRef])

  const handleS3BadgeAction = useCallback(() => {
    if (s3Status === 'unverified' && s3Issue === 'conflict' && onOpenS3Integrity) {
      onOpenS3Integrity()
      return
    }
    if (s3Status === 'unverified' && s3StaleVersion && !savingRef.current && !hasConflictRef.current && textRef.current === savedTextRef.current) {
      void loadFreshEntryRef.current('manual')
      return
    }
    void handleS3Retry()
  }, [s3Status, s3Issue, s3StaleVersion, onOpenS3Integrity, handleS3Retry, loadFreshEntryRef, savingRef, hasConflictRef, textRef, savedTextRef])

  // --- Sibling-tab edit lock (Web Locks) ---
  // One tab per (account, date) owns editing; other tabs open on the same
  // date are read-only until the owner navigates away, closes, or hands over
  // via a takeover request. The lock name matches useDiary's draft-replay
  // probe (`linger-editing:<email>:<date>`), which now also sees clean but
  // open sibling editors — replay already skips dates open in any editor.
  // Resolves on the grant decision, not at release time, so callers can poll.
  const tryAcquireEditorLock = useCallback((lockName: string, generation: number): Promise<boolean> => {
    const attempt = editorLockAttemptQueueRef.current.catch(() => false).then(() => {
      if (editorLockGenerationRef.current !== generation) return false
      return new Promise<boolean>(resolve => {
        let settled = false
        const settle = (value: boolean) => {
          if (settled) return
          settled = true
          resolve(value)
        }
        let release!: () => void
        const held = new Promise<void>(r => { release = r })
        void navigator.locks.request(lockName, { ifAvailable: true }, async (lock) => {
          if (lock === null) {
            if (editorLockGenerationRef.current === generation) applyEditorLockState('blocked')
            settle(false)
            return
          }
          // Stale attempt (date changed while probing): returning releases the
          // just-granted lock immediately instead of holding it.
          if (editorLockGenerationRef.current !== generation) { settle(false); return }
          editorLockReleaseRef.current = release
          applyEditorLockState('held')
          settle(true)
          await held
        }).catch(() => {
          if (editorLockGenerationRef.current === generation) applyEditorLockState('unsupported')
          settle(false)
        })
      })
    })
    editorLockAttemptQueueRef.current = attempt
    return attempt
  }, [applyEditorLockState])

  useEffect(() => {
    editorLockGenerationRef.current += 1
    const generation = editorLockGenerationRef.current
    editorLockReleaseRef.current = null
    editorLockReleaseInFlightRef.current = false
    setLockTakeoverPending(false)
    if (!draftOwner || demoMode || !isSignedIn || typeof navigator === 'undefined' || !navigator.locks) {
      applyEditorLockState('unsupported')
      return
    }
    applyEditorLockState('checking')
    void tryAcquireEditorLock(`linger-editing:${draftOwner}:${date}`, generation)
    return () => {
      editorLockGenerationRef.current += 1
      const release = editorLockReleaseRef.current
      editorLockReleaseRef.current = null
      release?.()
    }
  }, [date, draftOwner, demoMode, isSignedIn, applyEditorLockState, tryAcquireEditorLock])

  // Owner side of a takeover: flush the shared recovery draft (including
  // keystrokes typed while the flush was running) before handing over, so
  // the taking tab reloads exactly what this tab had.
  useEffect(() => {
    if (!draftOwner || demoMode || !isSignedIn) return
    return subscribeTabSync((event) => {
      if (event.type !== 'EDITOR_LOCK_RELEASE_REQUEST') return
      if (event.tabId === editorLockTabIdRef.current) return
      if (event.date !== currentDateRef.current || editorLockStateRef.current !== 'held') return
      if (editorLockReleaseInFlightRef.current) return
      editorLockReleaseInFlightRef.current = true
      const generation = editorLockGenerationRef.current
      void (async () => {
        try {
          let snapshot = textRef.current
          await flushLocalDraft({ force: true })
          while (
            editorLockGenerationRef.current === generation
            && editorLockStateRef.current === 'held'
            && currentDateRef.current === event.date
            && textRef.current !== snapshot
          ) {
            snapshot = textRef.current
            await flushLocalDraft({ force: true })
          }
          if (editorLockGenerationRef.current !== generation || editorLockStateRef.current !== 'held' || currentDateRef.current !== event.date) return
          applyEditorLockState('blocked')
          const release = editorLockReleaseRef.current
          editorLockReleaseRef.current = null
          release?.()
        } finally {
          if (editorLockGenerationRef.current === generation) {
            editorLockReleaseInFlightRef.current = false
          }
        }
      })()
    })
  }, [draftOwner, demoMode, isSignedIn, flushLocalDraft, applyEditorLockState])

  const requestEditorTakeover = useCallback(() => {
    if (editorLockStateRef.current !== 'blocked') return
    broadcastMessage({ type: 'EDITOR_LOCK_RELEASE_REQUEST', tabId: editorLockTabIdRef.current, date: currentDateRef.current })
    setLockTakeoverPending(true)
  }, [])

  // While blocked, keep probing (slowly, or fast after an explicit takeover
  // request) so this tab is promoted automatically when the owner leaves,
  // closes, or hands over. Promotion reloads the entry/draft so the new
  // owner starts from the previous owner's flushed state.
  useEffect(() => {
    if (editorLockState !== 'blocked' || !draftOwner || demoMode || !isSignedIn) return
    if (typeof navigator === 'undefined' || !navigator.locks) return
    let cancelled = false
    let timer: number | null = null
    let attempts = 0
    const startedAt = Date.now()
    const retry = async () => {
      if (cancelled) return
      attempts += 1
      if (lockTakeoverPending && attempts > 1 && attempts % 4 === 1) {
        broadcastMessage({ type: 'EDITOR_LOCK_RELEASE_REQUEST', tabId: editorLockTabIdRef.current, date: currentDateRef.current })
      }
      const acquired = await tryAcquireEditorLock(
        `linger-editing:${draftOwner}:${currentDateRef.current}`,
        editorLockGenerationRef.current,
      )
      if (cancelled) return
      if (acquired) {
        setLockTakeoverPending(false)
        forceNetworkOnReloadRef.current = typeof navigator === 'undefined' || navigator.onLine
        setLoadAttempt(attempt => attempt + 1)
        return
      }
      if (lockTakeoverPending && Date.now() - startedAt > 5000) {
        setLockTakeoverPending(false)
        return
      }
      timer = window.setTimeout(() => void retry(), lockTakeoverPending ? 150 : 1500)
    }
    timer = window.setTimeout(() => void retry(), lockTakeoverPending ? 150 : 1500)
    return () => {
      cancelled = true
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [editorLockState, lockTakeoverPending, draftOwner, demoMode, isSignedIn, tryAcquireEditorLock])

  const checkRemoteFreshness = useEvent(async () => {
    const check = onCheckRemoteFreshnessRef.current
    if (!check) return
    const generation = dateGenerationRef.current
    const version = baseVersionRef.current
    const fileId = fileIdRef.current
    try {
      if (!await check(date, version)) return
      if (dateGenerationRef.current !== generation || baseVersionRef.current !== version || fileIdRef.current !== fileId) return
      if (savingRef.current || refreshingRef.current || hasConflictRef.current) return
      // A different Drive version can contain the local draft after it synced elsewhere.
      await loadFreshEntry('silent')
    } catch { /* a failed freshness check leaves the current entry intact */ }
  })

  // Proactive lightweight metadata check on the first edit from a clean state,
  // so edits started on an open tab notice changes made on another device early.
  const prevDirtyForFreshnessRef = useRef(false)
  useEffect(() => {
    prevDirtyForFreshnessRef.current = false
    setRemoteCopied(false)
    if (remoteCopiedTimerRef.current) { clearTimeout(remoteCopiedTimerRef.current); remoteCopiedTimerRef.current = null }
  }, [date])

  useEffect(() => {
    const wasDirty = prevDirtyForFreshnessRef.current
    prevDirtyForFreshnessRef.current = isDirty
    if (wasDirty || !isDirty) return
    if (!onCheckRemoteFreshnessRef.current || (!isSignedIn && !localMode) || !isOnline) return
    if (loadingRef.current || savingRef.current || hasConflictRef.current || remoteUpdateAvailable) return
    const now = Date.now()
    const last = lastFreshnessCheckRef.current
    if (last && last.date === date && now - last.at < FIRST_EDIT_CHECK_COOLDOWN_MS) return
    lastFreshnessCheckRef.current = { date, at: now }
    void checkRemoteFreshness()
  }, [date, isDirty, isSignedIn, localMode, isOnline, remoteUpdateAvailable, onCheckRemoteFreshnessRef, hasConflictRef, checkRemoteFreshness])

  // Periodic lightweight metadata-only check while the entry remains open in the foreground.
  useEffect(() => {
    if (!onCheckRemoteFreshness || (!isSignedIn && !localMode) || !isOnline || loading || loadFailed || hasConflict || remoteUpdateAvailable) return
    const capturedDate = date
    const id = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      if (loadingRef.current || savingRef.current || refreshingRef.current || hasConflictRef.current) return
      const now = Date.now()
      lastFreshnessCheckRef.current = { date: capturedDate, at: now }
      void checkRemoteFreshness()
    }, FRESHNESS_POLL_INTERVAL_MS)
    return () => window.clearInterval(id)
  }, [date, onCheckRemoteFreshness, isSignedIn, localMode, isOnline, loading, loadFailed, hasConflict, remoteUpdateAvailable, hasConflictRef, checkRemoteFreshness])

  useEffect(() => {
    if (isSignedIn && expiredEntryLoadRef.current?.date === date) {
      setLoadAttempt(attempt => attempt + 1)
    }
  }, [isSignedIn, date])

  const handleDiscardClick = () => {
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return
    const reloadSavedEntry = pendingOfflineSaveRef.current || laggingLocalBaseRef.current
    cancelPendingDraftWrite()
    draftMayExistRef.current = false
    clearedConflictRef.current = false
    laggingLocalBaseRef.current = false
    setKeptLocalValue(false)
    const previous = text
    discardedShareAppend.current = shareAppends.current.get(date)
    shareAppends.current.delete(date)
    setText(savedTextRef.current)
    setAutoSavePausedValue(false)
    setStatus('')
    if (draftOwner) deleteDraft(date, draftOwner).catch(() => setDraftWriteFailed(true))
    if (reloadSavedEntry) {
      setPendingOfflineSave(false)
      // A restored draft's base may lag the latest cached entry — reload it.
      const capturedDate = date
      getContentRef.current(date)
        .then(entry => { if (currentDateRef.current === capturedDate) applyLoadedEntry(entry) })
        .catch(() => {})
    }
    clearConflictUndo()
    setDiscardedText(previous)
    if (discardToastTimerRef.current) clearTimeout(discardToastTimerRef.current)
    discardToastTimerRef.current = setTimeout(() => setDiscardedText(null), 5000)
  }

  const handleUndoDiscard = () => {
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return
    if (discardedText !== null) {
      setText(discardedText)
      if (discardedShareAppend.current) shareAppends.current.set(date, discardedShareAppend.current)
      discardedShareAppend.current = undefined
      setDiscardedText(null)
      if (discardToastTimerRef.current) clearTimeout(discardToastTimerRef.current)
    }
  }

  const del = async () => {
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return
    deleteTargetRef.current = fileIdRef.current && baseVersionRef.current
      ? { date, fileId: fileIdRef.current, baseVersion: baseVersionRef.current } : null
    setDeleteInput('')
    setShowDeleteModal(true)
  }

  const confirmDelete = async () => {
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return
    setDeleting(true)
    cancelPendingDraftWrite()
    try {
      const target = deleteTargetRef.current
      if (!target || target.date !== date) throw new Error('Reload the entry before deleting it')
      const { fileId, baseVersion } = target
      await onDelete(date, { fileId, baseVersion })
      draftMayExistRef.current = false
      shareAppends.current.delete(date)
      setShowDeleteModal(false)
      setRemoteUpdateAvailable(false)
      setHasConflict(false)
      setConflictRemote(null)
      setFollowupMergeBase(null)
      setAutoSavePausedValue(false)
      setPendingOfflineSave(false)
      applyLoadedEntry(null)
      resetS3ForVersion(date, null)
      setStatus('')
      haptics.delete()
    } catch (e) {
      if (e instanceof EntryConflictError) {
        setFollowupMergeBase(null)
        setHasConflict(true)
        setConflictRemote(e.remote)
        setStatus(t.entry.changedElsewhere)
      } else {
        setStatus(e instanceof QueuedDeletionError ? t.entry.deleteQueued : t.entry.deleteFailed)
      }
      setShowDeleteModal(false)
    } finally {
      deleteTargetRef.current = null
      setDeleting(false)
    }
  }

  const handleManualAutoSave = useCallback(() => {
    setAutoSavePausedValue(false)
    setKeptLocalValue(false)
    void save(false)
  }, [save, setAutoSavePausedValue, setKeptLocalValue])

  const historyFileId = isSignedIn ? fileIdRef.current : null
  const historyBackup = !hasConflict && !loading && !loadFailed && !isDirty && !discardedConflict ? backup : null
  const openHistory = useCallback(() => {
    setShowMoreMenu(false)
    if (!autoSave || !isDirty || !isOnline || autoSavePausedRef.current || hasConflictRef.current || status === t.entry.saveFailed) {
      setShowHistoryModal(true)
      return
    }
    const gen = dateGenerationRef.current
    void (async () => {
      if (saveInFlightRef.current || textRef.current !== savedTextRef.current) {
        await save(false)
      }
      if (dateGenerationRef.current === gen && fileIdRef.current) setShowHistoryModal(true)
    })()
  }, [autoSave, isDirty, isOnline, status, t.entry.saveFailed, save, autoSavePausedRef, hasConflictRef, textRef, savedTextRef])

  // A silent save may run when nothing is in flight, online, not composing, not
  // paused after keeping local edits, and there are unsaved edits.
  const canAutoSave = useEvent(() =>
    isOnline && editorLockStateRef.current !== 'checking' && editorLockStateRef.current !== 'blocked'
    && !savingRef.current && !hasConflictRef.current && !remoteUpdateAvailableRef.current && !autoSavePausedRef.current &&
    !showHistoryModalRef.current && !isComposingRef.current && !loadingRef.current && !loadFailedRef.current &&
    textRef.current !== savedTextRef.current,
  )
  useWriteWarmup({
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
    getFileId: () => fileIdRef.current,
    prepare: prepareEntryWrite,
  })
  const flushPendingAutoSave = useAutoSave({
    enabled: autoSave && !autoSavePaused && !remoteUpdateAvailable && !showHistoryModal && !editorLockUnavailable,
    isDirty,
    isOnline,
    isComposing,
    savedText,
    text,
    save,
    canSave: canAutoSave,
  })

  // When connectivity returns, retry a save that failed while offline (or edits
  // written while offline in auto-save mode).
  const prevOnlineRef = useRef(isOnline)
  useEffect(() => {
    const reconnected = !prevOnlineRef.current && isOnline
    prevOnlineRef.current = isOnline
    if (!isOnline) return
    if (!pendingOfflineSaveRef.current && !(reconnected && autoSave)) return
    if (textRef.current === savedTextRef.current) { setPendingOfflineSave(false); return }
    if (savingRef.current || hasConflictRef.current || (autoSave && autoSavePausedRef.current) || showHistoryModalRef.current || isComposingRef.current || loadingRef.current || loadFailedRef.current) return
    void save(!autoSave)
  }, [autoSave, isOnline, save])

  // Ctrl+S / Cmd+S explicit save
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        if ((isDirty || keptLocal) && !loadFailed && !editorLockUnavailable) {
          if (autoSave && !hasConflict) handleManualAutoSave()
          else if (!autoSave) void handleExplicitSave()
        }
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [autoSave, editorLockUnavailable, isDirty, keptLocal, hasConflict, loadFailed, handleExplicitSave, handleManualAutoSave])

  useEffect(() => {
    if (status !== savedStatus) return

    const clearTimeout = window.setTimeout(() => {
      setStatus(current => current === savedStatus ? '' : current)
    }, SAVED_STATUS_VISIBLE_MS + SAVED_STATUS_EXIT_MS)

    return () => {
      window.clearTimeout(clearTimeout)
    }
  }, [status, savedStatus])

  useEffect(() => () => {
    if (discardToastTimerRef.current) clearTimeout(discardToastTimerRef.current)
    if (conflictUndoTimerRef.current) clearTimeout(conflictUndoTimerRef.current)
    if (justSavedTimerRef.current) clearTimeout(justSavedTimerRef.current)
    if (remoteCopiedTimerRef.current) clearTimeout(remoteCopiedTimerRef.current)
    if (swipeTrackCleanupRef.current) window.clearTimeout(swipeTrackCleanupRef.current)
  }, [])

  const conflictDiff = useMemo(
    () => (hasConflict && conflictRemote ? diffConflictDetailed(text, conflictRemote.entry.content) : null),
    [hasConflict, conflictRemote, text],
  )
  const conflictMerge = useMemo(
    () => hasConflict && conflictRemote && text !== '' && conflictRemote.entry.content !== ''
      ? reviewConflict(text, conflictRemote.entry.content, followupMergeBase ?? savedBaseContent, choices)
      : null,
    [hasConflict, conflictRemote, text, followupMergeBase, savedBaseContent, choices],
  )
  const reviewDisabled = saving || preserving || editorLockUnavailable || newerConflict !== null

  useKeyboardInset()
  useFooterInset(footerRef)

  const closeMoreMenu = useCallback(() => {
    setShowMoreMenu(false)
  }, [])
  useDismissOnOutside(moreMenuRef, showMoreMenu, closeMoreMenu)

  const [shareMsgVisible, setShareMsgVisible] = useState(false)
  function updateEditorText(value: string) {
    if (loadFailed || editorLockUnavailable) return
    setText(value)
    if (status && status !== savedStatus && status !== t.entry.saveFailed && status !== t.entry.offlineSavePending) setStatus('')
  }

  function handleTimestamp() {
    const field = textareaRef.current
    if (!field || field.readOnly || loading || isComposingRef.current) return
    field.focus()
    insertTimestamp(field, new Date())
    updateEditorText(field.value)
    if (field.selectionEnd === field.value.length) field.scrollTop = field.scrollHeight
  }

  const { scrollAtTop, scrollAtBottom, attachScrollListeners } = useScrollEdges(textareaRef, { loading: showLoading, text })
  const [dateTransitionMaskCycle, setDateTransitionMaskCycle] = useState<0 | 1 | 2>(0)
  const triggerDateTransitionMask = useCallback(() => {
    if (reducedMotion) return
    setDateTransitionMaskCycle(prev => (prev === 1 ? 2 : 1))
  }, [reducedMotion])

  const dateTransitionMaskDateRef = useRef(date)

  useEffect(() => {
    if (dateTransitionMaskDateRef.current === date) return
    dateTransitionMaskDateRef.current = date
    triggerDateTransitionMask()
  }, [date, triggerDateTransitionMask])

  const swipeDisabled = isComposing || hasConflict || pendingNavDate !== null

  const prevEntryDate = useMemo(
    () => (knownDates ? findAdjacentEntryDate(knownDates, date, 'prev') : null),
    [knownDates, date],
  )
  const nextEntryDate = useMemo(
    () => (knownDates ? findAdjacentEntryDate(knownDates, date, 'next') : null),
    [knownDates, date],
  )
  const deepPrevDate = useMemo(() => {
    const prevDay = shiftDate(date, -1)
    return prevEntryDate && prevEntryDate !== prevDay ? prevEntryDate : null
  }, [prevEntryDate, date])
  const deepNextDate = useMemo(() => {
    const nextDay = shiftDate(date, 1)
    return nextEntryDate && nextEntryDate !== nextDay ? nextEntryDate : null
  }, [nextEntryDate, date])

  const cancelDayNavLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
    longPressStartRef.current = null
  }, [])

  useEffect(() => {
    return cancelDayNavLongPress
  }, [date, cancelDayNavLongPress])

  const handleDayNavPointerDown = useCallback((direction: 'prev' | 'next', e: ReactPointerEvent) => {
    preventFocusSteal(e)
    if (e.button !== 0) return
    cancelDayNavLongPress()
    longPressFiredRef.current = false
    const target = direction === 'prev' ? prevEntryDate : nextEntryDate
    if (!target) return
    longPressStartRef.current = { x: e.clientX, y: e.clientY }
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null
      longPressStartRef.current = null
      longPressFiredRef.current = true
      haptics.tap()
      onSelectDate(target)
    }, DAY_NAV_LONG_PRESS_MS)
  }, [cancelDayNavLongPress, prevEntryDate, nextEntryDate, onSelectDate])

  const handleDayNavPointerMove = useCallback((e: ReactPointerEvent) => {
    const start = longPressStartRef.current
    if (!start || longPressTimerRef.current === null) return
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) >= DAY_NAV_LONG_PRESS_MOVE_PX) {
      cancelDayNavLongPress()
    }
  }, [cancelDayNavLongPress])

  const handleDayNavClick = useCallback((fallback: () => void) => {
    cancelDayNavLongPress()
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false
      return
    }
    haptics.tap()
    fallback()
  }, [cancelDayNavLongPress])

  const handleSwipeDragMove = useCallback((state: SwipeDragState) => {
    cancelDayNavLongPress()
    pendingSwipeCommitRef.current = false
    setDateTransitionMaskCycle(0)
    if (swipeTrackCleanupRef.current) {
      window.clearTimeout(swipeTrackCleanupRef.current)
      swipeTrackCleanupRef.current = null
    }
    swipeProgressRef.current = state.progress
    const track = swipeTrackRef.current
    if (track) {
      if (reducedMotion) {
        track.style.transition = ''
        track.style.transform = ''
      } else {
        track.style.transition = 'none'
        track.style.transform = `translate3d(${rubberBandOffset(state.dx)}px, 0, 0)`
      }
    }
    swipePeekRef.current?.style.setProperty('--swipe-progress', String(state.progress))
    setSwipePeek(prev =>
      prev && prev.direction === state.direction && prev.reached === state.reached && prev.deepReached === state.deepReached
        ? prev
        : { direction: state.direction, reached: state.reached, deepReached: state.deepReached },
    )
  }, [cancelDayNavLongPress, reducedMotion])

  const handleSwipeDragEnd = useCallback(({ committed }: { committed: boolean }) => {
    if (committed) {
      pendingSwipeCommitRef.current = true
    } else if (!reducedMotion) {
      triggerDateTransitionMask()
    }
    swipeProgressRef.current = 0
    setSwipePeek(null)
    const track = swipeTrackRef.current
    if (!track) return
    if (reducedMotion) {
      track.style.transition = ''
      track.style.transform = ''
      return
    }
    track.style.transition = 'transform 240ms cubic-bezier(0.22, 0.72, 0.28, 1)'
    track.style.transform = 'translate3d(0, 0, 0)'
    if (swipeTrackCleanupRef.current) window.clearTimeout(swipeTrackCleanupRef.current)
    swipeTrackCleanupRef.current = window.setTimeout(() => {
      swipeTrackCleanupRef.current = null
      pendingSwipeCommitRef.current = false
      if (!committed) setDateTransitionMaskCycle(0)
      if (swipeTrackRef.current) {
        swipeTrackRef.current.style.transition = ''
        swipeTrackRef.current.style.transform = ''
      }
    }, 280)
  }, [reducedMotion, triggerDateTransitionMask])

  // Horizontal swipe on the entry body or date header navigates between days;
  // goes through the same onPrevDay/onNextDay path as the buttons, so the
  // unsaved-changes guard and the directional slide animation apply unchanged.
  const swipeNavHandlers = useMemo(() => ({
    // Choose the pulse on release, once the actual destination is known.
    onSwipeLeft: () => { haptics.tap(); onNextDay() },
    onSwipeRight: () => { haptics.tap(); onPrevDay() },
    onDeepSwipeLeft: deepNextDate ? () => { haptics.jump(); onSelectDate(deepNextDate) } : undefined,
    onDeepSwipeRight: deepPrevDate ? () => { haptics.jump(); onSelectDate(deepPrevDate) } : undefined,
    disabled: swipeDisabled,
    preventNativeScrollOnSwipe: true,
    onDragMove: handleSwipeDragMove,
    onDragEnd: handleSwipeDragEnd,
  }), [onNextDay, onPrevDay, deepNextDate, deepPrevDate, onSelectDate, swipeDisabled, handleSwipeDragMove, handleSwipeDragEnd])

  useSwipeNav(scrollWrapRef, swipeNavHandlers)
  useSwipeNav(dateHeaderRef, swipeNavHandlers)

  useEffect(() => {
    if (!previewDate) return
    setPreviewContent(null)
    setPreviewLoading(true)
    let cancelled = false
    getContent(previewDate)
      .then(result => {
        if (!cancelled) {
          setPreviewContent(result?.entry.content ?? '')
          setPreviewLoading(false)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPreviewContent('')
          setPreviewLoading(false)
        }
      })
    return () => { cancelled = true }
  }, [previewDate, getContent])

  const showRelatedPreview = activeRelatedPreview !== null
  useLayoutEffect(() => {
    const dialog = previewDialogRef.current
    if (!dialog) return
    if (showRelatedPreview) {
      if (!dialog.open) dialog.showModal()
    } else {
      if (dialog.open) dialog.close()
    }
  }, [showRelatedPreview])

  async function handleShareEntry() {
    setShowMoreMenu(false)
    const label = diaryDateLabel(date, true, 'long', locale)
    try {
      const result = await shareEntry(date, text, label)
      if (result === 'copied') {
        setShareMsgVisible(true)
        setTimeout(() => setShareMsgVisible(false), 2000)
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') logClientError('share_entry', e)
    }
  }

  const suggestedDates = useMemo(() => {
    const eligible = (day: string) => day < today && day !== date && (!knownDates || knownDates.has(day))
    const matches = relatedDates?.filter(eligible) ?? []
    if (matches.length || !knownDates) return matches
    // A new device may have the date list before its similarity index is ready.
    return sameMonthDayInPastYears([...knownDates], date).filter(eligible).slice(0, 3)
  }, [relatedDates, knownDates, date, today])
  const hasText = text.trim().length > 0
  const showSuggestions = !loadFailed && !hasConflict && !isDirty
  const firstRelatedDate = suggestedDates[0]
  const memoryAction = !showSuggestions ? null : !hasText
    ? (showRecollection ? 'recollection' : null)
    : firstRelatedDate ? 'related' : null
  const footerDates = showSuggestions && hasText ? suggestedDates : undefined
  const waitingForRelatedDates = relatedDatesPending && showSuggestions && hasText && memoryAction === null
  const memoryLoading = showLoading || waitingForRelatedDates
  // Keep the button available through both stages of loading. Resolve taps
  // against the selected day's suggestions, even when the old label is shown.
  const [lastSuggestions, setLastSuggestions] = useState<{ action: typeof memoryAction; dates?: string[] } | null>(null)
  useLayoutEffect(() => {
    if (!showLoading) {
      setLastSuggestions(previous => ({
        action: waitingForRelatedDates ? previous?.action ?? null : memoryAction,
        dates: footerDates,
      }))
    }
  }, [showLoading, waitingForRelatedDates, memoryAction, footerDates])
  useEffect(() => {
    if (!pendingRelatedPreview || memoryLoading) return
    if (memoryAction === 'related') {
      openRelatedPreview(firstRelatedDate)
    } else if (memoryAction === 'recollection') {
      setRelatedPreview(null)
      onOpenRecollection?.()
    } else {
      setRelatedPreview(showSuggestions ? { date, kind: 'empty' } : null)
    }
  }, [date, firstRelatedDate, memoryAction, memoryLoading, onOpenRecollection, openRelatedPreview, pendingRelatedPreview, showSuggestions])
  const visibleAction = memoryLoading ? lastSuggestions?.action : memoryAction
  const activateMemory = () => {
    if (visibleAction === 'recollection' && onOpenRecollection) {
      onOpenRecollection()
    } else if (memoryLoading) {
      setRelatedPreview({ date, kind: 'pending' })
    } else if (firstRelatedDate) {
      openRelatedPreview(firstRelatedDate)
    } else {
      setRelatedPreview({ date, kind: 'empty' })
    }
  }
  const activateToday = () => {
    haptics.tap()
    onGoToToday?.()
  }
  const clearMobileButtonTouch = () => { mobileButtonTouch.current = null }
  const mobileButtonTouchHandlers = {
    onTouchStart(event: ReactTouchEvent<HTMLButtonElement>) {
      const touch = event.touches[0]
      mobileButtonTouch.current = event.touches.length === 1
        ? { date, button: event.currentTarget, identifier: touch.identifier, x: touch.clientX, y: touch.clientY }
        : null
    },
    onTouchMove(event: ReactTouchEvent<HTMLButtonElement>) {
      const start = mobileButtonTouch.current
      if (!start) return
      const touch = event.touches[0]
      if (event.touches.length !== 1 || Math.hypot(touch.clientX - start.x, touch.clientY - start.y) >= MOBILE_TAP_MOVE_PX) {
        clearMobileButtonTouch()
      }
    },
    onTouchCancel: clearMobileButtonTouch,
    onContextMenu: clearMobileButtonTouch,
  }
  const handleMobileButtonTouchEnd = (event: ReactTouchEvent<HTMLButtonElement>, activate: () => void) => {
    const start = mobileButtonTouch.current
    clearMobileButtonTouch()
    const touch = event.changedTouches[0]
    if (!start || start.date !== date || start.button !== event.currentTarget || !touch || touch.identifier !== start.identifier) return
    if (event.touches.length || !event.cancelable || event.defaultPrevented) return
    if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) >= MOBILE_TAP_MOVE_PX) return
    const target = document.elementFromPoint(Math.round(touch.clientX), Math.round(touch.clientY))
    if (event.currentTarget.contains(target)) return
    // The button moved under a stationary finger. Chrome can send the click
    // to the element now under that point, even though the touch ended here.
    event.preventDefault()
    activate()
  }
  const visibleDates = showSkeletonNow ? undefined : showLoading ? lastSuggestions?.dates : footerDates
  const currentDraftState = draftWrite?.date === date && draftWrite.content === text
    ? draftWrite.state
    : null
  const isLocalStatusSettled = localStatusSettled?.date === date && localStatusSettled.content === text
  const hasPendingLocal = isDirty || keptLocal
  const driveSyncFailed = isOnline && status === t.entry.saveFailed && hasPendingLocal
  const savePhase = hasConflict ? 'conflict'
    : isLocallyCommitted && !isOnline ? 'offline'
    : isLocallyCommitted ? 'local'
    : saving ? 'saving'
    : driveSyncFailed ? 'error'
    : isDirty && currentDraftState === 'failed' ? 'draft-error'
    : !isOnline && hasPendingLocal && (autoSave || pendingOfflineSave || (draftOwner !== null && currentDraftState !== null)) ? 'offline'
    : autoSave && autoSavePaused && hasPendingLocal ? 'paused'
    : !autoSave && hasPendingLocal && currentDraftState === 'saved' && (isLocalStatusSettled || keptLocal) && !draftWriteFailed ? 'local'
    : hasPendingLocal ? 'waiting'
    : baseVersion !== null ? 'saved'
    : 'idle'

  const savedDestination = localMode ? 'local' : demoMode ? undefined : 'drive'
  const saveStatusText = savePhase === 'conflict' ? t.entry.changedElsewhere
    : savePhase === 'saving' ? (localMode ? t.localFolder.savingToFolder : demoMode ? t.common.savingEllipsis : t.entry.savingToDrive)
    : savePhase === 'offline' && currentDraftState === 'pending' ? t.entry.offlineDraftPending
    : savePhase === 'offline' && (isLocallyCommitted || (currentDraftState === 'saved' && (autoSave || pendingOfflineSave))) ? t.entry.offlineDraftSaved
    : savePhase === 'offline' && currentDraftState === 'saved' ? t.entry.offlineDraftSavedManual
    : savePhase === 'offline' ? t.entry.saveSyncPending
    : savePhase === 'error' ? t.entry.saveFailed
    : savePhase === 'draft-error' ? t.entry.offlineDraftFailed
    : savePhase === 'paused' ? t.entry.autoSavePaused
    : savePhase === 'local' ? (isLocallyCommitted ? t.entry.savedLocally : t.entry.savedOnDevice)
    : savePhase === 'waiting' ? t.entry.editing
    : savePhase === 'saved' ? (localMode ? t.localFolder.savedToFolder : demoMode ? t.demo.saved : t.entry.driveStatus)
    : ''

  const saveStatusVisible = saveStatusText !== '' && (savePhase !== 'saved' || (demoMode && status === savedStatus))
  const statusTone = status === t.entry.failedToRefresh
    || status === t.entry.deleteFailed
    || status === t.entry.saveFailed
    || status === t.session.saveStillDraft
    || status === t.session.saveStillUnsaved ? 'error' : 'info'
  const saveAction: 'save' | 'save-now' | 'retry' | null =
    !hasPendingLocal || hasConflict || saving || loading || loadFailed || editorLockUnavailable || (!isOnline && (autoSave || pendingOfflineSave))
      ? null
      : savePhase === 'error' || (isLocallyCommitted && driveSyncFailed) ? 'retry'
      : savePhase === 'paused' ? 'save-now'
      : isLocallyCommitted ? null
      : autoSave ? null : 'save'

  // Latch the mobile meta row open monotonically within a single focus session:
  // routine auto-save status updates never bounce the row height while typing,
  // while urgent signals (manual-save mode, save action/retry, offline, conflict)
  // immediately reveal and pin it until the user blurs.
  const [editorFocusState, setEditorFocusState] = useState<EditorFocusState>(INITIAL_EDITOR_FOCUS_STATE)
  const urgentMetaSignals: EditorFocusSignals = useMemo(() => ({
    autoSave,
    saveAction: saveAction !== null,
    isOnline,
    hasConflict,
  }), [autoSave, saveAction, isOnline, hasConflict])
  useEffect(() => {
    setEditorFocusState(prev => transitionEditorFocusTick(prev, urgentMetaSignals))
  }, [urgentMetaSignals])
  const keepMobileMetaVisible = shouldKeepMobileMetaVisible(editorFocusState, urgentMetaSignals)
  const driveBadgeReady = !demoMode && !localMode && (!hasPendingLocal || isLocallyCommitted) && !loading && !loadFailed && (baseVersion !== null || isLocallyCommitted)
  const driveBadgeResolvedState = resolveDriveSyncBadgeState({
    localCommitted: isLocallyCommitted,
    driveSyncing: saving,
    driveSynced: !hasPendingLocal && baseVersion !== null,
    hasConflict,
    syncFailed: driveSyncFailed,
    isOnline,
  })
  const [wasDriveSynced, setWasDriveSynced] = useState(false)
  const driveBadgeStatus = driveBadgeForFrame(
    wasDriveSynced && !demoMode && !localMode && !loadFailed,
    showLoading,
    driveBadgeReady ? driveBadgeResolvedState : null,
  )
  useLayoutEffect(() => {
    if (driveBadgeStatus !== 'loading') setWasDriveSynced(driveBadgeStatus === 'synced')
  }, [driveBadgeStatus])
  // Let the outgoing check fade only if a known entry takes time to load.
  // The new date's status and accessible label remain loading until verified.
  const holdDriveCheck = driveBadgeStatus === 'loading' && knownDates?.has(date) === true
    && startupCachedContent === undefined
    && !hasPendingLocal && !hasConflict && !saving && !driveSyncFailed
  const showDriveBadge = driveBadgeStatus !== null
  const driveBadgeLabel = driveBadgeStatus === 'loading' ? t.entry.loadingEntry
    : driveBadgeStatus === 'failed' ? t.entry.driveBadgeFailed
    : driveBadgeStatus === 'pending' ? t.entry.driveBadgeSyncing
    : t.entry.driveBadge
  const showLocalBadge = localMode && !hasPendingLocal && !loading && !loadFailed && baseVersion !== null
  const showS3Badge = !hasPendingLocal && !loading && !loadFailed && baseVersion !== null && Boolean(s3Status)
  const hasSyncBadges = showDriveBadge || showLocalBadge || showS3Badge
  // A synced badge also appears on reads. Only a completed write earns a Drive label.
  const showDriveConfirmation = driveBadgeStatus === 'synced' && savePhase === 'saved'
    && saveConfirmation?.date === date
  useEffect(() => {
    if (!saveConfirmation) return
    if (saveConfirmation.date !== date) {
      setSaveConfirmation(null)
      return
    }
    const timer = window.setTimeout(() => setSaveConfirmation(null), DRIVE_LABEL_VISIBLE_MS)
    return () => window.clearTimeout(timer)
  }, [date, saveConfirmation])

  useEffect(() => {
    if (!showLocalBadge) {
      setLocalLabelVisible(false)
      return
    }
    setLocalLabelVisible(true)
    const timer = window.setTimeout(() => {
      setLocalLabelVisible(false)
    }, LOCAL_LABEL_VISIBLE_MS)
    return () => window.clearTimeout(timer)
  }, [showLocalBadge, date, localLabelTrigger])
  const statusEnterDelay = reducedMotion
    ? 0
    : savePhase === 'saving'
      ? 0.08
      : savePhase === 'error' || (savePhase === 'local' && isLocallyCommitted)
        ? 0.07
        : (savePhase === 'waiting' || savePhase === 'offline') && baseVersion !== null
          ? 0.06
          : 0
  const saveActionEnterDelay = reducedMotion
    ? 0
    : saveAction === 'retry'
      ? 0.07
      : saveAction === 'save' && baseVersion !== null
        ? 0.06
        : 0
  const syncEnterDelay = reducedMotion || justSaved ? 0 : 0.07

  return (
    <>
    <AnimatePresence>
      {showHistoryModal && (historyFileId || historyBackup) && (
        <Suspense fallback={null}>
          <HistoryModal
            date={date}
            fileId={historyFileId ?? ''}
            backup={historyBackup}
            onCompareBackup={restoreBackup}
            onForgetBackup={() => {
              void forget().then(empty => {
                if (empty && !historyFileId) setShowHistoryModal(false)
              }).catch(() => setDraftWriteFailed(true))
            }}
            baseVersion={baseVersion}
            text={text}
            savedText={savedText}
            isDirty={isDirty}
            autoSave={autoSave}
            showUnsavedInAutoSave={!isOnline || status === t.entry.saveFailed || autoSavePaused || hasConflict}
            readOnly={editorLockUnavailable || saving}
            onSave={onSave}
            onRestored={(result) => {
              cancelPendingDraftWrite()
              draftMayExistRef.current = false
              clearedConflictRef.current = false
              laggingLocalBaseRef.current = false
              setKeptLocalValue(false)
              if (draftOwner) deleteDraft(date, draftOwner).catch(() => setDraftWriteFailed(true))
              const content = result.entry.content
              const newVersion = result.meta.version ?? null
              setText(content)
              setSavedTextValue(content)
              setBaseVersionValue(newVersion)
              setFileIdValue(result.meta.id)
              setHasConflict(false)
              setConflictRemote(null)
              setAutoSavePausedValue(false)
              setPendingOfflineSave(false)
              const attemptStartedAt = result.meta.modifiedTime ?? new Date().toISOString()
              lastSaveAtRef.current = { date, at: attemptStartedAt }
              resetS3ForVersion(date, newVersion, attemptStartedAt, result.meta.id)
              triggerJustSaved(date)
              setShowHistoryModal(false)
            }}
            onClose={() => setShowHistoryModal(false)}
            onExpired={onExpired}
          />
        </Suspense>
      )}
    </AnimatePresence>
    {showMilestoneModal && onMilestoneAdd && (
      <Suspense fallback={null}>
        <MilestoneFormModal
          mode="add"
          initialDate={date}
          onSave={(label, milestoneDate, emoji, recurring) => {
            onMilestoneAdd(label, milestoneDate, emoji, recurring)
            setShowMilestoneModal(false)
          }}
          onClose={() => setShowMilestoneModal(false)}
          t={t}
        />
      </Suspense>
    )}
    <AnimatePresence>
      {showDeleteModal && (
        <motion.dialog
          ref={(node) => {
            if (node) {
              deleteDialogRef.current = node
              if (!node.open) node.showModal()
            } else {
              if (deleteDialogRef.current?.open) deleteDialogRef.current.close()
              deleteDialogRef.current = null
            }
          }}
          className="delete-dialog"
          aria-labelledby="delete-dialog-title"
          onCancel={(e) => { e.preventDefault(); setShowDeleteModal(false) }}
          onClick={(e) => { if (e.target === deleteDialogRef.current) setShowDeleteModal(false) }}
          initial={{ opacity: 0, y: 14, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 8, scale: 0.97 }}
          transition={{ type: 'spring', stiffness: 420, damping: 32 }}
        >
          <h3 id="delete-dialog-title">{t.entry.deleteTitle}</h3>
          <p>{t.entry.deleteDescription(diaryDateLabel(date, true, 'long', locale))}</p>
          <p className="delete-modal-hint">{t.entry.deleteHint}</p>
          <input
            className="delete-modal-input"
            value={deleteInput}
            onChange={e => setDeleteInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && deleteInput === t.entry.confirmKeyword) confirmDelete() }}
            autoFocus
            placeholder={t.entry.confirmKeyword}
            aria-label={t.entry.confirmKeyword}
          />
          <div className="delete-modal-actions">
            <button onClick={() => setShowDeleteModal(false)} disabled={deleting}>{t.common.cancel}</button>
            <button
              className={`btn-delete${deleting ? ' btn-saving' : ''}`}
              onClick={confirmDelete}
              disabled={deleteInput !== t.entry.confirmKeyword || deleting}
              aria-busy={deleting}
            >{deleting ? <><SpinnerIcon />{t.common.deletingEllipsis}</> : t.common.delete}</button>
          </div>
        </motion.dialog>
      )}
    </AnimatePresence>
    <div className="editor" data-keep-mobile-meta={keepMobileMetaVisible ? '' : undefined}>
      <AnimatePresence>
        {saveProgress !== null && (
          <motion.div
            className="save-progress-bar"
            aria-hidden="true"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: 'easeOut' }}
          >
            <div
              className="save-progress-bar-fill"
              style={{
                width: `${saveProgress * 100}%`,
                opacity: saveProgress >= 1 ? 0 : 1,
                transition: saveProgress >= 1
                  ? 'width 0.15s ease-out, opacity 0.45s ease 0.1s'
                  : 'width 60ms linear',
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>
      <div className="editor-header">
        <button className="btn-menu" onPointerDown={preventFocusSteal} onClick={onMenuClick} title={t.entry.openMenu} aria-label={t.entry.openMenu}>☰</button>
        <div ref={dateHeaderRef} className={`editor-date-group${isSwiping ? ' is-swiping' : ''}`}>
          <motion.button
            className="btn-day-nav btn-day-jump"
            onPointerDown={preventFocusSteal}
            onClick={() => { if (prevEntryDate) { haptics.tap(); onSelectDate(prevEntryDate) } }}
            disabled={!prevEntryDate}
            aria-label={prevEntryDate ? t.entry.previousEntryWithDate(diaryDateLabel(prevEntryDate, true, 'short', locale, true)) : t.entry.noPreviousEntry}
            title={prevEntryDate ? t.entry.previousEntryWithDate(diaryDateLabel(prevEntryDate, true, 'short', locale, true)) : t.entry.noPreviousEntry}
            whileTap={prevEntryDate ? dayNavWhileTap : undefined}
            transition={dayNavTransition}
          >«</motion.button>
          <motion.button
            className="btn-day-nav"
            onPointerDown={e => handleDayNavPointerDown('prev', e)}
            onPointerMove={handleDayNavPointerMove}
            onPointerUp={cancelDayNavLongPress}
            onPointerCancel={cancelDayNavLongPress}
            onPointerLeave={cancelDayNavLongPress}
            onKeyDown={() => { longPressFiredRef.current = false }}
            onContextMenu={e => e.preventDefault()}
            onClick={() => handleDayNavClick(onPrevDay)}
            aria-label={t.entry.previousDay}
            whileTap={dayNavWhileTap}
            transition={dayNavTransition}
          >‹</motion.button>
          <h2 className="entry-date-heading">
            <span className="entry-date-sizer" aria-hidden="true">
              {dateSizerLabels.map(({ key, parts, weekday: wd }) => (
                <span key={key} className="entry-date-ghost-text">
                  {parts.yearFirst && parts.year && <span className="entry-date-ghost-year">{parts.year}</span>}
                  <span className="entry-date-ghost-monthday">
                    {parts.monthDay}
                    {wd && !(!parts.yearFirst && parts.year) && <span className="entry-date-ghost-weekday">{wd}</span>}
                  </span>
                  {!parts.yearFirst && parts.year && (
                    <span className="entry-date-ghost-year">
                      {parts.year}
                      {wd && <span className="entry-date-ghost-weekday">{wd}</span>}
                    </span>
                  )}
                </span>
              ))}
            </span>
            <motion.span
              key={date}
              className="entry-date-text"
              data-today={isToday || undefined}
              aria-label={isToday ? `${diaryDateLabel(date, true, 'long', locale, true)}${weekday ? ` ${weekday}` : ''}, ${t.common.today}` : undefined}
              initial={hasNavigated && !reducedMotion ? { opacity: 0, x: directionRef.current * 16 } : false}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.22, ease: EASE_LINGER }}
            >
              {dateParts.yearFirst && dateParts.year && <span className="entry-date-year">{dateParts.year}</span>}
              <span className="entry-date-monthday">
                {dateParts.monthDay}
                {weekday && !(!dateParts.yearFirst && dateParts.year) && <span className={`entry-date-weekday${isHoliday ? ' holiday' : ''}`}>{weekday}</span>}
              </span>
              {!dateParts.yearFirst && dateParts.year && (
                <span className="entry-date-year">
                  {dateParts.year}
                  {weekday && <span className={`entry-date-weekday${isHoliday ? ' holiday' : ''}`}>{weekday}</span>}
                </span>
              )}
            </motion.span>
          </h2>
          <motion.button
            className="btn-day-nav"
            onPointerDown={e => handleDayNavPointerDown('next', e)}
            onPointerMove={handleDayNavPointerMove}
            onPointerUp={cancelDayNavLongPress}
            onPointerCancel={cancelDayNavLongPress}
            onPointerLeave={cancelDayNavLongPress}
            onKeyDown={() => { longPressFiredRef.current = false }}
            onContextMenu={e => e.preventDefault()}
            onClick={() => handleDayNavClick(onNextDay)}
            aria-label={t.entry.nextDay}
            whileTap={dayNavWhileTap}
            transition={dayNavTransition}
          >›</motion.button>
          <motion.button
            className="btn-day-nav btn-day-jump"
            onPointerDown={preventFocusSteal}
            onClick={() => { if (nextEntryDate) { haptics.tap(); onSelectDate(nextEntryDate) } }}
            disabled={!nextEntryDate}
            aria-label={nextEntryDate ? t.entry.nextEntryWithDate(diaryDateLabel(nextEntryDate, true, 'short', locale, true)) : t.entry.noNextEntry}
            title={nextEntryDate ? t.entry.nextEntryWithDate(diaryDateLabel(nextEntryDate, true, 'short', locale, true)) : t.entry.noNextEntry}
            whileTap={nextEntryDate ? dayNavWhileTap : undefined}
            transition={dayNavTransition}
          >»</motion.button>
        </div>
        <div className="editor-actions">
          {!loading && !loadFailed && (savePhase === 'waiting' || savePhase === 'saving' || savePhase === 'saved' || savePhase === 'local') && (
            <span
              className={`editor-header-save-indicator editor-header-save-indicator--${savePhase}${justSaved && (savePhase === 'saved' || savePhase === 'local') ? ' is-just-saved' : ''}`}
              data-phase={savePhase}
              aria-hidden="true"
              title={saveStatusText || undefined}
            >
              {savePhase === 'saving' ? (
                <SpinnerIcon />
              ) : savePhase === 'waiting' ? (
                <span className="editor-header-save-dot" />
              ) : savePhase === 'local' ? (
                <DeviceSavedIcon size={14} />
              ) : savedDestination ? (
                <SavedIcon destination={savedDestination} size={14} />
              ) : (
                <Check size={14} strokeWidth={2.5} />
              )}
            </span>
          )}
          {canReturnToSearch && onReturnToSearch && (
            <button className="btn-search-return" type="button" onPointerDown={preventFocusSteal} onClick={onReturnToSearch} aria-label={t.search.returnToResults} title={t.search.returnToResults}>
              <Search className="btn-icon" size={15} aria-hidden="true" />
              <span className="btn-search-return-label">{t.search.returnToResults}</span>
            </button>
          )}
          <AnimatePresence>
            {isDirty && !loading && !saving && !autoSave && !editorLockUnavailable && (
              <motion.button
                className="btn-discard"
                onPointerDown={preventFocusSteal}
                onClick={handleDiscardClick}
                aria-label={t.common.discard}
                initial={{ opacity: 0, width: 0, marginRight: '-0.7rem' }}
                animate={{ opacity: 1, width: 'auto', marginRight: 0 }}
                exit={{ opacity: 0, width: 0, marginRight: '-0.7rem' }}
                transition={{ duration: 0.18, ease: 'easeInOut' }}
                style={{ overflow: 'hidden', whiteSpace: 'nowrap' }}
                whileTap={{ scale: 0.95 }}
              >
                <DiscardIcon />
                <span className="btn-text">{t.common.discard}</span>
              </motion.button>
            )}
          </AnimatePresence>
          <AnimatePresence initial={false}>
            {!isToday && onGoToToday && (
              <motion.button
                key="today-fab"
                type="button"
                className="btn-today-fab"
                onPointerDown={preventFocusSteal}
                {...mobileButtonTouchHandlers}
                onTouchEnd={event => handleMobileButtonTouchEnd(event, activateToday)}
                onClick={activateToday}
                aria-label={t.common.today}
                title={t.common.today}
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                whileTap={reducedMotion ? undefined : { scale: 0.94 }}
                transition={{ duration: 0.24, ease: EASE_LINGER }}
              >
                <TodayIcon />
                {t.common.today}
              </motion.button>
            )}
          </AnimatePresence>
          <button
            type="button"
            className="btn-timestamp"
            title={t.entry.insertTimestamp}
            aria-label={t.entry.insertTimestamp}
            disabled={loading || showLoading || loadFailed || editorLockUnavailable || isComposing}
            onPointerDown={preventFocusSteal}
            onClick={handleTimestamp}
          >
            <Clock3 className="btn-icon" aria-hidden="true" size={18} />
          </button>
          <div className="more-menu-container" ref={moreMenuRef}>
            <motion.button className="btn-more" onPointerDown={preventFocusSteal} onClick={() => setShowMoreMenu(v => !v)} aria-label={t.entry.moreOptions}
              aria-expanded={showMoreMenu}
              aria-controls={showMoreMenu ? 'entry-more-menu' : undefined}
              whileTap={{ scale: 0.88 }}
              transition={{ type: 'spring', stiffness: 600, damping: 25 }}
            >
              <MoreHorizontal className="btn-icon" aria-hidden="true" size={18} strokeWidth={2.2} />
            </motion.button>
            <AnimatePresence>
              {showMoreMenu && (
                <motion.div id="entry-more-menu" className="more-menu"
                  initial={{ opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ type: 'spring', stiffness: 500, damping: 35 }}
                >
                  <motion.div
                    initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                    transition={{ duration: 0.1 }}
                  >
                    {isDirty && !loading && !saving && !autoSave && !editorLockUnavailable && (
                      <button type="button" className="more-menu-item more-menu-discard" onPointerDown={preventFocusSteal} onClick={() => { setShowMoreMenu(false); handleDiscardClick() }}>
                        <DiscardIcon />
                        {t.common.discard}
                      </button>
                    )}
                    {(historyFileId || historyBackup) && (
                      <button type="button" className="more-menu-item" onPointerDown={preventFocusSteal} onClick={openHistory}>
                        <Clock3 className="btn-icon" aria-hidden="true" size={15} strokeWidth={2} />
                        {t.entry.history}
                      </button>
                    )}
                    {isSignedIn && fileIdRef.current && (
                      <button type="button" className="more-menu-item" onClick={() => {
                        setShowMoreMenu(false)
                        window.open(`https://drive.google.com/file/d/${fileIdRef.current}/view`, '_blank', 'noopener,noreferrer')
                      }}>
                        <ExternalLink className="btn-icon" aria-hidden="true" size={15} strokeWidth={2} />
                        {t.entry.openInDrive}
                      </button>
                    )}
                    <button
                      type="button"
                      className={`more-menu-item${!fileIdRef.current ? ' more-menu-item-disabled' : ''}`}
                      onClick={fileIdRef.current ? handleShareEntry : undefined}
                      disabled={!fileIdRef.current}
                    >
                      <Share2 className="btn-icon" aria-hidden="true" size={15} strokeWidth={2} />
                      {t.entry.shareEntry}
                    </button>
                    {onMilestoneAdd && (
                      <button
                        type="button"
                        className={`more-menu-item${atMilestoneLimit ? ' more-menu-item-disabled' : ''}`}
                        disabled={atMilestoneLimit}
                        title={atMilestoneLimit ? t.entry.milestoneAtLimit : undefined}
                        onClick={() => { if (!atMilestoneLimit) { setShowMoreMenu(false); setShowMilestoneModal(true) } }}
                      >
                        <Flag className="btn-icon" aria-hidden="true" size={15} strokeWidth={2} />
                        {t.entry.addAsMilestone}
                      </button>
                    )}
                    <button
                      type="button"
                      className={`more-menu-item more-menu-delete${!fileIdRef.current || editorLockUnavailable ? ' more-menu-item-disabled' : ''}`}
                      onClick={fileIdRef.current && !editorLockUnavailable ? del : undefined}
                      disabled={!fileIdRef.current || editorLockUnavailable}
                    >
                      <Trash2 className="btn-icon" aria-hidden="true" size={15} strokeWidth={2} />
                      {t.common.delete}
                    </button>
                  </motion.div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>
      <div className={`editor-meta${loading && !isToday ? ' editor-meta--loading' : ''}${isFuture ? ' editor-meta--future' : ''}`}>
        {isToday && (
          <motion.span
            key={date}
            className="editor-meta-today"
            initial={hasNavigated && !entryTransitionCustom.fromSwipe && !reducedMotion ? { opacity: 0, x: directionRef.current * 10 } : false}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.2, ease: EASE_LINGER }}
          >
            {t.common.today}
          </motion.span>
        )}
        {!isToday && (
          <motion.span
            key={date}
            className="editor-meta-time"
            initial={hasNavigated && !entryTransitionCustom.fromSwipe && !reducedMotion ? { opacity: 0, x: directionRef.current * 10 } : false}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.2, ease: EASE_LINGER }}
          >
            {!isFuture && t.entry.daysAgo(Math.abs(daysDiff))}
            {isFuture && t.entry.daysAhead(daysDiff)}
          </motion.span>
        )}
        {visibleAction && (
          <button
            type="button"
            className="editor-mobile-memory"
            aria-label={visibleAction === 'related' ? t.entry.relatedEntries : undefined}
            onPointerDown={visibleAction === 'recollection' ? () => void loadRecollectionJourney() : undefined}
            {...mobileButtonTouchHandlers}
            onTouchEnd={event => handleMobileButtonTouchEnd(event, activateMemory)}
            onClick={activateMemory}
          >
            {visibleAction === 'related' ? (
              <>
                <Sparkles size={14} aria-hidden="true" />
                {t.entry.relatedShort}
              </>
            ) : (
              <>
                <History size={15} aria-hidden="true" />
                {t.recollection.open}
                {recollectionYearsAgo && <span>{t.recollection.hintOnThisDay(recollectionYearsAgo)}</span>}
              </>
            )}
          </button>
        )}
        {milestoneBadges.length > 0 && (
          <div
            ref={milestoneScrollRef}
            onPointerDown={startMilestoneDrag}
            onPointerMove={moveMilestoneDrag}
            onLostPointerCapture={e => {
              if (milestoneDrag.current?.pointerId === e.pointerId) milestoneDrag.current = null
            }}
            onClickCapture={e => {
              if (suppressMilestoneClick.current && e.detail > 0) e.stopPropagation()
            }}
            className={`editor-meta-milestones${milestoneScrollEdges.start ? ' has-more-start' : ''}${milestoneScrollEdges.end ? ' has-more-end' : ''}`}
          >
            {milestoneBadges.map(({ id, label, date: milestoneDate, distance, emoji, nthYear }) => (
              <button
                key={id}
                type="button"
                className={`editor-meta-milestone${distance === 0 ? ' editor-meta-milestone--on' : ''}`}
                onClick={() => onSelectDate(milestoneDate)}
                aria-label={t.entry.milestoneOpen(label, milestoneDate)}
              >
                <span className="editor-meta-milestone-label">
                  {emoji ?? '🎀'}{' '}
                  {distance === 0 ? t.entry.milestoneOn(label, nthYear)
                   : distance > 0 ? t.entry.milestoneBefore(label, distance, nthYear)
                   : t.entry.milestoneAfter(label, Math.abs(distance), nthYear)}
                </span>
              </button>
            ))}
          </div>
        )}
        <AnimatePresence initial={false}>
          {!isOnline && savePhase !== 'offline' && (
            <motion.span
              key="offline"
              className="editor-meta-offline"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18 }}
            >
              <span className="editor-state-dot" aria-hidden="true" />
              {t.entry.offlineBadge}
            </motion.span>
          )}
        </AnimatePresence>
        <div className="editor-meta-end">
          {!loading && !loadFailed && (
            <span
              className={`editor-save-status${!saveStatusVisible ? ' sr-only' : ` editor-save-status--${savePhase}`}`}
              data-phase={savePhase}
              title={savePhase === 'offline' ? saveStatusText : savePhase === 'local' ? t.entry.savedOnDeviceHint : undefined}
              role="status"
              aria-live={savePhase === 'saved' && !localMode && !demoMode && !showDriveConfirmation ? 'off' : 'polite'}
            >
              {saveStatusVisible ? (
                <AnimatePresence>
                  <SaveStatusSlot
                    key={savePhase === 'local' && isLocallyCommitted ? 'local-committed' : savePhase}
                    savePhase={savePhase}
                    savedDestination={savedDestination}
                    saveStatusText={saveStatusText}
                    saveAction={saveAction}
                    offlineSaved={savePhase === 'offline' && currentDraftState === 'saved'}
                    reducedMotion={reducedMotion}
                    enterDelay={statusEnterDelay}
                  />
                </AnimatePresence>
              ) : saveStatusText}
            </span>
          )}
          <AnimatePresence initial={false}>
            {saveAction && (
              <SaveActionSlot
                key={saveAction}
                saveAction={saveAction}
                autoSave={autoSave}
                localMode={localMode}
                isMac={isMac}
                label={saveAction === 'retry' ? t.entry.saveRetry : saveAction === 'save-now' ? t.entry.saveNow : t.entry.save}
                saveTooltip={localMode ? t.localFolder.saveToFolderAction : t.entry.saveToDriveAction}
                onAction={autoSave ? handleManualAutoSave : handleExplicitSave}
                reducedMotion={reducedMotion}
                enterDelay={saveActionEnterDelay}
              />
            )}
          </AnimatePresence>
          <AnimatePresence initial={false} custom={showLoading && knownDates?.has(date)}>
            {hasSyncBadges && (
              <SyncBadgesSlot
                key="sync"
                showDriveBadge={showDriveBadge}
                holdDriveCheck={holdDriveCheck}
                showLocalBadge={showLocalBadge}
                showS3Badge={showS3Badge}
                driveBadgeLabel={driveBadgeLabel}
                driveStatus={showDriveConfirmation ? t.entry.driveStatus : ''}
                driveBadgeStatus={driveBadgeStatus ?? undefined}
                driveBadgeDirection={driveBadgeStatus === 'pending' ? 'write' : undefined}
                onDriveRetry={driveBadgeStatus === 'failed' ? handleExplicitSave : undefined}
                localBadgeLabel={t.localFolder.savedBadge}
                localStatus={localLabelVisible ? t.localFolder.savedToFolder : ''}
                justSaved={justSaved}
                s3Status={s3Status}
                s3Conflict={s3Status === 'unverified' && s3Issue === 'conflict'}
                s3BadgeLabel={s3BadgeLabel}
                s3Retryable={s3Retryable}
                s3Retrying={s3Retrying}
                s3PollDirection={s3PollDirection}
                onS3Retry={handleS3BadgeAction}
                reducedMotion={reducedMotion}
                syncEnterDelay={syncEnterDelay}
              />
            )}
          </AnimatePresence>
        </div>
      </div>
      {shareMsgVisible && (
        <div className="editor-share-toast editor-notice notice notice-info" role="status">{t.entry.copiedToClipboard}</div>
      )}
      {sharedEntryId && folderSharing !== 'shared' && (
        <div className="editor-notice notice notice-warning notice-row" role="status">
          <span>{t.app.diaryFileShared}</span>
          <a className="notice-action" href={`https://drive.google.com/file/d/${encodeURIComponent(sharedEntryId)}/view`} target="_blank" rel="noopener noreferrer">
            {t.entry.openInDrive}
          </a>
        </div>
      )}
      {(folderSharing === 'shared' || folderSharing === 'unknown') && (
        <div className="editor-notice notice notice-warning" role="status">
          {folderSharing === 'shared' ? t.app.diaryFolderShared : t.app.diaryFolderSharingUnknown}
        </div>
      )}
      {editorLockState === 'blocked' && (
        <div className="editor-notice notice notice-warning notice-row" role="status">
          <span>{t.entry.lockBlockedNotice}</span>
          <div className="notice-actions">
            <button className="notice-action" type="button" onClick={requestEditorTakeover} disabled={lockTakeoverPending}>
              {lockTakeoverPending ? t.entry.lockTakingOver : t.entry.lockTakeOver}
            </button>
          </div>
        </div>
      )}
      {editingElsewhere && editorLockState !== 'blocked' && (
        <div className="editor-notice notice notice-warning" role="status">
          {t.app.editingElsewhere}
        </div>
      )}
      {pendingSharedText != null && (
        <div className={`editor-notice notice notice-row ${pendingSharedText === false ? 'notice-warning' : 'notice-info'}`}>
          <span role="status">{pendingSharedText === false ? t.entry.sharedTextUnavailable : t.entry.sharedTextReady}</span>
          <div className="notice-actions">
            {pendingSharedText
              ? <button className="notice-action" type="button" onClick={addSharedText} disabled={loading || loadFailed || editorLockUnavailable}>{t.entry.addSharedText}</button>
              : null}
            <button className="notice-action" type="button" onClick={onConsumeSharedText}>{pendingSharedText === false ? t.common.close : t.common.discard}</button>
          </div>
        </div>
      )}
      <AnimatePresence>
        {status &&
          status !== savedStatus &&
          !loadFailed &&
          !(savePhase === 'error' && status === t.entry.saveFailed) &&
          !(savePhase === 'offline' && status === t.entry.offlineSavePending) &&
          !(savePhase === 'conflict' && status === t.entry.changedElsewhere) && (
          <motion.div
            className={`editor-status-line editor-notice notice notice-${statusTone}`}
            role="status"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
          >
            {status}
          </motion.div>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {(discardedText !== null || discardedConflict !== null) && (
          <motion.div
            className="discard-undo-toast editor-notice notice notice-info notice-row"
            role="status"
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
          >
            <span>
              {discardedConflict !== null
                ? (discardedConflict.conflictRemote ? t.entry.loadedLatestUndo : t.entry.discardedUndo)
                : t.entry.discardedUndo}
            </span>
            <button
              className="notice-action"
              ref={discardedConflict !== null ? conflictUndoButtonRef : undefined}
              type="button"
              onClick={discardedConflict !== null ? handleUndoLoadRemote : handleUndoDiscard}
            >{t.common.undo}</button>
          </motion.div>
        )}
      </AnimatePresence>
      <div className={autoNavSaving ? 'editor-nav-banner auto-nav-status editor-notice notice notice-info' : 'sr-only'} role="status">
        {autoNavSaving && (
          <>
            <span className="editor-save-spinner" aria-hidden="true" />
            {t.entry.savingBeforeNavigation}
          </>
        )}
      </div>
      <AnimatePresence>
        {pendingNavDate && !autoNavHandled && (
          <motion.div
            className="editor-nav-banner unsaved-nav-banner editor-notice notice notice-warning notice-row"
            initial={{ opacity: 0, y: -6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.98 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          >
            <span>{hasConflict && draftOwner ? t.entry.deferHint : t.entry.unsavedLeave}</span>
            <div className="notice-actions">
              {hasConflict && draftOwner ? (
                <button className="notice-action" onClick={() => void withBackup(deferConflict)} disabled={saving || preserving || editorLockUnavailable}>{t.entry.defer}</button>
              ) : <>
                <button className="notice-action" onClick={handleSaveAndNavigate} disabled={saving || discardingNav}>{t.common.save}</button>
                <button className="notice-action" onClick={() => void handleDiscardAndNavigate()} disabled={discardingNav}>{t.common.discard}</button>
              </>}
              <button className="notice-action" onClick={onCancelNavigation}>{t.common.cancel}</button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {remoteUpdateAvailable && !hasConflict && (
          <motion.div
            className="conflict-panel editor-notice notice notice-info notice-row"
            role="status"
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          >
            <div>
              <strong>{t.entry.remoteUpdateTitle}</strong>
              <p>{text !== savedText ? t.entry.remoteUpdateHintDirty : t.entry.remoteUpdateHint}</p>
            </div>
            <div className="notice-actions">
              {text !== savedText ? (
                <button className="notice-action" type="button" onClick={() => void loadFreshEntry('compare')} disabled={refreshing || saving}>
                  {refreshing ? t.entry.refreshingEntry : t.entry.remoteUpdateCompare}
                </button>
              ) : (
                <button className="notice-action" type="button" onClick={() => void loadFreshEntry()} disabled={refreshing || saving}>
                  {refreshing ? t.entry.refreshingEntry : t.entry.loadLatest}
                </button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {hasConflict && (
          <motion.div
            key="conflict-wrap"
            className="conflict-review"
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          >
          {newerConflict && (
            <div className="editor-notice notice notice-info notice-row" role="status">
              <span>{t.entry.changedAgain}</span>
              <button className="notice-action" type="button" disabled={preserving || saving} onClick={() => {
                setConflictRemote(newerConflict.entry)
                setHasConflict(true)
              }}>{t.entry.updateComparison}</button>
            </div>
          )}
          <div className="conflict-panel editor-notice notice notice-warning notice-row">
          <div>
            <strong>{t.entry.conflictTitle}</strong>
            <p>{conflictRemote ? t.entry.conflictRemote : t.entry.conflictDeleted}</p>
          </div>
          <div className="notice-actions">
            {conflictMerge && (
              <button className="notice-action notice-action--primary" type="button" onClick={event => void withBackup(() => mergeRemote(event))} disabled={reviewDisabled}>{choices.length ? t.entry.applyChoices : t.entry.mergeBoth}</button>
            )}
            <button className="notice-action" type="button" onClick={event => void withBackup(() => loadRemote(event.detail === 0))} disabled={reviewDisabled}>{conflictRemote ? t.entry.loadLatest : t.entry.clearLocal}</button>
            <button className="notice-action" type="button" title={t.entry.keepLocalHint} onClick={() => void withBackup(keepLocal)} disabled={saving || preserving || editorLockUnavailable}>{t.entry.keepLocal}</button>
            <button className="notice-action btn-delete" type="button" title={t.entry.overwriteHint} onClick={() => void withBackup(overwriteRemote)} disabled={reviewDisabled}>{t.entry.overwrite}</button>
          </div>
        </div>
        <details className="conflict-comparison" open>
          <summary>{t.entry.compareVersions}</summary>
          <div className="conflict-comparison-grid">
            <div>
              <div className="conflict-comparison-heading">
                <strong>{t.entry.yourVersion}</strong>
              </div>
              <pre className="entry-typography" lang={text ? writing.language : language} dir="auto">
                {conflictDiff && conflictDiff.localLines.length > 0
                  ? renderDiffLines(conflictDiff.localLines)
                  : (text || t.entry.emptyVersion)}
              </pre>
            </div>
            <div>
              <div className="conflict-comparison-heading">
                <strong>{t.entry.otherVersion}</strong>
                {conflictRemote && conflictRemote.entry.content.length > 0 && (
                  <button type="button" className="conflict-copy-btn" onClick={() => void copyRemoteVersion()}>
                    {remoteCopied ? t.entry.copiedLatest : t.entry.copyLatest}
                  </button>
                )}
              </div>
              <pre className="entry-typography" lang={conflictRemote?.entry.content ? writing.language : language} dir="auto">
                {conflictRemote
                  ? (conflictDiff && conflictDiff.remoteLines.length > 0
                      ? renderDiffLines(conflictDiff.remoteLines)
                      : t.entry.emptyVersion)
                  : t.entry.remoteDeleted}
              </pre>
            </div>
          </div>
          {conflictMerge?.hunks.map((hunk, index) => (
            <fieldset key={index} className="conflict-hunk" disabled={reviewDisabled}>
              <legend>{t.entry.conflictPart(index + 1)}</legend>
              <div className="conflict-comparison-grid">
                <div><strong>{t.entry.yourVersion}</strong><pre dir="auto">{hunk.local || t.entry.emptyVersion}</pre></div>
                <div><strong>{t.entry.otherVersion}</strong><pre dir="auto">{hunk.remote || t.entry.emptyVersion}</pre></div>
              </div>
              <div className="notice-actions">
                {(['local', 'remote', 'both'] as const).map(choice => (
                  <button type="button" className="notice-action" key={choice}
                    aria-pressed={(choices[index] ?? 'both') === choice}
                    onClick={() => setChoices(previous => {
                      const next = previous.slice()
                      next[index] = choice
                      return next
                    })}>
                    {choice === 'local' ? t.entry.useLocal : choice === 'remote' ? t.entry.useRemote : t.entry.useBoth}
                  </button>
                ))}
              </div>
            </fieldset>
          ))}
          {conflictMerge && (
            <div className="conflict-merge-preview">
              <strong>{t.entry.mergePreview}</strong>
              <pre className="entry-typography" lang={conflictMerge.text ? writing.language : language} dir="auto">{conflictMerge.text || t.entry.emptyVersion}</pre>
            </div>
          )}
        </details>
        </motion.div>
        )}
      </AnimatePresence>
      {backDate && (
        <button className="editor-back-bar" onClick={onGoBack} onPointerDown={preventFocusSteal}>
          {t.entry.backTo(diaryDateLabel(backDate, true, 'short', locale))}
        </button>
      )}
      <div ref={scrollWrapRef} className={`editor-scroll-wrap${scrollAtTop ? ' scroll-at-top' : ''}${scrollAtBottom ? ' scroll-at-bottom' : ''}${isSwiping ? ' is-swiping' : ''}`}>
      <div className={`editor-mask-stage${dateTransitionMaskCycle ? ` date-transition-mask date-transition-mask-${dateTransitionMaskCycle === 1 ? 'a' : 'b'}` : ''}${isSwiping ? ' is-swiping' : ''}`}>
      <div ref={swipeTrackRef} className="editor-swipe-track">
      <AnimatePresence initial={false} custom={entryTransitionCustom}>
        <EntrySlidePane
          key={date}
          custom={entryTransitionCustom}
          hasLoadedBody={!showLoading && !loadFailed}
          text={text}
          lang={writing.language}
          placeholder={isNewEmptyEntry ? t.entry.newPlaceholder : t.entry.placeholder}
          onEnterComplete={() => {
            setDateTransitionMaskCycle(0)
            attachScrollListeners()
          }}
        >
          <AnimatePresence mode="wait" initial={false}>
            {showLoading && startupCachedContent !== undefined ? (
              <StartupEntryPreview key="startup-preview" content={startupCachedContent} />
            ) : showSkeletonNow ? (
              <motion.div
                key="skeleton"
                className="entry-skeleton"
                aria-label={t.entry.loadingEntry}
                aria-live="polite"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.2, ease: 'easeOut' }}
              >
                <div className="entry-skeleton-row short" />
                <div className="entry-skeleton-row" />
                <div className="entry-skeleton-row medium" />
                <div className="entry-skeleton-row" />
                <div className="entry-skeleton-row long" />
                <div className="entry-skeleton-row medium" />
              </motion.div>
            ) : showLoading ? (
              <div key="loading-hold" className="entry-loading-hold" aria-hidden="true" />
            ) : loadFailed ? (
              <motion.div
                key="load-error"
                className="entry-load-error"
                role="alert"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.2, ease: 'easeOut' }}
              >
                <div className="notice notice-error">
                  <strong>{t.entry.failedToLoad}</strong>
                  <p>{draftKeyMismatch ? t.entry.draftKeyMismatch : draftReadFailed ? t.entry.draftReadFailed : entryTooLarge ? t.entry.tooLargeHint : t.entry.failedToLoadHint}</p>
                  <button className="notice-action" onClick={() => loadFreshEntry()} disabled={refreshing}>
                    {refreshing ? t.entry.refreshingEntry : t.entry.refreshEntry}
                  </button>
                </div>
              </motion.div>
            ) : (
              <motion.textarea
                key="textarea"
                ref={textareaRef}
                className="editor-textarea entry-typography"
                aria-label={t.entry.editorLabel(date)}
                lang={writing.language}
                dir="auto"
                value={text}
                onChange={e => updateEditorText(e.target.value)}
                onCompositionStart={() => {
                  clearConflictUndo()
                  isComposingRef.current = true
                  setIsComposing(true)
                }}
                onCompositionEnd={e => {
                  isComposingRef.current = false
                  setIsComposing(false)
                  if (loadFailed || editorLockUnavailable) return
                  const value = e.currentTarget.value
                  if (textRef.current !== value) {
                    setText(value)
                  }
                }}
                onFocus={e => {
                  if (e.currentTarget.readOnly) return
                  setEditorFocusState(transitionEditorFocusIn(urgentMetaSignals))
                }}
                onBlur={e => {
                  if (e.relatedTarget instanceof HTMLElement && e.relatedTarget.classList.contains('editor-save-retry')) return
                  setEditorFocusState(transitionEditorFocusOut())
                  flushPendingAutoSave()
                  if (!autoSave && isDirty && !hasConflict && !editorLockUnavailable && draftOwner && !isComposingRef.current) {
                    if (draftWrite?.date === date && draftWrite.content === text && draftWrite.state === 'saved' && !draftWriteFailed) {
                      setLocalStatusSettled({ date, content: text })
                    } else {
                      void flushLocalDraft({ settle: true })
                    }
                  }
                }}
                readOnly={loadFailed || editorLockUnavailable}
                placeholder={isNewEmptyEntry ? t.entry.newPlaceholder : t.entry.placeholder}
                initial={hadSkeleton ? { opacity: 0 } : false}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.2, ease: 'easeOut' }}
                onAnimationComplete={attachScrollListeners}
              />
            )}
          </AnimatePresence>
        </EntrySlidePane>
      </AnimatePresence>
      </div>
      </div>
      {swipePeek && (() => {
        const isPrev = swipePeek.direction === 'right'
        const deepTarget = isPrev ? deepPrevDate : deepNextDate
        const isDeep = swipePeek.deepReached && Boolean(deepTarget)
        const targetDate = isDeep ? deepTarget! : shiftDate(date, isPrev ? -1 : 1)
        const targetLabel = diaryDateLabel(targetDate, true, 'short', locale, true)
        const hasEntry = isDeep || (knownDates?.has(targetDate) ?? false)
        const arrow = isDeep ? (isPrev ? '«' : '»') : (isPrev ? '‹' : '›')
        return (
          <div
            ref={swipePeekRef}
            className={`editor-swipe-peek editor-swipe-peek--${isPrev ? 'prev' : 'next'}${swipePeek.reached ? ' is-reached' : ''}${isDeep ? ' is-deep-reached' : ''}`}
            aria-hidden="true"
            style={{ '--swipe-progress': String(swipeProgressRef.current) } as CSSProperties}
          >
            {isPrev && <span className="editor-swipe-peek-arrow">{arrow}</span>}
            <span>{targetLabel}</span>
            {hasEntry && <span className="editor-swipe-peek-dot" />}
            {!isPrev && <span className="editor-swipe-peek-arrow">{arrow}</span>}
          </div>
        )
      })()}
      </div>
      <div className="editor-footer" ref={footerRef}>
      {draftWriteFailed && (
        <p className="editor-notice notice notice-error" role="alert">
          {t.entry.draftWriteFailed}
          {savePhase === 'draft-error' && !editorLockUnavailable && (
            <button type="button" className="notice-action" onClick={() => void flushLocalDraft({ settle: true })}>{t.entry.saveRetry}</button>
          )}
        </p>
      )}
      <div className={`editor-footer-meta${showCharCount || showLocalFilePath ? '' : ' editor-footer-meta--empty'}`}>
        {showLocalFilePath && localFilePath && (
          <button
            type="button"
            className={`editor-local-filepath${pathCopied ? ' editor-local-filepath--copied' : ''}`}
            onPointerDown={preventFocusSteal}
            onClick={() => { void handleCopyLocalFilePath() }}
            title={pathCopied ? t.localFolder.filePathCopied : t.localFolder.copyFilePath(localFilePath)}
            aria-label={pathCopied ? t.localFolder.filePathCopied : t.localFolder.copyFilePath(localFilePath)}
          >
            {pathCopied
              ? <Check className="editor-local-filepath-icon" size={12} strokeWidth={2.2} aria-hidden="true" />
              : <FileText className="editor-local-filepath-icon" size={12} strokeWidth={1.8} aria-hidden="true" />}
            <span className="editor-local-filepath-text">{localFilePath}</span>
            {pathCopied && <span className="editor-local-filepath-status" role="status">{t.localFolder.filePathCopied}</span>}
          </button>
        )}
        <div className="editor-charcount" aria-hidden="true">
          {showCharCount && t.entry.charCount(charCount)}
        </div>
      </div>
      {visibleDates && visibleDates.length > 0 && (
        <div className="editor-related">
          <span className="editor-related-label"><Sparkles size={11} strokeWidth={1.8} aria-hidden="true" />{t.entry.relatedEntries}</span>
          <div className="editor-related-list">
            {visibleDates.map(d => (
              <button
                key={d}
                disabled={showLoading}
                className="editor-related-item"
                onClick={() => openRelatedPreview(d)}
                onPointerDown={preventFocusSteal}
              >
                {diaryDateLabel(d, true, 'short', locale)}
              </button>
            ))}
          </div>
        </div>
      )}
      </div>
      <dialog
        ref={previewDialogRef}
        className="related-preview-dialog"
        aria-label={t.entry.relatedEntries}
        onClose={e => { if (showRelatedPreview && !e.currentTarget.open) setRelatedPreview(null) }}
        onCancel={e => { e.preventDefault(); setRelatedPreview(null) }}
        onClick={e => { if (e.target === previewDialogRef.current) setRelatedPreview(null) }}
      >
        <div className="related-preview-header">
          <span className="related-preview-date">
            {previewDate ? diaryDateLabel(previewDate, true, 'long', locale, false, true) : t.entry.relatedEntries}
          </span>
          <button
            className="related-preview-close"
            onClick={() => setRelatedPreview(null)}
            aria-label={t.common.close}
          >×</button>
        </div>
        {previewDate && suggestedDates.length > 1 && (
          <div className="related-preview-choices" role="group" aria-label={t.entry.relatedEntries}>
            {suggestedDates.map(day => (
              <button key={day} type="button" className="editor-related-item" aria-pressed={day === previewDate}
                onClick={() => { if (day !== previewDate) openRelatedPreview(day) }}>
                {diaryDateLabel(day, true, 'short', locale, true)}
              </button>
            ))}
          </div>
        )}
        <div className="related-preview-body" ref={previewBodyRef}>
          {pendingRelatedPreview || (previewDate && previewLoading) ? (
            <div className="entry-skeleton" role="status" aria-label={t.entry.loadingEntry}>
              <div className="entry-skeleton-row short" />
              <div className="entry-skeleton-row" />
              <div className="entry-skeleton-row medium" />
            </div>
          ) : activeRelatedPreview?.kind === 'empty' ? (
            <p className="related-preview-empty" role="status">{t.entry.noRelatedEntries}</p>
          ) : previewDate && previewContent ? (
            <p className="related-preview-content entry-typography" lang={writing.language} dir="auto">
              {highlightText(
                previewContent,
                previewDate && getRelatedTokens ? getRelatedTokens(previewDate) : [],
              ).map((seg, i) =>
                typeof seg === 'string'
                  ? seg
                  : <mark key={i} className="related-preview-highlight">{seg.text}</mark>
              )}
            </p>
          ) : previewDate ? (
            <p className="related-preview-empty">{t.entry.placeholder}</p>
          ) : null}
        </div>
        {previewDate && <div className="related-preview-actions">
          <button
            className="related-preview-open"
            onClick={() => {
              const selectPreview = onSelectRelated ?? onSelectDate
              selectPreview(previewDate)
              setRelatedPreview(null)
            }}
          >
            {t.entry.openThisEntry}
          </button>
        </div>}
      </dialog>
    </div>
    </>
  )
}
