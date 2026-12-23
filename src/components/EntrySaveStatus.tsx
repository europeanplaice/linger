import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { AnimatePresence, motion, useIsPresent } from 'motion/react'
import { Check, Folder, Monitor, Smartphone, TriangleAlert, CloudUpload } from 'lucide-react'
import type { S3EntrySyncStatus } from '../types'
import {
  resolveSaveActionIconKind,
  resolveSaveStatusIconKind,
  resolveSyncBadgeStatusIcon,
  type SyncBadgeDirection,
  type SyncBadgeStatus,
} from '../lib/saveStatusPresentation'

export const EASE_LINGER = [0.22, 0.72, 0.28, 1] as const
export const SKELETON_DELAY_MS = 90

// Keep the textarea focused (and the mobile keyboard open) when tapping a
// toolbar button, so the keyboard doesn't collapse and shift the toolbar down.
export function preventFocusSteal(e: ReactPointerEvent) {
  e.preventDefault()
}

export function SpinnerIcon() {
  return <span className="btn-saving-spinner" aria-hidden="true" />
}

function VerifiedBadge() {
  return (
    <span className="editor-save-device-verified">
      <svg viewBox="0 0 10 10" className="editor-save-device-verified-svg">
        <path d="M2.5 5L4.5 7L7.5 3" fill="none" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}

export function SavedIcon({ destination, size }: { destination: 'local' | 'drive', size: number }) {
  if (destination === 'local') return <DestinationIcon destination={destination} size={size} />
  return (
    <span className="editor-saved-drive" aria-hidden="true">
      <DestinationIcon destination={destination} size={size} />
      <VerifiedBadge />
    </span>
  )
}

function DestinationIcon({ destination, size }: { destination: 'local' | 'drive', size?: number }) {
  if (destination === 'local') {
    return <Folder size={size ?? 17} strokeWidth={1.9} aria-hidden="true" />
  }
  return (
    <svg aria-hidden="true" width={size ?? 20} height={size ?? 20} viewBox="0 0 87.3 78" style={{ flexShrink: 0 }}>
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
  status: SyncBadgeStatus | 'loading'
  holdCheck?: boolean
  title: string
  label: string
  onClick?: () => void
  busy?: boolean
  justSaved?: boolean
  direction?: SyncBadgeDirection
  conflict?: boolean
  reducedMotion?: boolean | null
  children: React.ReactNode
}

function SyncBadge({ status, holdCheck, title, label, onClick, busy, justSaved, direction, conflict, reducedMotion, children }: SyncBadgeProps) {
  const [popoverOpen, setPopoverOpen] = useState(false)
  const anchorRef = useRef<HTMLSpanElement>(null)
  const canTogglePopover = !onClick && Boolean(label)
  const artwork = status === 'loading' && holdCheck ? 'synced' : status
  const statusIconKey = artwork === 'loading' ? null : resolveSyncBadgeStatusIcon(artwork, direction, conflict)
  const iconTransition = { duration: reducedMotion ? 0 : 0.14, ease: 'easeOut' as const }
  const statusIconTransition = { duration: reducedMotion ? 0 : 0.12, ease: 'easeOut' as const }

  useEffect(() => {
    if (!popoverOpen) return
    const handlePointerDown = (e: PointerEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(e.target as Node)) {
        setPopoverOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopoverOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [popoverOpen])

  useEffect(() => {
    if (onClick) setPopoverOpen(false)
  }, [onClick])

  return (
    <span className="editor-meta-badge-anchor" ref={anchorRef}>
    <button
      type="button"
      className={`editor-meta-badge editor-meta-badge--${status}${justSaved ? ' editor-meta-badge--just-saved' : ''}${canTogglePopover ? ' editor-meta-badge--interactive' : ''}`}
      title={title}
      aria-label={label}
      aria-busy={busy || undefined}
      aria-expanded={canTogglePopover ? popoverOpen : undefined}
      onPointerDown={preventFocusSteal}
      onClick={onClick ?? (canTogglePopover ? () => setPopoverOpen(prev => !prev) : undefined)}
    >
      <span className="editor-meta-badge-icon-wrapper">
        <AnimatePresence mode="wait" initial={false}>
          {busy ? (
            <motion.span
              key="busy"
              className="editor-meta-badge-icon-slot"
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.82 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.82 }}
              transition={iconTransition}
            >
              <SpinnerIcon />
            </motion.span>
          ) : (
            <motion.span
              key="icon"
              className="editor-meta-badge-icon-slot"
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.88 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.88 }}
              transition={iconTransition}
            >
              {children}
            </motion.span>
          )}
        </AnimatePresence>
        {artwork !== 'loading' && (
          <span
            className={`editor-meta-badge-status editor-meta-badge-status--${artwork}${direction ? ` editor-meta-badge-status--${direction}` : ''}${artwork === 'unverified' && conflict ? ' editor-meta-badge-status--conflict' : ''}`}
            aria-hidden="true"
            style={status === 'loading' ? { opacity: 0, transitionDelay: `${SKELETON_DELAY_MS}ms` } : undefined}
          >
            <AnimatePresence mode="wait" initial={false}>
              {statusIconKey === 'read' || statusIconKey === 'write' ? (
                <motion.svg
                  key={statusIconKey}
                  aria-hidden="true"
                  viewBox="0 0 10 10"
                  className="editor-meta-badge-status-svg"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  transition={statusIconTransition}
                >
                  <path d={statusIconKey === 'read' ? 'M5 2v6M2.5 5.5L5 8l2.5-2.5' : 'M5 8V2M2.5 4.5L5 2l2.5 2.5'} fill="none" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </motion.svg>
              ) : statusIconKey === 'synced' ? (
                <motion.svg
                  key="synced"
                  viewBox="0 0 10 10"
                  className="editor-meta-badge-status-svg"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  transition={statusIconTransition}
                >
                  <path d="M2.5 5L4.5 7L7.5 3" fill="none" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
                </motion.svg>
              ) : statusIconKey === 'failed' ? (
                <motion.svg
                  key="failed"
                  viewBox="0 0 10 10"
                  className="editor-meta-badge-status-svg"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  transition={statusIconTransition}
                >
                  <path d="M3 3L7 7M7 3L3 7" fill="none" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round"/>
                </motion.svg>
              ) : statusIconKey === 'conflict' ? (
                <motion.svg
                  key="conflict"
                  viewBox="0 0 10 10"
                  className="editor-meta-badge-status-svg"
                  data-status-icon="conflict"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  transition={statusIconTransition}
                >
                  <path d="M5 2.4V5.5" fill="none" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round"/>
                  <circle cx="5" cy="7.55" r="0.85" fill="#ffffff"/>
                </motion.svg>
              ) : statusIconKey === 'unconfirmed' ? (
                <motion.svg
                  key="unconfirmed"
                  viewBox="0 0 10 10"
                  className="editor-meta-badge-status-svg"
                  data-status-icon="unconfirmed"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  transition={statusIconTransition}
                >
                  <path d="M3 5H7" fill="none" stroke="#ffffff" strokeWidth="1.7" strokeLinecap="round"/>
                </motion.svg>
              ) : statusIconKey === 'unverified' ? (
                <motion.svg
                  key="unverified"
                  viewBox="0 0 10 10"
                  className="editor-meta-badge-status-svg"
                  data-status-icon="unverified"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
                  transition={statusIconTransition}
                >
                  <path d="M3.6 3.55a1.5 1.5 0 0 1 2.9.45c0 .95-1.5 1.15-1.5 2.05" fill="none" stroke="#ffffff" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round"/>
                  <circle cx="5" cy="7.65" r="0.75" fill="#ffffff"/>
                </motion.svg>
              ) : null}
            </AnimatePresence>
          </span>
        )}
      </span>
    </button>
    <AnimatePresence>
      {canTogglePopover && popoverOpen && (
        <motion.div
          className="editor-meta-badge-popover"
          role="status"
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -2, scale: 0.96 }}
          transition={{ duration: reducedMotion ? 0.06 : 0.14, ease: EASE_LINGER }}
        >
          {label}
        </motion.div>
      )}
    </AnimatePresence>
    </span>
  )
}


interface SyncBadgesSlotProps {
  showDriveBadge: boolean
  holdDriveCheck?: boolean
  showLocalBadge?: boolean
  showS3Badge: boolean
  driveBadgeLabel: string
  driveStatus: string
  driveBadgeStatus?: 'loading' | 'synced' | 'pending' | 'failed'
  driveBadgeDirection?: 'write'
  onDriveRetry?: () => void
  localBadgeLabel?: string
  localStatus?: string
  justSaved: boolean
  s3Status: Exclude<S3EntrySyncStatus, 'disabled'> | null
  s3Conflict?: boolean
  s3BadgeLabel: string
  s3Retryable: boolean
  s3Retrying: boolean
  s3PollDirection: 'read' | 'write'
  onS3Retry: () => void
  reducedMotion: boolean | null
  syncEnterDelay: number
}

export function SyncBadgesSlot({
  showDriveBadge,
  holdDriveCheck,
  showLocalBadge = false,
  showS3Badge,
  driveBadgeLabel,
  driveStatus,
  driveBadgeStatus = 'synced',
  driveBadgeDirection,
  onDriveRetry,
  localBadgeLabel = '',
  localStatus = '',
  justSaved,
  s3Status,
  s3Conflict,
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
      <AnimatePresence>
        {showDriveBadge && (
          <motion.span
            key="drive"
            className="editor-meta-drive-slot"
            {...fade}
          >
            <SyncBadge
              status={driveBadgeStatus}
              holdCheck={holdDriveCheck}
              title={driveBadgeLabel}
              label={driveBadgeLabel}
              onClick={driveBadgeStatus === 'failed' ? onDriveRetry : undefined}
              direction={driveBadgeStatus === 'pending' ? driveBadgeDirection : undefined}
              justSaved={justSaved && driveBadgeStatus === 'synced'}
              reducedMotion={reducedMotion}
            >
              <DestinationIcon destination="drive" />
            </SyncBadge>
            <AnimatePresence initial={false} key={driveBadgeStatus === 'loading' ? 'loading' : 'label'}>
              {driveBadgeStatus === 'synced' && driveStatus && (
                <motion.span
                  key="drive-status"
                  className="editor-drive-status"
                  aria-hidden="true"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, width: 0 }}
                  animate={reducedMotion ? { opacity: 1 } : { opacity: 1, width: 'auto' }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, width: 0 }}
                  transition={{ duration: reducedMotion ? 0.06 : 0.18, ease: EASE_LINGER }}
                >
                  {driveStatus}
                </motion.span>
              )}
            </AnimatePresence>
          </motion.span>
        )}
        {showLocalBadge && (
          <motion.span
            key="local"
            className="editor-meta-drive-slot"
            {...fade}
          >
            <SyncBadge
              status="synced"
              title={localBadgeLabel}
              label={localBadgeLabel}
              justSaved={justSaved}
              reducedMotion={reducedMotion}
            >
              <DestinationIcon destination="local" />
            </SyncBadge>
            <AnimatePresence initial={false}>
              {localStatus && (
                <motion.span
                  key="local-status"
                  className="editor-drive-status"
                  aria-hidden="true"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, width: 0 }}
                  animate={reducedMotion ? { opacity: 1 } : { opacity: 1, width: 'auto' }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, width: 0 }}
                  transition={{ duration: reducedMotion ? 0.06 : 0.18, ease: EASE_LINGER }}
                >
                  {localStatus}
                </motion.span>
              )}
            </AnimatePresence>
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
              conflict={s3Conflict}
              title={s3BadgeLabel}
              label={s3BadgeLabel}
              onClick={s3Retryable && !s3Retrying ? onS3Retry : undefined}
              busy={s3Retrying}
              direction={s3Status === 'backfilling' ? 'write' : s3Status === 'pending' ? s3PollDirection : undefined}
              reducedMotion={reducedMotion}
            >
              <S3BadgeIcon />
            </SyncBadge>
          </motion.span>
        )}
      </AnimatePresence>
    </div>
  )
}

interface SaveActionSlotProps {
  saveAction: 'save' | 'save-now' | 'retry'
  autoSave: boolean
  localMode?: boolean
  isMac: boolean
  label: string
  saveTooltip?: string
  onAction: () => void
  reducedMotion: boolean | null
  enterDelay: number
}

export function SaveActionSlot({
  saveAction,
  autoSave,
  localMode = false,
  isMac,
  label,
  saveTooltip,
  onAction,
  reducedMotion,
  enterDelay,
}: SaveActionSlotProps) {
  const isPresent = useIsPresent()
  const shortcut = isMac ? '⌘S' : 'Ctrl+S'
  const actionIconKind = resolveSaveActionIconKind(saveAction, localMode)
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
        title={saveAction === 'retry' ? undefined : saveAction === 'save' && saveTooltip ? `${saveTooltip} (${shortcut})` : shortcut}
        initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={reducedMotion
          ? { opacity: 0, transition: { duration: 0.08 } }
          : { opacity: 0, y: -2, scale: 0.94, transition: { duration: 0.11, ease: 'easeOut' } }}
        whileTap={reducedMotion ? undefined : { scale: 0.96 }}
        transition={{ duration: 0.2, ease: EASE_LINGER, delay: enterDelay }}
      >
        {actionIconKind === 'folder' && <Folder className="btn-icon" aria-hidden="true" size={13} strokeWidth={2} />}
        {actionIconKind === 'cloud' && <CloudUpload className="btn-icon" aria-hidden="true" size={13} strokeWidth={2} />}
        {label}
      </motion.button>
    </span>
  )
}

export function DeviceSavedIcon({ size = 15 }: { size?: number }) {
  return (
    <span className="editor-save-device" aria-hidden="true">
      <Monitor className="editor-save-device-icon editor-save-device-icon--desktop" size={size} strokeWidth={2} aria-hidden="true" />
      <Smartphone className="editor-save-device-icon editor-save-device-icon--mobile" size={size} strokeWidth={2} aria-hidden="true" />
      <VerifiedBadge />
    </span>
  )
}

interface SaveStatusSlotProps {
  savePhase: string
  saveStatusText: string
  saveAction: string | null
  savedDestination?: 'local' | 'drive'
  offlineSaved?: boolean
  reducedMotion: boolean | null
  enterDelay: number
}

export const LOCAL_STATUS_LABEL_VISIBLE_MS = 2500

export function SaveStatusSlot({
  savePhase,
  saveStatusText,
  saveAction,
  savedDestination,
  offlineSaved = false,
  reducedMotion,
  enterDelay,
}: SaveStatusSlotProps) {
  const isPresent = useIsPresent()
  const slotRef = useRef<HTMLSpanElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [autoCollapsed, setAutoCollapsed] = useState(false)
  const isDeviceOnly = savePhase === 'local' || offlineSaved
  const canShowIconOnly = savePhase === 'waiting' || isDeviceOnly || savePhase === 'saving' || savePhase === 'saved'
  const canAutoCollapse = savePhase === 'local' && isPresent
  const isLabelCollapsed = canAutoCollapse && autoCollapsed && !expanded

  useEffect(() => {
    setExpanded(false)
  }, [savePhase, saveStatusText, isPresent])

  useEffect(() => {
    setAutoCollapsed(false)
    if (!canAutoCollapse) return
    const timer = window.setTimeout(() => {
      setAutoCollapsed(true)
    }, LOCAL_STATUS_LABEL_VISIBLE_MS)
    return () => window.clearTimeout(timer)
  }, [canAutoCollapse, saveStatusText])

  useEffect(() => {
    if (!expanded) return
    const handlePointerDown = (e: PointerEvent) => {
      if (slotRef.current && !slotRef.current.contains(e.target as Node)) {
        setExpanded(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [expanded])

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
  }, [isPresent, saveAction, saveStatusText, expanded, isLabelCollapsed])

  const innerProps = {
    className: 'editor-save-status-inner',
    initial: reducedMotion ? { opacity: 0 } : { opacity: 0, y: 4 },
    animate: { opacity: 1, y: 0 },
    exit: reducedMotion
      ? { opacity: 0, transition: { duration: 0.08 } }
      : { opacity: 0, y: -2, transition: { duration: 0.095, ease: 'easeOut' as const } },
    transition: { duration: 0.2, ease: EASE_LINGER, delay: enterDelay },
  }

  const iconKind = resolveSaveStatusIconKind(savePhase, offlineSaved)
  const inPhaseTransition = { duration: reducedMotion ? 0 : 0.12, ease: 'easeOut' as const }

  const innerContent = (
    <>
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={iconKind}
          className="editor-save-status-icon-slot"
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
          transition={inPhaseTransition}
        >
          {iconKind === 'saving' ? (
            <span className="editor-save-spinner" aria-hidden="true" />
          ) : iconKind === 'device' ? (
            <DeviceSavedIcon />
          ) : iconKind === 'saved' && savedDestination ? (
            <SavedIcon destination={savedDestination} size={15} />
          ) : iconKind === 'saved' ? (
            <Check className="editor-save-check" size={15} strokeWidth={2.4} aria-hidden="true" />
          ) : iconKind === 'error' ? (
            <TriangleAlert size={15} aria-hidden="true" />
          ) : (
            <span className={`editor-state-dot editor-save-dot--${savePhase}`} aria-hidden="true" />
          )}
        </motion.span>
      </AnimatePresence>
      <span className={canShowIconOnly ? 'editor-save-summary' : undefined}>
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={saveStatusText}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={inPhaseTransition}
          >
            {saveStatusText}
          </motion.span>
        </AnimatePresence>
      </span>
    </>
  )

  return (
    <span
      ref={slotRef}
      className={`editor-save-status-slot editor-save-status-slot--${savePhase}${!isPresent ? ' editor-save-status-slot--exiting' : ''}`}
      data-phase={savePhase}
      data-collapsed={isLabelCollapsed || undefined}
      data-expanded={expanded || undefined}
      aria-hidden={!isPresent || undefined}
    >
      {canShowIconOnly ? (
        <motion.button
          type="button"
          aria-expanded={expanded}
          onPointerDown={preventFocusSteal}
          onClick={() => setExpanded(prev => !prev)}
          {...innerProps}
        >
          {innerContent}
        </motion.button>
      ) : (
        <motion.span {...innerProps}>
          {innerContent}
        </motion.span>
      )}
    </span>
  )
}
