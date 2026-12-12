import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, Suspense } from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react'
import { EntryConflictError, type DiarySaveOptions } from '../hooks/useDiary'
import { DriveHttpError, TokenExpiredError } from '../api/driveEntries'
import { DRAFT_STORAGE_ERROR_EVENT, getDraft, putDraft, deleteDraft, markDraftConflicted, clearDraftConflict, nextDraftCheckpointTime } from '../lib/draftStorage'
import { DraftKeyMismatchError } from '../lib/encryptedLocalStore'
import type { DraftEntry } from '../lib/diaryCache'
import { MAX_MILESTONE_BADGES, MAX_MILESTONES, type DiaryFolderSharing, type Milestone, type LoadedDiaryEntry, type S3EntrySyncStatus, type S3EntryStatusResult } from '../types'
import { isS3Failure, type S3Failure } from '../../functions/_shared/s3'
import { getS3EntryStatus, retryS3EntrySync } from '../api/s3Settings'
import { todayYmd, weekdayLabel, diaryDateLabel, diaryDateParts, sameMonthDayInPastYears, milestonesNearEntry, shiftDate, findAdjacentEntryDate } from '../utils/date'
import { diffConflictDetailed, mergeConflictTexts, reviewConflict, type ConflictChoice, type DetailedDiffLine } from '../utils/conflictDiff'
import { highlightText } from '../utils/highlight'
import { HistoryModal, MilestoneFormModal } from './lazy'
import { StartupEntryPreview } from './StartupEntryPreview'
import { shareEntry } from '../utils/share'
import { preloadEntryFonts } from '../fonts/preloadEntryFonts'
import { useI18n } from '../i18n'
import { preserveConflict } from '../lib/conflictBackup'
import { useConflictBackup } from '../hooks/useConflictBackup'
import { useSaveProgress } from '../hooks/useSaveProgress'
import { useEvent, useLatestRef } from '../hooks/useEvent'
import { isRecoveryOnly, useAutoSave, type AutoSaveSaveOptions } from '../hooks/useAutoSave'
import { useKeyboardInset } from '../hooks/useKeyboardInset'
import { useFooterInset } from '../hooks/useFooterInset'
import { useScrollEdges } from '../hooks/useScrollEdges'
import { useDismissOnOutside } from '../hooks/useDismissOnOutside'
import { rubberBandOffset, useSwipeNav, type SwipeDragState } from '../hooks/useSwipeNav'
import { useHolidays } from '../hooks/useHolidays'
import type { HolidayCountry } from '../utils/holidays'
import { haptics } from '../utils/haptics'
import { broadcastMessage, subscribeTabSync } from '../utils/tabSync'
import { Check, History, TriangleAlert, Clock3, CloudUpload, ExternalLink, Flag, MoreHorizontal, Search, Share2, Sparkles, Trash2 } from 'lucide-react'

const dayNavWhileTap = { scale: 0.82 }
const dayNavTransition = { type: 'spring' as const, stiffness: 600, damping: 25 }
const DAY_NAV_LONG_PRESS_MS = 380
const DAY_NAV_LONG_PRESS_MOVE_PX = 10
const MILESTONE_DRAG_THRESHOLD_PX = 5

// Backoff schedule for polling AWS S3 mirror status after a save (~27s total —
// deliberately longer than the server's PENDING_GRACE_MS, ~20s in
// functions/api/s3/entry-status.ts, so the client's last poll always
// lands after the grace window expires. Otherwise a fast save's last poll can
// land just inside the grace window, see 'pending', and stop — stranding the
// badge on a spinner forever since 'pending' offers no retry).
const S3_POLL_DELAYS_MS = [1000, 2000, 3000, 5000, 7000, 9000]
// How long after this tab's own save its `since` timestamp is still trusted
// for a later open-poll of the same date (see lastSaveAtRef) — comfortably
// longer than the server's ~20s pending grace window.
const S3_RECENT_SAVE_CARRY_MS = 30_000
// Cadence used once the server reports 'backfilling' — a large diary's initial
// backfill can take much longer than the bounded schedule above (chunked ~20
// entries per 2s, driven by useS3Backfill), so keep checking back slowly for as
// long as it stays 'backfilling' instead of giving up on a fixed retry count.
const S3_BACKFILL_POLL_INTERVAL_MS = 8000
// Lightweight metadata-only freshness check cadence while an entry stays open.
const FRESHNESS_POLL_INTERVAL_MS = 30_000
const FIRST_EDIT_CHECK_COOLDOWN_MS = 30_000

// Keep the textarea focused (and the mobile keyboard open) when tapping a
// toolbar button, so the keyboard doesn't collapse and shift the toolbar down.
function preventFocusSteal(e: ReactPointerEvent) {
  e.preventDefault()
}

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
  recollectionYearsAgo?: number
  relatedDates?: string[]
  onSelectRelated?: (date: string) => void
  getRelatedTokens?: (previewDate: string) => string[]
  backDate?: string
  onGoBack?: () => void
  pendingSharedText?: string | null | false
  s3BackupEnabled?: boolean | null
  folderSharing?: DiaryFolderSharing | null
  editingElsewhere?: boolean
  onConsumeSharedText?: () => void
  onShareAppended?: (date: string) => void
  onBackgroundSavingChange?: (saving: boolean) => void
  onBackgroundSaveError?: (info: { date: string; kind: 'conflict' | 'error' }) => void
  demoMode?: boolean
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


const EASE_LINGER = [0.22, 0.72, 0.28, 1] as const
const SKELETON_DELAY_MS = 90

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
const SAVED_STATUS_EXIT_MS = 220


function SpinnerIcon() {
  return <span className="btn-saving-spinner" aria-hidden="true" />
}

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

function DriveBadgeIcon() {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 87.3 78" style={{ flexShrink: 0 }}>
      <path d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z" fill="#0066da"/>
      <path d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0 -1.2 4.5h27.5z" fill="#00ac47"/>
      <path d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z" fill="#ea4335"/>
      <path d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z" fill="#00832d"/>
      <path d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684fc"/>
      <path d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#ffba00"/>
    </svg>
  )
}

function S3BadgeIcon() {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="14.7 23 52 36" style={{ flexShrink: 0 }}>
      <polygon points="27.09 35.764 25.984 40.34 28.182 40.34 27.115 35.764" fill="#F7981F"/>
      <path d="m16.302 40.744v0.666c0 3.311 3.579 6.66 7.991 6.66h23.533c4.412 0 7.991-3.35 7.991-6.66v-0.666c0-3.078-3.098-6.943-7.081-7.283-0.089-2.752-2.342-4.955-5.113-4.955-1.076 0-2.074 0.334-2.898 0.9-1.58-3.52-5.107-5.977-9.216-5.977-5.579 0-10.101 4.521-10.101 10.102 0 0.1 0.012 0.195 0.015 0.293-2.993 0.867-5.121 4.371-5.121 6.92zm12.699 3.055l-0.572-2.275h-2.717l-0.599 2.275h-1.547l2.639-9.283h1.898l2.444 9.283h-1.546zm9.012 0h-1.716l-1.196-6.994h-0.026l-1.183 6.994h-1.716l-1.795-9.283h1.496l1.221 7.215h0.027l1.221-7.215h1.561l1.248 7.254h0.026l1.209-7.254h1.469l-1.846 9.283zm5.433 0.181c-2.301 0-2.821-1.533-2.821-2.834v-0.221h1.482v0.234c0 1.131 0.494 1.703 1.521 1.703 0.936 0 1.403-0.664 1.403-1.354 0-0.975-0.493-1.404-1.325-1.65l-1.015-0.352c-1.353-0.52-1.937-1.221-1.937-2.547 0-1.691 1.144-2.627 2.886-2.627 2.379 0 2.626 1.482 2.626 2.443v0.209h-1.482v-0.195c0-0.846-0.377-1.34-1.3-1.34-0.637 0-1.248 0.352-1.248 1.34 0 0.793 0.403 1.195 1.392 1.572l1 0.365c1.313 0.467 1.886 1.184 1.886 2.457 1e-3 1.979-1.196 2.797-3.068 2.797z" fill="#F7981F"/>
      <path d="m26.205 34.516l-2.639 9.283h1.547l0.599-2.275h2.717l0.572 2.275h1.547l-2.444-9.283h-1.899zm-0.221 5.824l1.105-4.576h0.025l1.066 4.576h-2.196z" fill="#fff"/>
      <polygon points="37.181 41.77 37.154 41.77 35.906 34.516 34.346 34.516 33.125 41.73 33.098 41.73 31.877 34.516 30.381 34.516 32.176 43.799 33.892 43.799 35.074 36.805 35.101 36.805 36.297 43.799 38.013 43.799 39.858 34.516 38.39 34.516" fill="#fff"/>
      <path d="m44.629 38.729l-1-0.365c-0.988-0.377-1.392-0.779-1.392-1.572 0-0.988 0.611-1.34 1.248-1.34 0.923 0 1.3 0.494 1.3 1.34v0.195h1.482v-0.209c0-0.961-0.247-2.443-2.626-2.443-1.742 0-2.886 0.936-2.886 2.627 0 1.326 0.584 2.027 1.937 2.547l1.015 0.352c0.832 0.246 1.325 0.676 1.325 1.65 0 0.689-0.468 1.354-1.403 1.354-1.027 0-1.521-0.572-1.521-1.703v-0.234h-1.482v0.221c0 1.301 0.521 2.834 2.821 2.834 1.872 0 3.068-0.818 3.068-2.795 0-1.276-0.573-1.993-1.886-2.459z" fill="#fff"/>
    </svg>
  )
}

interface SyncBadgeProps {
  status: 'synced' | 'pending' | 'failed' | 'backfilling' | 'unconfirmed' | 'unverified'
  title: string
  label: string
  onClick?: () => void
  busy?: boolean
  justSaved?: boolean
  direction?: 'read' | 'write'
  children: React.ReactNode
}

function SyncBadge({ status, title, label, onClick, busy, justSaved, direction, children }: SyncBadgeProps) {
  const Badge = onClick ? 'button' : 'div'
  return (
    <Badge
      type={onClick ? 'button' : undefined}
      className={`editor-meta-badge editor-meta-badge--${status}${justSaved ? ' editor-meta-badge--just-saved' : ''}`}
      title={title}
      aria-label={label}
      aria-busy={busy || undefined}
      onClick={onClick}
    >
      <span className="editor-meta-badge-icon-wrapper">
        <AnimatePresence mode="wait" initial={false}>
          {busy ? (
            <motion.span
              key="busy"
              className="editor-meta-badge-icon-slot"
              initial={{ opacity: 0, scale: 0.82 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.82 }}
              transition={{ duration: 0.14, ease: 'easeOut' }}
            >
              <SpinnerIcon />
            </motion.span>
          ) : (
            <motion.span
              key="icon"
              className="editor-meta-badge-icon-slot"
              initial={{ opacity: 0, scale: 0.88 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.88 }}
              transition={{ duration: 0.14, ease: 'easeOut' }}
            >
              {children}
            </motion.span>
          )}
        </AnimatePresence>
        <span className={`editor-meta-badge-status editor-meta-badge-status--${status}${direction ? ` editor-meta-badge-status--${direction}` : ''}`}>
          {direction && (
            <svg aria-hidden="true" viewBox="0 0 10 10" className="editor-meta-badge-status-svg">
              <path d={direction === 'read' ? 'M5 2v6M2.5 5.5L5 8l2.5-2.5' : 'M5 8V2M2.5 4.5L5 2l2.5 2.5'} fill="none" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          )}
          {status === 'synced' && (
            <svg viewBox="0 0 10 10" className="editor-meta-badge-status-svg">
              <path d="M2.5 5L4.5 7L7.5 3" fill="none" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          )}
          {status === 'failed' && (
            <svg viewBox="0 0 10 10" className="editor-meta-badge-status-svg">
              <path d="M3 3L7 7M7 3L3 7" fill="none" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round"/>
            </svg>
          )}
        </span>
      </span>
    </Badge>
  )
}


interface SyncBadgesSlotProps {
  showDriveBadge: boolean
  showS3Badge: boolean
  driveBadgeLabel: string
  driveStatus: string
  justSaved: boolean
  s3Status: Exclude<S3EntrySyncStatus, 'disabled'> | null
  s3BadgeLabel: string
  s3Retryable: boolean
  s3Retrying: boolean
  s3PollDirection: 'read' | 'write'
  onS3Retry: () => void
  reducedMotion: boolean | null
  syncEnterDelay: number
}

function SyncBadgesSlot({
  showDriveBadge,
  showS3Badge,
  driveBadgeLabel,
  driveStatus,
  justSaved,
  s3Status,
  s3BadgeLabel,
  s3Retryable,
  s3Retrying,
  s3PollDirection,
  onS3Retry,
  reducedMotion,
  syncEnterDelay,
}: SyncBadgesSlotProps) {
  const isPresent = useIsPresent()
  // Keep the icon anchored even when its label changes width. A quick switch
  // between saved days can cancel the fade before the loading skeleton appears.
  const fade = {
    initial: { opacity: 0 },
    animate: { opacity: 1 },
    transition: { duration: reducedMotion ? 0.08 : 0.2, ease: EASE_LINGER, delay: syncEnterDelay },
    variants: {
      exit: (loadingSavedDay: boolean) => ({
        opacity: 0,
        transition: { duration: reducedMotion ? 0.08 : 0.1, delay: loadingSavedDay ? SKELETON_DELAY_MS / 1000 : 0 },
      }),
    },
    exit: 'exit',
  }
  return (
    <div
      className={`editor-meta-sync${!isPresent ? ' editor-meta-sync--exiting' : ''}`}
      data-exiting={!isPresent ? '' : undefined}
      aria-hidden={!isPresent || undefined}
    >
      {showDriveBadge && (
        <motion.span
          key="drive"
          className="editor-meta-drive-slot"
          {...fade}
        >
          <SyncBadge
            status="synced"
            title={driveBadgeLabel}
            label={driveBadgeLabel}
            justSaved={justSaved}
          >
            <DriveBadgeIcon />
          </SyncBadge>
          <span className="editor-drive-status" aria-hidden="true">{driveStatus}</span>
        </motion.span>
      )}
      {showS3Badge && s3Status && (
        <motion.span
          key="s3"
          className="editor-meta-s3-slot"
          {...fade}
        >
          <SyncBadge
            status={s3Status}
            title={s3BadgeLabel}
            label={s3BadgeLabel}
            onClick={s3Retryable && !s3Retrying ? onS3Retry : undefined}
            busy={s3Retrying}
            direction={s3Status === 'backfilling' ? 'write' : s3Status === 'pending' ? s3PollDirection : undefined}
          >
            <S3BadgeIcon />
          </SyncBadge>
        </motion.span>
      )}
    </div>
  )
}

interface SaveActionSlotProps {
  saveAction: 'save' | 'save-now' | 'retry'
  autoSave: boolean
  isMac: boolean
  label: string
  onAction: () => void
  reducedMotion: boolean | null
  enterDelay: number
}

function SaveActionSlot({
  saveAction,
  autoSave,
  isMac,
  label,
  onAction,
  reducedMotion,
  enterDelay,
}: SaveActionSlotProps) {
  const isPresent = useIsPresent()
  return (
    <span
      className={`editor-save-action-slot${!isPresent ? ' editor-save-action-slot--exiting' : ''}`}
      data-exiting={!isPresent ? '' : undefined}
      aria-hidden={!isPresent || undefined}
    >
      <motion.button
        className={`editor-save-retry${saveAction === 'retry' ? ' editor-save-retry--retry' : ''}${!autoSave ? ' btn-save' : ''}${saveAction === 'save' ? ' editor-save-retry--primary' : ''}`}
        type="button"
        onPointerDown={preventFocusSteal}
        onClick={onAction}
        title={saveAction === 'retry' ? undefined : isMac ? '⌘S' : 'Ctrl+S'}
        initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={reducedMotion
          ? { opacity: 0, transition: { duration: 0.08 } }
          : { opacity: 0, y: -2, scale: 0.94, transition: { duration: 0.11, ease: 'easeOut' } }}
        whileTap={reducedMotion ? undefined : { scale: 0.96 }}
        transition={{ duration: 0.2, ease: EASE_LINGER, delay: enterDelay }}
      >
        {saveAction === 'save' && <CloudUpload className="btn-icon" aria-hidden="true" size={13} strokeWidth={2} />}
        {label}
      </motion.button>
    </span>
  )
}

interface SaveStatusSlotProps {
  savePhase: string
  saveStatusText: string
  saveAction: string | null
  reducedMotion: boolean | null
  enterDelay: number
}

function SaveStatusSlot({
  savePhase,
  saveStatusText,
  saveAction,
  reducedMotion,
  enterDelay,
}: SaveStatusSlotProps) {
  const isPresent = useIsPresent()
  const slotRef = useRef<HTMLSpanElement>(null)
  const canShowIconOnly = savePhase === 'waiting' || savePhase === 'local' || savePhase === 'saving' || savePhase === 'saved'

  // Measure our distance from the trailing edge of .editor-meta-end while in flow
  // (where insetInlineEnd has no effect) so exiting freezes at the exact subpixel
  // offset without PopChild's offsetWidth/rect.width scaling distortion.
  useLayoutEffect(() => {
    if (!isPresent) return
    const el = slotRef.current
    const endEl = el?.closest('.editor-meta-end')
    if (!el || !endEl) return
    const elRect = el.getBoundingClientRect()
    const endRect = endEl.getBoundingClientRect()
    const isRtl = getComputedStyle(endEl).direction === 'rtl'
    const endOffset = isRtl ? elRect.left - endRect.left : endRect.right - elRect.right
    el.style.insetInlineEnd = `${endOffset}px`
    el.style.setProperty('--save-status-width', `${elRect.width}px`)
  }, [isPresent, saveAction, saveStatusText])

  return (
    <span
      ref={slotRef}
      className={`editor-save-status-slot${!isPresent ? ' editor-save-status-slot--exiting' : ''}`}
      aria-hidden={!isPresent || undefined}
    >
      <motion.span
        className="editor-save-status-inner"
        initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reducedMotion
          ? { opacity: 0, transition: { duration: 0.08 } }
          : { opacity: 0, y: -2, transition: { duration: 0.095, ease: 'easeOut' } }}
        transition={{ duration: 0.2, ease: EASE_LINGER, delay: enterDelay }}
      >
        {savePhase === 'saving' ? (
          <span className="editor-save-spinner" aria-hidden="true" />
        ) : savePhase === 'local' || savePhase === 'saved' ? (
          <Check className="editor-save-check" size={15} strokeWidth={2.4} aria-hidden="true" />
        ) : savePhase === 'error' || savePhase === 'draft-error' ? (
          <TriangleAlert size={15} aria-hidden="true" />
        ) : (
          <span className={`editor-state-dot editor-save-dot--${savePhase}`} aria-hidden="true" />
        )}
        {canShowIconOnly ? <span className="editor-save-summary">{saveStatusText}</span> : saveStatusText}
      </motion.span>
    </span>
  )
}


const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

export function EntryEditor({ date, getContent, cachedCharCount, startupCachedContent, onStartupEntryLoaded, onCheckRemoteFreshness, onSave, onDelete, onMenuClick, canReturnToSearch = false, onReturnToSearch, onDirtyChange, autoSave, onPrevDay, onNextDay, onSelectDate, pendingNavDate, onPendingNavigate, onCancelNavigation, reauthSaveResult, reauthSaveFailure, isSignedIn, draftOwner, isOnline, onExpired, onGoToToday, refreshSignal = 0, knownDates, diaryListLoaded, holidayCountry = 'off', milestones = [], onMilestoneAdd, onOpenRecollection, recollectionYearsAgo, relatedDates, onSelectRelated, getRelatedTokens, backDate, onGoBack, pendingSharedText, s3BackupEnabled, folderSharing, editingElsewhere = false, onConsumeSharedText, onShareAppended, onBackgroundSavingChange, onBackgroundSaveError, demoMode = false }: Props) {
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
  const [loadFailed, setLoadFailed] = useState(false)
  const [draftReadFailed, setDraftReadFailed] = useState(false)
  const [draftKeyMismatch, setDraftKeyMismatch] = useState(false)
  const [draftWriteFailed, setDraftWriteFailed] = useState(false)
  const draftWriteGenRef = useRef(0)
  const draftMayExistRef = useRef(false)
  const saveDraftOverwrittenRef = useRef(false)
  const [draftWrite, setDraftWrite] = useState<{ date: string; content: string; state: 'pending' | 'saved' | 'failed' } | null>(null)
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
  const justSavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const triggerJustSaved = useCallback(() => {
    setJustSaved(true)
    if (justSavedTimerRef.current) clearTimeout(justSavedTimerRef.current)
    justSavedTimerRef.current = setTimeout(() => {
      justSavedTimerRef.current = null
      setJustSaved(false)
    }, 950)
  }, [])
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
  // AWS S3 backup status for the currently open entry, polled after a save; null
  // means "not checked yet" or "S3 backup isn't enabled" (s3AvailabilityRef short-circuits
  // further checks once we learn that, to avoid a status request on every save).
  // A 'disabled' result from the poll is folded into null below (pollS3Status), so
  // this state itself never actually holds 'disabled' — narrow the type to match.
  const [s3Issue, setS3Issue] = useState<S3Failure>()
  const [s3Status, setS3Status] = useState<Exclude<S3EntrySyncStatus, 'disabled'> | null>(null)
  const [s3PollDirection, setS3PollDirection] = useState<'read' | 'write'>('read')
  const s3BackupEnabledRef = useLatestRef(s3BackupEnabled)
  const s3AvailabilityRef = useRef<'unknown' | 'enabled' | 'disabled'>(
    s3BackupEnabled === true ? 'enabled' : s3BackupEnabled === false ? 'disabled' : 'unknown',
  )
  const s3PollTokenRef = useRef(0)
  // `${date}|${version}` of the last save-scoped poll that already triggered an
  // automatic re-mirror attempt (see pollS3Status) — guards against retrying the
  // same version more than once if it comes back unconfirmed again.
  const s3AutoRetryKeyRef = useRef<string | null>(null)
  // True while a manual retry of the 'unconfirmed'/'failed' state is in
  // flight (see handleS3Retry below).
  const [s3Retrying, setS3Retrying] = useState(false)

  const [previewDate, setPreviewDate] = useState<string | null>(null)
  const [previewContent, setPreviewContent] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const previewDialogRef = useRef<HTMLDialogElement>(null)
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
  const footerRef = useRef<HTMLDivElement>(null)
  const deleteDialogRef = useRef<HTMLDialogElement>(null)
  const fileIdRef = useRef<string | null>(null)
  const deleteTargetRef = useRef<{ date: string; fileId: string; baseVersion: string } | null>(null)
  // Records when this tab last saved which date, so the load effect's re-poll
  // (fired if it re-runs for a date this tab just saved — e.g. from a future
  // trigger like tab sync) can still pass `since` and get the server's pending
  // grace window, instead of an immediate false 'unconfirmed' verdict.
  const lastSaveAtRef = useRef<{ date: string; at: string } | null>(null)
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
  const keptLocalRef = useRef(false)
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
    : s3Status === 'unverified' ? (s3Retrying ? t.entry.s3BadgeRetrying : t.entry.s3BadgeUnverified)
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

  // Checks /api/s3/entry-status for the AWS S3 mirror status of a given Drive
  // version. Used two ways, both with `retry: true` (default) so a transient
  // STS/S3 hiccup on a single check doesn't strand the badge on "pending"
  // forever: right after a save, with `since` set to when the save attempt
  // started, so backoff attempts can catch the mirror finishing and scope out
  // unrelated stale errors; and when an entry is simply opened/displayed, with
  // no `since` (so any currently-recorded sync error is surfaced immediately,
  // on the first attempt — there's no specific save attempt to scope it
  // against). `token` guards against a stale check (from a previous save/load
  // or a since-abandoned date) clobbering a newer one — see the
  // s3PollTokenRef bump on date change below.
  const pollS3Status = useCallback((forDate: string, version: string | null, since = '', opts: { retry?: boolean; staleDetect?: boolean } = {}) => {
    if (s3AvailabilityRef.current === 'disabled' || s3BackupEnabledRef.current === false || !version) return
    const retry = opts.retry ?? true
    // Off for a since-less re-poll that follows a retry attempt (auto or manual) —
    // those look identical to a plain open-poll (no `since`) but an 'unconfirmed'
    // there means *that retry* didn't land, not "this date was never mirrored at
    // all". Without this, a failed retry would wrongly read as the open-path signal
    // and kick an account-wide resync (see onS3StaleEntryDetected below) every time.
    const staleDetect = opts.staleDetect ?? true
    const pollId = ++s3PollTokenRef.current
    setS3PollDirection(since || !staleDetect ? 'write' : 'read')
    // Only show the checking badge eagerly once S3 is confirmed enabled; while
    // availability is still unknown, wait for the first non-'disabled' response so
    // users without S3 configured never see a brief AWS icon flash.
    if (s3AvailabilityRef.current === 'enabled' || s3BackupEnabledRef.current === true) {
      setS3Status('pending')
    }
    // True once any attempt in this polling run got a real reply from the server
    // (even 'pending') rather than a synthesized one from the .catch below — see
    // the exhausted branch's unconfirmed/unverified split.
    let gotRealAnswer = false
    // Guards the since-less "one soft retry" below to at most once per run — see
    // its comment.
    let retriedOpenUnconfirmedOnce = false

    const attempt = async (i: number) => {
      if (s3PollTokenRef.current !== pollId) return
      let result: S3EntryStatusResult
      try {
        result = await getS3EntryStatus(forDate, version, since)
        gotRealAnswer = true
      } catch {
        result = { status: 'pending' }
      }
      if (s3PollTokenRef.current !== pollId) return
      if (result.status === 'disabled') {
        s3AvailabilityRef.current = 'disabled'
        setS3Status(null)
        return
      }
      if (gotRealAnswer) {
        s3AvailabilityRef.current = 'enabled'
      }

      // A since-less check (a plain open) getting a real, immediate 'unconfirmed'
      // straight from the server has no grace window to fall back on (see
      // entry-status.ts) — unlike a save-scoped check, it gets exactly one
      // chance. A single stale/inconsistent read (e.g. a HEAD landing on a bucket
      // read replica a moment behind the mirror's write) would otherwise turn into
      // an alarming, permanent "not backed up" badge on nothing more than one
      // read's bad luck. Ask once more, shortly, before treating it as terminal —
      // bounded to a single retry so a genuinely never-mirrored date still lands
      // on a terminal badge quickly rather than looping.
      if (result.status === 'unconfirmed' && !since && !retriedOpenUnconfirmedOnce) {
        retriedOpenUnconfirmedOnce = true
        setS3Status('pending')
        setTimeout(() => { void attempt(i) }, S3_POLL_DELAYS_MS[0])
        return
      }

      const exhausted = result.status === 'pending' && i >= S3_POLL_DELAYS_MS.length
      // Ran out of scheduled attempts while still 'pending' — this can happen either
      // because a genuinely in-flight mirror outlasted the schedule (shouldn't happen
      // given the schedule's total comfortably exceeds the server's grace window, but
      // clocks can drift), or because one or more attempts' own fetch failed and was
      // synthesized as 'pending' above rather than reflecting a real server answer.
      // Either way nothing is going to move this forward on its own, and 'pending'
      // offers no retry affordance — surface a terminal status instead of spinning
      // forever. Which one depends on whether *any* attempt actually reached the
      // server: if so, we genuinely know nothing is currently syncing
      // ('unconfirmed'); if every attempt failed before ever getting a reply, this
      // device simply couldn't check, which is a materially less alarming thing to
      // tell the user ('unverified') — see S3EntrySyncStatus's doc comment.
      const effectiveStatus = exhausted ? (gotRealAnswer ? 'unconfirmed' : 'unverified') : result.status

      // An unconfirmed save or a confirmed missing backup on open gets one silent,
      // automatic re-mirror attempt before nagging the user to tap retry themselves —
      // covers a mirror that silently failed without ever recording an error (e.g. a
      // context.waitUntil task that didn't run to completion) as well as one that's
      // simply slower than the server's pending grace window. Guarded to at most once
      // per date+version (s3AutoRetryKeyRef) so a resync that fails again still lands
      // on a terminal, user-actionable badge instead of looping. The badge is left
      // showing 'pending' (not 'unconfirmed') while this runs, so it doesn't flash
      // unconfirmed-then-synced for what's really still one continuous save flow.
      if (effectiveStatus === 'unconfirmed' && (since || (staleDetect && result.status === 'unconfirmed'))) {
        const autoRetryKey = `${forDate}|${version}`
        if (s3AutoRetryKeyRef.current !== autoRetryKey) {
          s3AutoRetryKeyRef.current = autoRetryKey
          setS3PollDirection('write')
          setS3Status('pending')
          await retryS3EntrySync(forDate).catch(e => console.error('Failed to auto-retry S3 sync:', e))
          if (s3PollTokenRef.current !== pollId) return
          pollS3Status(forDate, version, '', { staleDetect: false })
          return
        }
      }

      if (effectiveStatus === 'unverified' && s3AvailabilityRef.current !== 'enabled' && s3BackupEnabledRef.current === null) {
        return
      }
      if (effectiveStatus !== 'pending' || s3AvailabilityRef.current === 'enabled' || s3BackupEnabledRef.current === true) {
        setS3Issue(isS3Failure(result.error) ? result.error : undefined)
        setS3Status(effectiveStatus)
      }
      if (!retry) return
      // 'backfilling' means a server-side process is actively working toward this
      // date but may take much longer than a single save's mirror — keep checking
      // back on a slow, unbounded cadence for as long as it stays 'backfilling'
      // rather than giving up and stranding the badge on a spinner the server will
      // never update again on its own.
      if (result.status === 'backfilling') {
        setTimeout(() => { void attempt(i) }, S3_BACKFILL_POLL_INTERVAL_MS)
      } else if (result.status === 'pending' && !exhausted) {
        setTimeout(() => { void attempt(i + 1) }, S3_POLL_DELAYS_MS[i])
      }
    }
    void attempt(0)
  }, [])

  // Clears the S3 badge and (re)polls for a version that just replaced whatever
  // s3Status was describing — used anywhere baseVersion changes outside the main
  // load effect and initial save (a delete, a silent cross-tab/manual refresh, a
  // conflict overwrite, or a reauth-triggered retry save landing): without this,
  // s3Status keeps describing the *previous* version/content indefinitely, e.g.
  // still claiming "Backed up to AWS" for an entry that was just deleted, or for
  // fresh content pulled in from another device that hasn't actually been
  // verified as mirrored yet.
  const resetS3ForVersion = useCallback((forDate: string, newVersion: string | null, since = '') => {
    setS3Status(null)
    if (newVersion) pollS3Status(forDate, newVersion, since)
    else s3PollTokenRef.current += 1 // no new poll to start; just invalidate whatever was in flight
  }, [pollS3Status])

  const applyLoadedEntry = useCallback((entry: LoadedDiaryEntry | null) => {
    clearedConflictRef.current = false
    laggingLocalBaseRef.current = false
    keptLocalRef.current = false
    const driveText = entry?.entry.content ?? ''
    setText(driveText)
    setSavedTextValue(driveText)
    setBaseVersionValue(entry?.meta.version ?? null)

    setFileIdValue(entry?.meta.id ?? null)
  }, [setBaseVersionValue, setFileIdValue, setSavedTextValue, setText])

  // Restore the draft's original file identity, version, and text so that
  // a later save checks for changes since the draft was made.
  const applyDraft = useCallback((draft: DraftEntry) => {
    draftMayExistRef.current = true
    laggingLocalBaseRef.current = true
    keptLocalRef.current = false
    setText(draft.content)
    setDraftWrite({ date: draft.date, content: draft.content, state: 'saved' })
    setSavedTextValue(draft.baseContent)
    setBaseVersionValue(draft.baseVersion)
    setFileIdValue(draft.baseFileId ?? null)
    setAutoSavePausedValue(Boolean(draft.reviewPending))
    setPendingOfflineSave(!isRecoveryOnly(draft))
    setStatus(t.entry.draftRestored)
  }, [setAutoSavePausedValue, setBaseVersionValue, setFileIdValue, setPendingOfflineSave, setSavedTextValue, setText, t])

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
    setHadSkeleton(false)
    setSkeletonDelayReady(!isNav)
    setLoadingValue(forceNetwork || (!resumeBgSave && (!dateKnownAbsentRef.current || !!draftOwner)))
    setRefreshing(false)
    setRemoteUpdateAvailable(false)
    if (resumeBgSave) {
      draftMayExistRef.current = true
      saveDraftOverwrittenRef.current = Boolean(pendingBgSave.draftOverwritten)
      void preloadEntryFonts(pendingBgSave.latestText, writingLanguageRef.current)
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

    setStatus('')
    setLoadFailed(false)
    setDraftReadFailed(false)
    setDraftKeyMismatch(false)
    setDraftWriteFailed(false)
    setDraftWrite(null)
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
    keptLocalRef.current = false
    setConflictRemote(null)
    setFollowupMergeBase(null)
    setAutoSavePausedValue(false)
    isComposingRef.current = false
    setIsComposing(false)
    setPendingOfflineSave(false)
    setS3Status(null)
    setS3Retrying(false) // a retry in flight belongs to the date we're leaving, not this one
    s3PollTokenRef.current += 1 // invalidate any in-flight poll for the entry we're leaving
    s3AutoRetryKeyRef.current = null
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
            console.error('Failed to resume background save:', e)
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
      let loadError: unknown = null
      try {
        // A fresh list already establishes absence. Still read the local draft
        // below before enabling editing, but avoid a redundant Drive lookup.
        if (forceNetwork) entry = await getContentRef.current(date, { forceNetwork: true })
        else if (!dateKnownAbsentRef.current || pendingBgSave) entry = await getContentRef.current(date)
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
            const recentSave = lastSaveAtRef.current
            const since = recentSave?.date === date && Date.now() - Date.parse(recentSave.at) < S3_RECENT_SAVE_CARRY_MS
              ? recentSave.at : ''
            pollS3Status(date, entry.meta.version, since)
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
        setStatus(t.entry.failedToLoad)
      }
      if (fromStartupPreview) {
        // The read-only startup preview is already showing this text, so the
        // fonts are in flight; don't hold the preview (and startup) any longer.
        void preloadEntryFonts(textRef.current, writingLanguageRef.current)
      } else {
        await preloadEntryFonts(textRef.current, writingLanguageRef.current)
        if (cancelled) return
      }
      finishLoading()
    })()
    return () => { cancelled = true }
  }, [date, loadAttempt, draftOwner, applyLoadedEntry, applyDraft, pollS3Status, clearConflictUndo, setAutoSavePausedValue, setBaseVersionValue, setFileIdValue, setHasConflict, setLoadingValue, setSavedTextValue, setText, textRef, writingLanguageRef, isComposingRef, startupCachedContentRef, onStartupEntryLoadedRef])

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

  useEffect(() => {
    if (s3BackupEnabled === false) {
      s3AvailabilityRef.current = 'disabled'
      s3PollTokenRef.current += 1
      setS3Status(null)
      setS3Retrying(false)
    } else if (s3BackupEnabled === true) {
      const wasDisabled = s3AvailabilityRef.current === 'disabled'
      s3AvailabilityRef.current = 'enabled'
      if (wasDisabled && baseVersionRef.current) {
        pollS3Status(currentDateRef.current, baseVersionRef.current)
      }
    }
  }, [s3BackupEnabled, pollS3Status])

  // Manual retry for the 'unconfirmed'/'failed' terminal states — nothing
  // server-side is going to attempt this date on its own, so re-mirror it on
  // demand and re-poll once that lands. Pins the date at call time: if the
  // user navigates away before the retry lands, the date-change effect above
  // already reset s3Retrying/s3Status for whatever's now open, and polling
  // with a stale date here would otherwise stomp that with the retried
  // date's status under a freshly-issued (and thus "current") poll token.
  const handleS3Retry = useCallback(async () => {
    if (s3Retrying) return
    const retryDate = currentDateRef.current
    setS3Retrying(true)
    try {
      await retryS3EntrySync(retryDate)
    } catch (e) {
      console.error('Failed to retry S3 sync:', e)
    } finally {
      setS3Retrying(false)
    }
    if (currentDateRef.current === retryDate && baseVersionRef.current) {
      pollS3Status(retryDate, baseVersionRef.current, '', { staleDetect: false })
    }
  }, [s3Retrying, pollS3Status])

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

  const persistLocalDraft = useCallback(async (content: string, forDate: string, conflicted = false, options?: { force?: boolean }): Promise<boolean> => {
    if (!draftOwner) return false
    if (currentDateRef.current !== forDate) return true
    // A tab that does not own the edit lock must not overwrite the owner's
    // shared draft. The takeover flush runs while still 'held', before the
    // state flips to 'blocked', so it is unaffected.
    if (editorLockStateRef.current === 'checking' || editorLockStateRef.current === 'blocked') return true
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
      const submitted = savingContentRef.current === content || pendingOfflineSaveRef.current ||
        (existing?.content === content && existing.recoveryOnly === false)
      await putDraft({
        owner: draftOwner,
        date: forDate,
        content,
        recoveryOnly: autoSavePausedRef.current || (!autoSaveRef.current && !submitted),
        ...(autoSavePausedRef.current ? { reviewPending: true } : {}),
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
  }, [draftOwner, baseVersionRef, savedTextRef, savingRef, textRef, isOnline, autoSaveRef, pendingOfflineSaveRef, autoSavePausedRef])

  const flushLocalDraft = useCallback((options?: { force?: boolean }): Promise<boolean> => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    if (loadingRef.current) return Promise.resolve(false)
    const conflicted = hasConflictRef.current
    if (!conflicted && textRef.current === savedTextRef.current) return Promise.resolve(true)
    return persistLocalDraft(textRef.current, currentDateRef.current, conflicted, options).then(ok => ok && !conflicted)
  }, [hasConflictRef, loadingRef, persistLocalDraft, savedTextRef, textRef])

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
          if (!existing || existing.conflicted || existing.content === expectedCleanText) return
          if (draftWriteGenRef.current !== gen || currentDateRef.current !== forDate || textRef.current !== expectedCleanText) return
          if (keepCurrentCleanDraft) {
            return putDraft({
              owner: draftOwner,
              date: forDate,
              content: expectedCleanText,
              recoveryOnly: !autoSave,
              baseFileId: fileIdRef.current,
              baseVersion: baseVersionRef.current,
              baseContent: baseContentRef.current,
              savedAt: nextDraftCheckpointTime(),
            })
          }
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
  }, [date, draftOwner, isDirty, loading, hasConflict, isComposing, editorLockUnavailable, text, cancelPendingDraftWrite, persistLocalDraft, isOnline, autoSave, textRef])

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

  useEffect(() => {
    onDirtyChange((isDirty || hasConflict) && !editorLockUnavailable)
  }, [isDirty, hasConflict, editorLockUnavailable, onDirtyChange])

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
    keptLocalRef.current = false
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
    resetS3ForVersion(date, newVersion, attemptStartedAt)

    if (currentText === previousSavedText || currentText === content) {
      setText(content)
      setStatus(t.session.saveRestored)
    }
  }, [date, reauthSaveResult, notifySavedShare, t.session.saveRestored, setBaseVersionValue, setFileIdValue, setSavedTextValue, setText, resetS3ForVersion])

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

  const pendingNavDateRef = useLatestRef(pendingNavDate)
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
    const isTransient = (typeof navigator !== 'undefined' && !navigator.onLine) ||
      error instanceof TypeError || (error instanceof DriveHttpError && error.status >= 500)
    if (isTransient) return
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
    if (!needsReview) {
      clearedConflictRef.current = false
      laggingLocalBaseRef.current = false
      keptLocalRef.current = false
      triggerJustSaved()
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
    pollS3Status(forDate, newVersion, attemptStartedAt)
    if (needsReview) {
      setStatus(t.entry.changedElsewhere)
      haptics.warning()
      if (draftOwner) await persistLocalDraft(textRef.current, forDate, true)
      return false
    }
    setStatus(merged ? t.entry.mergedAndSaved : savedStatus)
    if (rebased && draftOwner && textRef.current !== savedContent && !isComposingRef.current) {
      await persistLocalDraft(textRef.current, forDate)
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
    savingContentRef.current = currentText
    savingRef.current = true
    setSaving(true)
    if (explicit) startSave()
    if (explicit) {
      setStatus('')
      setAutoSavePausedValue(false)
    }
    let resolveResult!: (value: InFlightSaveResult) => void
    const resultPromise = new Promise<InFlightSaveResult>(resolve => { resolveResult = resolve })
    const run = async (): Promise<boolean> => {
      let success = false
      const dateGeneration = dateGenerationRef.current
      try {
        const saved = await onSaveRef.current(date, currentText, currentBaseVersion, undefined, currentBaseContent, {
          ...options, baseFileId: currentFileId, mergeOnConflict: true,
        })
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
        if (dateGenerationRef.current === dateGeneration) {
          savingContentRef.current = null
          savingRef.current = false
          setSaving(false)
        }
        if (explicit && mountedRef.current) completeSave(success)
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
    let ok: boolean
    do {
      ok = await save(true)
    } while (ok && pendingNavDateRef.current === target && textRef.current !== savedTextRef.current)
    if (pendingNavDateRef.current !== target) return
    if (ok) onPendingNavigate()
    else onCancelNavigation()
  }, [save, onPendingNavigate, onCancelNavigation, pendingNavDateRef])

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
    keptLocalRef.current = false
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
    keptLocalRef.current = true
    setHasConflict(false)
    setConflictRemote(null)
    setFollowupMergeBase(null)
    if (autoSave) setAutoSavePausedValue(true)
    setStatus(t.entry.localKept)
    if (draftOwner) {
      if (textRef.current !== savedTextRef.current) {
        void persistLocalDraft(textRef.current, date, false)
      } else {
        void clearDraftConflict(date, draftOwner).catch(() => {})
      }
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
    keptLocalRef.current = false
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
      void persistLocalDraft(merged.text, date, false)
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
      })
      notifySavedShare(sharedAppend, saved)
      if (dateGenerationRef.current !== dateGeneration) {
        lastSaveAtRef.current = { date, at: saved.meta.modifiedTime ?? new Date().toISOString() }
        return
      }
      const newVersion = saved.meta.version ?? null
      setSavedTextValue(currentText)
      setBaseVersionValue(newVersion)
      setFileIdValue(saved.meta.id)
      setHasConflict(false)
      setConflictRemote(null)
      setFollowupMergeBase(null)
      setRemoteUpdateAvailable(false)
      setAutoSavePausedValue(false)
      setPendingOfflineSave(false)
      clearedConflictRef.current = false
      laggingLocalBaseRef.current = false
      keptLocalRef.current = false
      if (!saveDraftOverwrittenRef.current && textRef.current === currentText) {
        draftMayExistRef.current = false
      }
      setStatus(savedStatus)
      triggerJustSaved()
      // Same rationale as save() above: this is a genuine write, so give the
      // mirror it schedules server-side the same since-scoped pending grace
      // window instead of resetS3ForVersion's default since-less check, and
      // anchor it to Drive's own modifiedTime for the same clock-skew reason.
      const attemptStartedAt = saved.meta.modifiedTime ?? new Date().toISOString()
      lastSaveAtRef.current = { date, at: attemptStartedAt }
      resetS3ForVersion(date, newVersion, attemptStartedAt)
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
      resetS3ForVersion(capturedDate, entry?.meta.version ?? null)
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
  }, [date, draftOwner, applyDraft, applyLoadedEntry, resetS3ForVersion, setHasConflict])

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
    if (!hasConflict || !isSignedIn || !isOnline) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !savingRef.current) void checkComparison(true)
    }, FRESHNESS_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [hasConflict, isSignedIn, isOnline, checkComparison])

  const loadFreshEntryRef = useLatestRef(loadFreshEntry)
  useEffect(() => {
    if (refreshSignal <= 0) return
    if (loadingRef.current || savingRef.current || refreshingRef.current) return
    if (hasConflictRef.current) void checkComparison(false)
    else void loadFreshEntryRef.current('silent')
  }, [refreshSignal, loadFreshEntryRef, hasConflictRef, checkComparison])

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
    if (!onCheckRemoteFreshnessRef.current || !isSignedIn || !isOnline) return
    if (loadingRef.current || savingRef.current || hasConflictRef.current || remoteUpdateAvailable) return
    const now = Date.now()
    const last = lastFreshnessCheckRef.current
    if (last && last.date === date && now - last.at < FIRST_EDIT_CHECK_COOLDOWN_MS) return
    lastFreshnessCheckRef.current = { date, at: now }
    void checkRemoteFreshness()
  }, [date, isDirty, isSignedIn, isOnline, remoteUpdateAvailable, onCheckRemoteFreshnessRef, hasConflictRef, checkRemoteFreshness])

  // Periodic lightweight metadata-only check while the entry remains open in the foreground.
  useEffect(() => {
    if (!onCheckRemoteFreshness || !isSignedIn || !isOnline || loading || loadFailed || hasConflict || remoteUpdateAvailable) return
    const capturedDate = date
    const id = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      if (loadingRef.current || savingRef.current || refreshingRef.current || hasConflictRef.current) return
      const now = Date.now()
      lastFreshnessCheckRef.current = { date: capturedDate, at: now }
      void checkRemoteFreshness()
    }, FRESHNESS_POLL_INTERVAL_MS)
    return () => window.clearInterval(id)
  }, [date, onCheckRemoteFreshness, isSignedIn, isOnline, loading, loadFailed, hasConflict, remoteUpdateAvailable, hasConflictRef, checkRemoteFreshness])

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
    keptLocalRef.current = false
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
        setStatus(t.entry.deleteFailed)
      }
      setShowDeleteModal(false)
    } finally {
      deleteTargetRef.current = null
      setDeleting(false)
    }
  }

  const handleManualAutoSave = useCallback(() => {
    setAutoSavePausedValue(false)
    void save(false)
  }, [save, setAutoSavePausedValue])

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
        if (isDirty && !loadFailed && !editorLockUnavailable) {
          if (autoSave && !hasConflict) handleManualAutoSave()
          else if (!autoSave) void handleExplicitSave()
        }
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [autoSave, editorLockUnavailable, isDirty, hasConflict, loadFailed, handleExplicitSave, handleManualAutoSave])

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
    allowEdgeSwipe: true,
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

  useEffect(() => {
    const dialog = previewDialogRef.current
    if (!dialog) return
    if (previewDate) {
      if (!dialog.open) dialog.showModal()
    } else {
      if (dialog.open) dialog.close()
    }
  }, [previewDate])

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
      if ((e as Error).name !== 'AbortError') console.error(e)
    }
  }

  const mobileRelatedDates = useMemo(() => {
    const matches = relatedDates?.filter(day => day < today && day !== date && (!knownDates || knownDates.has(day))) ?? []
    if (matches.length || !knownDates) return matches
    // A new device may have the date list before its similarity index is ready.
    return sameMonthDayInPastYears([...knownDates], date).filter(day => day < today).slice(0, 3)
  }, [relatedDates, knownDates, date, today])
  const hasText = text.trim().length > 0
  const showSuggestions = !loadFailed && !hasConflict && !isDirty
  const memoryAction = !showSuggestions ? null : !hasText
    ? (onOpenRecollection ? 'recollection' : null)
    : mobileRelatedDates.length ? 'related' : null
  const footerDates = showSuggestions && hasText ? relatedDates : undefined
  // Keep the mobile label mounted during navigation. Hide dated suggestions
  // once the loading skeleton appears.
  // Never let a tap open a suggestion from the day we just left.
  const [lastSuggestions, setLastSuggestions] = useState<{ action: typeof memoryAction; dates?: string[] } | null>(null)
  useLayoutEffect(() => {
    if (!showLoading) setLastSuggestions({ action: memoryAction, dates: footerDates })
  }, [showLoading, memoryAction, footerDates])
  const visibleAction = showLoading ? lastSuggestions?.action : memoryAction
  const visibleDates = showSkeletonNow ? undefined : showLoading ? lastSuggestions?.dates : footerDates
  const currentDraftState = draftWrite?.date === date && draftWrite.content === text
    ? draftWrite.state
    : null
  const savePhase = hasConflict ? 'conflict'
    : saving ? 'saving'
    : isOnline && status === t.entry.saveFailed && isDirty ? 'error'
    : isDirty && currentDraftState === 'failed' ? 'draft-error'
    : !isOnline && isDirty && (autoSave || pendingOfflineSave || (draftOwner !== null && currentDraftState !== null)) ? 'offline'
    : autoSave && autoSavePaused && isDirty ? 'paused'
    : isDirty && currentDraftState === 'saved' && !draftWriteFailed ? 'local'
    : isDirty ? 'waiting'
    : baseVersion !== null ? 'saved'
    : 'idle'

  const saveStatusText = savePhase === 'conflict' ? t.entry.changedElsewhere
    : savePhase === 'saving' ? t.common.savingEllipsis
    : savePhase === 'offline' && currentDraftState === 'pending' ? t.entry.offlineDraftPending
    : savePhase === 'offline' && currentDraftState === 'saved' && (autoSave || pendingOfflineSave) ? t.entry.offlineDraftSaved
    : savePhase === 'offline' && currentDraftState === 'saved' ? t.entry.offlineDraftSavedManual
    : savePhase === 'offline' ? t.entry.saveSyncPending
    : savePhase === 'error' ? t.entry.saveFailed
    : savePhase === 'draft-error' ? t.entry.offlineDraftFailed
    : savePhase === 'paused' ? t.entry.autoSavePaused
    : savePhase === 'local' ? t.entry.savedOnDevice
    : savePhase === 'waiting' ? t.entry.editing
    : savePhase === 'saved' ? (demoMode ? t.demo.saved : t.entry.driveStatus)
    : ''

  const saveStatusVisible = saveStatusText !== '' && (savePhase !== 'saved' || (demoMode && status === savedStatus))
  const statusTone = status === t.entry.failedToRefresh
    || status === t.entry.deleteFailed
    || status === t.entry.saveFailed
    || status === t.session.saveStillDraft
    || status === t.session.saveStillUnsaved ? 'error' : 'info'
  const saveAction: 'save' | 'save-now' | 'retry' | null =
    !isDirty || hasConflict || saving || loading || loadFailed || editorLockUnavailable || (!isOnline && (autoSave || pendingOfflineSave))
      ? null
      : savePhase === 'error' ? 'retry'
      : savePhase === 'paused' ? 'save-now'
      : autoSave ? null : 'save'

  // Keep the mobile meta row visible while typing in manual-save mode (avoids
  // vertical layout jumps as the Save button mounts/unmounts) and whenever a
  // save action, visible status (saving/error/offline/paused/conflict), or
  // offline indicator needs attention.
  const keepMobileMetaVisible = !autoSave || saveAction !== null || saveStatusVisible || !isOnline || status === savedStatus
  const showDriveBadge = !demoMode && !isDirty && !loading && !loadFailed && baseVersion !== null
  const showS3Badge = !isDirty && !loading && !loadFailed && baseVersion !== null && Boolean(s3Status)
  const hasSyncBadges = showDriveBadge || showS3Badge
  const statusEnterDelay = reducedMotion
    ? 0
    : savePhase === 'saving'
      ? 0.08
      : savePhase === 'error'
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
      {showHistoryModal && fileIdRef.current && isSignedIn && (
        <Suspense fallback={null}>
          <HistoryModal
            date={date}
            fileId={fileIdRef.current}
            baseVersion={baseVersion}
            text={text}
            savedText={savedText}
            isDirty={isDirty}
            autoSave={autoSave}
            showUnsavedInAutoSave={!isOnline || status === t.entry.saveFailed || autoSavePaused || hasConflict}
            readOnly={editorLockUnavailable}
            onSave={onSave}
            onRestored={(result) => {
              cancelPendingDraftWrite()
              draftMayExistRef.current = false
              clearedConflictRef.current = false
              laggingLocalBaseRef.current = false
              keptLocalRef.current = false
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
              resetS3ForVersion(date, newVersion, attemptStartedAt)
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
                onClick={() => { haptics.tap(); onGoToToday?.() }}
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
                      <button type="button" className="more-menu-item more-menu-discard" onClick={() => { setShowMoreMenu(false); handleDiscardClick() }}>
                        <DiscardIcon />
                        {t.common.discard}
                      </button>
                    )}
                    {isSignedIn && fileIdRef.current && (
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
        {visibleAction === 'related' && (
          <button type="button" className="editor-mobile-memory" disabled={showLoading} aria-label={t.entry.relatedEntries} onClick={() => setPreviewDate(mobileRelatedDates[0])}>
            <Sparkles size={14} aria-hidden="true" />
            {t.entry.relatedShort}
          </button>
        )}
        {visibleAction === 'recollection' && (
          <button type="button" className="editor-mobile-memory" disabled={showLoading} onClick={onOpenRecollection}>
            <History size={15} aria-hidden="true" />
            {t.recollection.open}
            {recollectionYearsAgo && <span>{t.recollection.hintOnThisDay(recollectionYearsAgo)}</span>}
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
              title={savePhase === 'offline' ? saveStatusText : undefined}
              role="status"
              aria-live="polite"
            >
              {saveStatusVisible ? (
                <AnimatePresence>
                  <SaveStatusSlot
                    key={savePhase}
                    savePhase={savePhase}
                    saveStatusText={saveStatusText}
                    saveAction={saveAction}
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
                isMac={isMac}
                label={saveAction === 'retry' ? t.entry.saveRetry : saveAction === 'save-now' ? t.entry.saveNow : t.entry.save}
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
                showS3Badge={showS3Badge}
                driveBadgeLabel={t.entry.driveBadge}
                driveStatus={t.entry.driveStatus}
                justSaved={justSaved}
                s3Status={s3Status}
                s3BadgeLabel={s3BadgeLabel}
                s3Retryable={s3Retryable}
                s3Retrying={s3Retrying}
                s3PollDirection={s3PollDirection}
                onS3Retry={handleS3Retry}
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
                <button className="notice-action" onClick={handleSaveAndNavigate} disabled={saving}>{t.common.save}</button>
                <button className="notice-action" onClick={onPendingNavigate}>{t.common.discard}</button>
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
      {backup && !hasConflict && !loading && !loadFailed && !isDirty && !discardedConflict && (
        <details className="conflict-comparison conflict-backup">
          <summary>{t.entry.backup} · {new Date(backup.savedAt).toLocaleString(locale)}</summary>
          <div className="conflict-comparison-grid">
            {([backup.local, backup.remote]).map((content, index) => content !== null && (
              <div key={index}>
                <strong>{index ? t.entry.backupRemote : t.entry.yourVersion}</strong>
                <pre dir="auto">{content || t.entry.emptyVersion}</pre>
                <button type="button" className="notice-action" disabled={editorLockUnavailable || saving || text === content} onClick={() => restoreBackup(content)}>{t.entry.restoreCopy}</button>
              </div>
            ))}
          </div>
          <button type="button" className="notice-action" onClick={() => void forget().catch(() => setDraftWriteFailed(true))}>{t.entry.forgetBackup}</button>
        </details>
      )}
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
            <button className="notice-action" type="button" onClick={event => void withBackup(() => loadRemote(event.detail === 0))} disabled={reviewDisabled}>{conflictRemote ? t.entry.loadLatest : t.entry.clearLocal}</button>
            {conflictMerge && (
              <button className="notice-action" type="button" onClick={event => void withBackup(() => mergeRemote(event))} disabled={reviewDisabled}>{choices.length ? t.entry.applyChoices : t.entry.mergeBoth}</button>
            )}
            <button className="notice-action" type="button" onClick={() => void withBackup(keepLocal)} disabled={saving || preserving || editorLockUnavailable}>{t.entry.keepLocal}</button>
            <button className="notice-action btn-delete" type="button" onClick={() => void withBackup(overwriteRemote)} disabled={reviewDisabled}>{t.entry.overwrite}</button>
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
            <div>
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
                  <p>{draftKeyMismatch ? t.entry.draftKeyMismatch : draftReadFailed ? t.entry.draftReadFailed : t.entry.failedToLoadHint}</p>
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
                onChange={e => {
                  if (loadFailed || editorLockUnavailable) return
                  setText(e.target.value)
                  if (status && status !== savedStatus && status !== t.entry.saveFailed && status !== t.entry.offlineSavePending) setStatus('')
                }}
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
                onBlur={e => {
                  if (e.relatedTarget instanceof HTMLElement && e.relatedTarget.classList.contains('editor-save-retry')) return
                  flushPendingAutoSave()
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
            <button type="button" className="notice-action" onClick={() => void flushLocalDraft()}>{t.entry.saveRetry}</button>
          )}
        </p>
      )}
      <div className={`editor-footer-meta${showCharCount ? '' : ' editor-footer-meta--empty'}`}>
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
                onClick={() => setPreviewDate(d)}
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
        onCancel={e => { e.preventDefault(); setPreviewDate(null) }}
        onClick={e => { if (e.target === previewDialogRef.current) setPreviewDate(null) }}
      >
        <div className="related-preview-header">
          <span className="related-preview-date">
            {previewDate && diaryDateLabel(previewDate, true, 'long', locale, false, true)}
          </span>
          <button
            className="related-preview-close"
            onClick={() => setPreviewDate(null)}
            aria-label={t.common.close}
          >×</button>
        </div>
        {previewDate && mobileRelatedDates.length > 1 && (
          <div className="related-preview-choices" role="group" aria-label={t.entry.relatedEntries}>
            {mobileRelatedDates.map(day => (
              <button key={day} type="button" className="editor-related-item" aria-pressed={day === previewDate}
                onClick={() => setPreviewDate(day)}>
                {diaryDateLabel(day, true, 'short', locale, true)}
              </button>
            ))}
          </div>
        )}
        <div className="related-preview-body">
          {previewLoading ? (
            <div className="entry-skeleton" aria-label={t.entry.loadingEntry} aria-live="polite">
              <div className="entry-skeleton-row short" />
              <div className="entry-skeleton-row" />
              <div className="entry-skeleton-row medium" />
            </div>
          ) : previewContent ? (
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
        <div className="related-preview-actions">
          <button
            className="related-preview-open"
            onClick={() => {
              if (previewDate) (onSelectRelated ?? onSelectDate)(previewDate)
              setPreviewDate(null)
            }}
          >
            {t.entry.openThisEntry}
          </button>
        </div>
      </dialog>
    </div>
    </>
  )
}
