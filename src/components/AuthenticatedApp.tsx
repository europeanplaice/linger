import { canLeaveDiary } from '../lib/entryWrites'
import { shouldWarnBeforeUnload } from '../lib/localFirstSave'
import { logClientError } from '../lib/clientLog'
import { useDiaryWriteRecovery } from '../hooks/useDiaryWriteRecovery'
import { useState, useCallback, useEffect, useRef, useMemo, Suspense } from 'react'
import { AnimatePresence, MotionConfig, motion } from 'motion/react'
import type { useAuth } from '../hooks/useAuth'
import { useDiary, type DiarySaveOptions } from '../hooks/useDiary'
import { useDiaryFolderSharing } from '../hooks/useDiaryFolderSharing'
import { clearCache, hasLegacyCache, recoverLegacyCache } from '../lib/secureCache'
import { getAllDrafts, getDraft } from '../lib/draftStorage'
import { accountIdentity, announceAccount, getAccountSnapshot, invalidateAccount } from '../lib/accountSession'
import { LocalStorageAdapter } from '../lib/storageAdapter'
import { SyncQueueManager } from '../lib/syncQueue'
import type { useTheme } from '../hooks/useTheme'
import type { useAccentColor } from '../hooks/useAccentColor'
import type { useFont } from '../hooks/useFont'
import type { useFontSize } from '../hooks/useFontSize'
import { useDrivePreferences } from '../hooks/useDrivePreferences'
import { useHolidayCountry } from '../hooks/useHolidayCountry'
import { readStoredAutoSave } from '../hooks/useAutoSave'
import { useOnline } from '../hooks/useOnline'
import { useTabSync } from '../hooks/useTabSync'
import { broadcastMessage } from '../utils/tabSync'
import { useEditingPresence } from '../hooks/useEditingPresence'
import { useDiarySocket } from '../hooks/useDiarySocket'
import { useLatestRef } from '../hooks/useEvent'
import { useS3Backfill } from '../hooks/useS3Backfill'
import { isMobileLayout, useMobileSidebar } from '../hooks/useMobileSidebar'
import { Keyboard } from 'lucide-react'
import { RememberDevicePrompt } from './RememberDevicePrompt'
import { DeviceUnlockNotice } from './DeviceUnlockNotice'
import { PasskeySettings } from './PasskeySettings'
import { SessionExpiredModal } from './SessionExpiredModal'
import type { AccountSwitchAvailability } from './SessionExpiredModal'
import { CalendarView } from './CalendarView'
import { SidebarShell } from './SidebarShell'
import { EntryEditor } from './EntryEditor'
import type { ReauthSaveFailure } from './EntryEditor'
import { RecollectionDialog } from './RecollectionDialog'
import { SearchBar } from './SearchBar'
import type { SearchBarHandle } from './SearchBar'
import { SettingsModal, RecollectionJourney, KeyboardShortcutsModal, loadRecollectionJourney } from './lazy'
import { AppIcon } from './AppIcon'
import { dateFromHash, initialDiaryDate, todayYmd, shiftDate, findAdjacentEntryDate, ymd } from '../utils/date'
import { selectRecollections } from '../utils/recollectionDates'
import { recollectionHint } from '../utils/recollectionHint'
import { weightedOrder } from '../utils/serendipityWeights'
import { loadSeen } from '../utils/serendipitySeen'
import { receiveSharedText } from '../utils/share'
import { TokenExpiredError, clearCachedFolderId, migrateExtensions } from '../api/driveEntries'
import { hasPendingMilestones, useMilestones } from '../hooks/useMilestones'
import { useTfIdfSearch } from '../hooks/useTfIdfSearch'
import type { BulkOperation, DiarySocketClientMessage, LoadedDiaryEntry } from '../types'
import { useI18n } from '../i18n'

const FOCUS_REFRESH_MIN_MS = 1000
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

export interface AuthenticatedAppProps {
  auth: ReturnType<typeof useAuth>
  theme: ReturnType<typeof useTheme>
  accent: ReturnType<typeof useAccentColor>
  font: ReturnType<typeof useFont>
  fontSizeControl: ReturnType<typeof useFontSize>
  editorDirty: boolean
  onEditorDirtyChange: (dirty: boolean) => void
}

export function AuthenticatedApp({
  auth,
  theme,
  accent,
  font,
  fontSizeControl,
  editorDirty,
  onEditorDirtyChange,
}: AuthenticatedAppProps) {
  const { t, language, setLanguage, writing } = useI18n()
  const {
    status,
    tokenExpired,
    expiryRecovering,
    startupPreview,
    dismissStartupPreview,
    email,
    googleSub,
    googleClientId,
    authError,
    signingIn,
    signOut,
    handleExpired,
    retryAfterExpired,
    vaultBusy, vaultError, vaultUserId, addPasskey,
    vaultPhase, googleConnection, retryGoogleConnection, rememberDeviceRetry, dismissRememberDevice,
  } = auth
  const { mode: themeMode, setMode: setThemeMode, effectiveTheme } = theme
  const { accent: accentColor, setAccent } = accent
  const { mode: fontMode, setMode: setFontMode } = font
  const { fontSize, setFontSize } = fontSizeControl
  const { country: holidayCountry, setCountry: setHolidayCountry } = useHolidayCountry()
  const { milestones, recoveryReady: milestonesRecoveryReady, storageError: milestonesError, syncError: milestonesSyncError, legacyAvailable: legacyMilestones, recoverLegacy: recoverLegacyMilestones, waitForLocalChanges: waitForMilestoneChanges, refresh: refreshMilestones, add: addMilestone, update: updateMilestone, remove: removeMilestone, toggleBadge: toggleMilestoneBadge } = useMilestones(status, handleExpired, email)
  const [legacyMirror, setLegacyMirror] = useState(false)
  const [legacyCache, setLegacyCache] = useState(false)
  const [legacyQueue, setLegacyQueue] = useState(false)
  const [legacyRecoveryError, setLegacyRecoveryError] = useState(false)
  useEffect(() => {
    let active = true
    if (status !== 'signedIn') { setLegacyCache(false); setLegacyMirror(false); setLegacyQueue(false); setLegacyRecoveryError(false); return }
    try {
      setLegacyMirror(Object.keys(localStorage).some(key => key.startsWith('linger_local_entry_')))
      setLegacyQueue(localStorage.getItem('linger_pending_sync_queue') !== null)
    } catch { setLegacyRecoveryError(true) }
    if (email) void hasLegacyCache().then(available => { if (active) setLegacyCache(available) }).catch(() => { if (active) setLegacyRecoveryError(true) })
    return () => { active = false }
  }, [status, email])
  const recoverOldCache = useCallback(async () => {
    try { await recoverLegacyCache(); setLegacyCache(false); setLegacyRecoveryError(false) }
    catch { setLegacyRecoveryError(true) }
  }, [])
  const recoverLegacyMirror = useCallback(async () => {
    try { await new LocalStorageAdapter().recoverLegacy(); setLegacyMirror(false); setLegacyRecoveryError(false) }
    catch { setLegacyRecoveryError(true) }
  }, [])
  const recoverLegacyQueue = useCallback(async () => {
    try { await new SyncQueueManager(email ?? undefined).recoverLegacy(); setLegacyQueue(false); setLegacyRecoveryError(false); window.dispatchEvent(new Event('online')) }
    catch { setLegacyRecoveryError(true) }
  }, [email])
  const [folderRevision, setFolderRevision] = useState(0)
  const [folderRequest, setFolderRequest] = useState<Promise<void> | null>(null)
  const tfIdf = useTfIdfSearch(status === 'signedIn' ? email : null, folderRevision)
  const isOnline = useOnline()
  const previewParams = new URLSearchParams(window.location.search).getAll('preview')
  const forceEmptyState = previewParams.includes('empty-state')
  const [selectedDate, setSelectedDate] = useState(initialDiaryDate)
  const { sidebarOpen, exitPromptOpen, dismissExitPrompt, openSidebar, closeSidebar, navigateDateUrl } = useMobileSidebar(selectedDate)
  const diaryContextKey = JSON.stringify([status, googleSub, email, folderRevision, !!folderRequest])
  const [searchReturnContext, setSearchReturnContext] = useState<string | null>(null)

  useEffect(() => {
    const url = new URL(window.location.href)
    const shortcut = url.searchParams.get('shortcut')
    if (!shortcut && !['title', 'text', 'url'].some(key => url.searchParams.has(key))) return

    if (shortcut === 'search') {
      pendingShortcutSearchRef.current = true
    } else if (shortcut === 'today') {
      const today = todayYmd()
      setSelectedDate(today)
      selectedDateRef.current = today
    }

    for (const key of ['shortcut', 'title', 'text', 'url']) {
      url.searchParams.delete(key)
    }
    history.replaceState(history.state, '', url.pathname + url.search + url.hash)
  }, [])

  useEffect(() => {
    const request = pendingShareRequest.current ??= receiveSharedText()
    if (!request) return
    let alive = true
    void request.then(text => {
      if (!alive || pendingShareRequest.current !== request) return
      pendingShareRequest.current = undefined
      setPendingSharedText(text ?? false)
    })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (status !== 'signedIn' || tokenExpired || !pendingShortcutSearchRef.current) return
    pendingShortcutSearchRef.current = false
    if (isMobileLayout()) openSidebar()
    requestAnimationFrame(() => searchBarRef.current?.focus())
  }, [status, tokenExpired, openSidebar])
  const [autoSave, setAutoSave] = useState(readStoredAutoSave)
  const [pendingDate, setPendingDate] = useState<string | null>(null)
  const pendingRelatedFromRef = useRef<string | null>(null)
  const [accountSwitch, setAccountSwitch] = useState<AccountSwitchAvailability>('checking')
  const reauthAccountSubRef = useRef<string | null>(null)
  const [reauthSaveResult, setReauthSaveResult] = useState<LoadedDiaryEntry | null>(null)
  const [reauthSaveFailure, setReauthSaveFailure] = useState<ReauthSaveFailure | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsS3Focus, setSettingsS3Focus] = useState(false)
  const [recollectionOpen, setRecollectionOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [serendipityPrefetch, setSerendipityPrefetch] = useState<[string, string] | [string] | []>([])
  const [entryRefreshSignal, setEntryRefreshSignal] = useState(0)
  const [pendingSharedText, setPendingSharedText] = useState<string | null | false>(null)
  const pendingShareRequest = useRef<Promise<string | null> | undefined>(undefined)
  const pendingShortcutSearchRef = useRef(false)
  const searchBarRef = useRef<SearchBarHandle>(null)
  const [editorBgSaving, setEditorBgSaving] = useState(false)
  const [bgSaveAlert, setBgSaveAlert] = useState<{ date: string; kind: 'conflict' | 'error' } | null>(null)
  const selectedDateRef = useRef(selectedDate)
  const editorDirtyRef = useRef(editorDirty)
  const lastFocusRefreshRef = useRef(0)

  useEffect(() => {
    if (bgSaveAlert?.date === selectedDate) setBgSaveAlert(null)
  }, [bgSaveAlert, selectedDate])

  useEffect(() => {
    setBgSaveAlert(null)
    setEditorBgSaving(false)
  }, [googleSub, email])

  useEffect(() => {
    if (startupPreview && selectedDate !== startupPreview.date) dismissStartupPreview()
  }, [startupPreview, selectedDate, dismissStartupPreview])

  useEffect(() => {
    selectedDateRef.current = selectedDate
  }, [selectedDate])

  useEffect(() => {
    editorDirtyRef.current = editorDirty
  }, [editorDirty])

  const isSignedIn = status === 'signedIn'
  const [tabId] = useState(() => crypto.randomUUID())
  const [socketConnected, setSocketConnected] = useState(false)
  const socketConnectedRef = useLatestRef(socketConnected)
  const [editingPresenceDates, setEditingPresenceDates] = useState<string[]>([])
  const siblingEditingByTabRef = useRef<Map<string, { date: string; expires: number }>>(new Map())
  const [tabEditingDates, setTabEditingDates] = useState<string[]>([])
  const [connectedSessionsCount, setConnectedSessionsCount] = useState<number | null>(null)
  const [passkeyRefreshSignal, setPasskeyRefreshSignal] = useState(0)
  const [remoteBulkOperation, setRemoteBulkOperation] = useState<'import' | 'migrate' | null>(null)
  const remoteBulkOperations = useRef(new Map<string, BulkOperation['kind']>())
  const localImport = useRef<{ operationId: string; account: ReturnType<typeof getAccountSnapshot> } | null>(null)
  const [socketToast, setSocketToast] = useState<{ message: string; actionLabel?: string; onAction?: () => void } | null>(null)
  const sendSocketRef = useRef<(msg: DiarySocketClientMessage) => void>(() => {})
  const selectDateRef = useRef<(d: string) => void>(() => {})

  const s3Backfill = useS3Backfill(isSignedIn, handleExpired, tokenExpired, socketConnected)
  const [initialLoadComplete, setInitialLoadComplete] = useState(false)
  const { change: changePreference, refresh: refreshPreferences, failed: preferencesFailed } = useDrivePreferences(
    isSignedIn ? accountIdentity({ googleSub, email }) : null,
    initialLoadComplete && isOnline && !tokenExpired && !folderRequest,
    { theme: themeMode, accent: accentColor, font: fontMode, fontSize, writingLanguage: writing.preference },
    prefs => {
      if (prefs.theme && prefs.theme !== themeMode) setThemeMode(prefs.theme)
      if (prefs.accent && prefs.accent !== accentColor) setAccent(prefs.accent)
      if (prefs.font && prefs.font !== fontMode) setFontMode(prefs.font)
      if (prefs.fontSize && prefs.fontSize !== fontSize) setFontSize(prefs.fontSize)
      if (prefs.writingLanguage && prefs.writingLanguage !== writing.preference) writing.setLanguage(prefs.writingLanguage)
      if (prefs.language && (prefs.language !== language || localStorage.getItem('linger_language') !== prefs.language)) setLanguage(prefs.language)
      if (prefs.holidayCountry && (prefs.holidayCountry !== holidayCountry || localStorage.getItem('linger_holiday_country') !== prefs.holidayCountry)) setHolidayCountry(prefs.holidayCountry)
    },
    () => sendSocketRef.current({ type: 'PREFERENCES_UPDATED' }),
  )
  const folderSharing = useDiaryFolderSharing(
    isSignedIn && !tokenExpired && initialLoadComplete ? vaultUserId : null,
    {
      socketConnected,
      onSharingDetected: useCallback((sharing) => {
        sendSocketRef.current({ type: 'FOLDER_SHARING_REPORT', sharing })
      }, []),
    },
  )
  const loadingSeenRef = useRef(false)

  const recovery = useDiaryWriteRecovery(
    isSignedIn && !tokenExpired ? vaultUserId : null, socketConnected, (): void => refreshDiary(), handleExpired,
  )
  const diary = useDiary(status, email, handleExpired, useCallback((dates: string[]) => {
    if (selectedDateRef.current && dates.includes(selectedDateRef.current)) {
      setEntryRefreshSignal(v => v + 1)
    }
  }, []), selectedDate, googleSub, tabEditingDates, s3Backfill.backupEnabled, recovery.report)

  const hasBackgroundSaves = diary.savingCount > 0 || editorBgSaving
  const hasBackgroundSavesRef = useLatestRef(hasBackgroundSaves)

  useEffect(() => {
    if (!isSignedIn) {
      setEditorBgSaving(false)
      if (!tokenExpired) setBgSaveAlert(null)
    }
  }, [isSignedIn, tokenExpired])

  useEffect(() => {
    if (!tokenExpired) {
      setAccountSwitch('checking')
      return
    }
    if (editorDirty || hasBackgroundSaves) {
      setAccountSwitch('blocked')
      return
    }
    let cancelled = false
    setAccountSwitch('checking')
    getAllDrafts(email ?? undefined).then(drafts => {
      if (!cancelled) setAccountSwitch(drafts.length === 0 ? 'available' : 'blocked')
    }).catch(() => {
      if (!cancelled) setAccountSwitch('unavailable')
    })
    return () => { cancelled = true }
  }, [tokenExpired, email, editorDirty, hasBackgroundSaves])

  const refreshTabPresence = useCallback(() => {
    const now = Date.now()
    const dates = new Set<string>()
    for (const [id, presence] of siblingEditingByTabRef.current) {
      if (presence.expires <= now) siblingEditingByTabRef.current.delete(id)
      else dates.add(presence.date)
    }
    const next = [...dates].sort()
    setTabEditingDates(prev => prev.length === next.length && prev.every((v, i) => v === next[i]) ? prev : next)
  }, [])

  useEffect(() => {
    if (!tabEditingDates.length) return
    const timer = setInterval(refreshTabPresence, 30_000)
    return () => clearInterval(timer)
  }, [tabEditingDates.length, refreshTabPresence])

  useTabSync(useCallback((event) => {
    if (event.type === 'DIARY_UPDATED' || event.type === 'DIARY_REMOVED') {
      if (remoteBulkOperations.current.size) return
      diary.refreshSocketEntries(event.date)
        .then(() => {
          if (selectedDateRef.current === event.date) setEntryRefreshSignal(v => v + 1)
        })
        .catch(() => {})
    } else if (event.type === 'EDITING_STATE') {
      if (event.tabId === tabId) return
      if (event.date) siblingEditingByTabRef.current.set(event.tabId, { date: event.date, expires: Date.now() + 120_000 })
      else siblingEditingByTabRef.current.delete(event.tabId)
      refreshTabPresence()
    } else if (event.type === 'MILESTONES_UPDATED') {
      void refreshMilestones('tab')
    }
  }, [diary.refreshSocketEntries, refreshMilestones, tabId, refreshTabPresence]))

  const refreshDiary = useCallback(() => {
    void diary.refreshSocketEntries()
      .then(() => setEntryRefreshSignal(v => v + 1))
      .catch(() => {})
  }, [diary.refreshSocketEntries])

  const socket = useDiarySocket(isSignedIn && !tokenExpired && initialLoadComplete ? vaultUserId : null, useCallback((event) => {
    if (event.type === 'DIARY_UPDATED' || event.type === 'DIARY_REMOVED') {
      if (event.type === 'DIARY_UPDATED' && event.source === 'share') {
        const sharedDate = event.date
        setSocketToast({
          message: t.app.shareAppendedToast(sharedDate),
          actionLabel: t.app.shareAppendedOpen,
          onAction: () => {
            selectDateRef.current(sharedDate)
            setSocketToast(null)
          },
        })
      }
      if (remoteBulkOperations.current.size) return
      diary.refreshSocketEntries(event.date)
        .then(() => {
          if (selectedDateRef.current === event.date) setEntryRefreshSignal(v => v + 1)
        })
        .catch(() => {})
    } else if (event.type === 'MILESTONES_UPDATED') {
      void refreshMilestones()
    } else if (event.type === 'S3_STATUS_UPDATED') {
      if (!remoteBulkOperations.current.size && selectedDateRef.current === event.date) {
        setEntryRefreshSignal(v => v + 1)
      }
    } else if (event.type === 'S3_BACKFILL_PROGRESS') {
      s3Backfill.applySocketProgress(event.progress, event.lastSyncError, event.lastSyncErrorAt)
    } else if (event.type === 'PREFERENCES_UPDATED') {
      refreshPreferences()
    } else if (event.type === 'S3_SETTINGS_UPDATED') {
      s3Backfill.refreshSettings()
    } else if (event.type === 'PASSKEYS_UPDATED') {
      setPasskeyRefreshSignal(v => v + 1)
      if (event.action === 'added') setSocketToast({ message: t.app.passkeyAddedToast })
      else if (event.action === 'deleted') setSocketToast({ message: t.app.passkeyDeletedToast })
    } else if (event.type === 'FOLDER_CHANGED') {
      clearCachedFolderId()
      setSocketToast({ message: t.app.folderChangedToast })
      const refresh = diary.refreshSocketEntries(undefined, true)
      setFolderRequest(refresh)
      setSearchReturnContext(null)
      void refresh.then(() => {
        setFolderRevision(v => v + 1)
        setEntryRefreshSignal(v => v + 1)
      }).catch(() => {}).finally(() => {
        setFolderRequest(current => current === refresh ? null : current)
      })
      void refreshMilestones()
      s3Backfill.refreshSettings()
      folderSharing.recheck()
    } else if (event.type === 'FOLDER_SHARING_UPDATED') {
      folderSharing.applyRemoteSharing(event.sharing)
    } else if (event.type === 'BULK_OPERATIONS_ACTIVE') {
      remoteBulkOperations.current = new Map(event.operations.map(({ operationId, kind }) => [operationId, kind]))
      setRemoteBulkOperation(event.operations[0]?.kind ?? null)
      if (!event.operations.length) refreshDiary()
    } else if (event.type === 'BULK_OPERATION_STARTED') {
      remoteBulkOperations.current.set(event.operationId, event.kind)
      setRemoteBulkOperation(event.kind)
    } else if (event.type === 'BULK_OPERATION_FINISHED') {
      if (!remoteBulkOperations.current.delete(event.operationId)) return
      const remaining = remoteBulkOperations.current.values().next().value ?? null
      setRemoteBulkOperation(remaining)
      if (!remaining) refreshDiary()
    } else if (event.type === 'EDITING_PRESENCE') {
      setEditingPresenceDates(event.dates)
    } else if (event.type === 'CONNECTED_SESSIONS') {
      setConnectedSessionsCount(event.count)
    } else if (event.type === 'SESSION_REVOKED') {
      invalidateAccount()
    }
  }, [diary.refreshSocketEntries, refreshDiary, refreshMilestones, refreshPreferences, s3Backfill.applySocketProgress, s3Backfill.refreshSettings, folderSharing.applyRemoteSharing, folderSharing.recheck, t.app]), useCallback(() => {
    const interruptedImport = localImport.current
    if (interruptedImport && interruptedImport.account === getAccountSnapshot()) {
      sendSocketRef.current({ type: 'BULK_STATE', operationId: interruptedImport.operationId, kind: 'import', state: 'started' })
    }
    setPasskeyRefreshSignal(v => v + 1)
    s3Backfill.refreshSettings()
    void refreshMilestones()
    refreshPreferences()
  }, [refreshMilestones, refreshPreferences, s3Backfill.refreshSettings]))

  useEffect(() => {
    sendSocketRef.current = socket.send
  }, [socket.send])

  useEffect(() => {
    setSocketConnected(socket.connected)
    if (!socket.connected) {
      setEditingPresenceDates([])
      setConnectedSessionsCount(null)
      remoteBulkOperations.current.clear()
      setRemoteBulkOperation(null)
    }
  }, [socket.connected])

  useEditingPresence(socket.connected, socket.send, editorDirty, selectedDate)

  useEffect(() => {
    if (!isSignedIn || tokenExpired) return
    const activeDate = editorDirty ? selectedDate : null
    const publish = () => broadcastMessage({ type: 'EDITING_STATE', tabId, date: activeDate })
    publish()
    if (!activeDate) return
    const timer = setInterval(publish, 45_000)
    const clear = () => broadcastMessage({ type: 'EDITING_STATE', tabId, date: null })
    window.addEventListener('pagehide', clear)
    return () => {
      clearInterval(timer)
      window.removeEventListener('pagehide', clear)
      clear()
    }
  }, [isSignedIn, tokenExpired, tabId, editorDirty, selectedDate])

  // The per-date Web Lock (`linger-editing:<email>:<date>`) is owned by
  // EntryEditor for as long as it shows the entry, so only one tab can edit
  // a date at a time. useDiary still probes the same lock name to skip draft
  // replay for dates open in a sibling tab.

  useEffect(() => {
    if (!socketToast || remoteBulkOperation) return
    const timer = setTimeout(() => setSocketToast(null), 6_000)
    return () => clearTimeout(timer)
  }, [socketToast, remoteBulkOperation])

  useEffect(() => {
    if (!isSignedIn) {
      setInitialLoadComplete(false)
      loadingSeenRef.current = false
      lastFocusRefreshRef.current = 0
      siblingEditingByTabRef.current.clear()
      setTabEditingDates([])
    }
  }, [isSignedIn])

  useEffect(() => {
    if (isSignedIn && diary.loading) {
      loadingSeenRef.current = true
    }
  }, [isSignedIn, diary.loading])

  useEffect(() => {
    if (isSignedIn && !diary.loading && loadingSeenRef.current && !initialLoadComplete) {
      setInitialLoadComplete(true)
    }
  }, [isSignedIn, diary.loading, initialLoadComplete])

  const migrationAttemptedRef = useRef(false)

  const diaryDatesRef = useRef(diary.dates)
  useEffect(() => { diaryDatesRef.current = diary.dates }, [diary.dates])

  const handleGetContent = useCallback(async (
    date: string,
    options?: { forceNetwork?: boolean; background?: boolean },
  ) => {
    const result = await diary.getContent(date, options)
    // Only rebuild the index if this entry isn't indexed yet (first load from Drive).
    // Saves rebuild cost on every getContent call for already-indexed entries.
    if (result?.entry.content && !tfIdf.hasEntry(date)) {
      tfIdf.updateEntry(date, result.entry.content)
    }
    return result
  }, [diary.getContent, tfIdf.updateEntry, tfIdf.hasEntry])

  const diaryGetContentRef = useRef(handleGetContent)
  useEffect(() => { diaryGetContentRef.current = handleGetContent }, [handleGetContent])

  // One-time migration of legacy `.md` diary files to `.txt`. Runs once per
  // device when any `.md` entry is detected; renamed files are picked up by the
  // next incremental Drive sync.
  useEffect(() => {
    if (!isSignedIn || !initialLoadComplete) return
    if (migrationAttemptedRef.current) return
    if (localStorage.getItem('linger_ext_migrated') === 'true') return
    if (!diary.hasLegacyMdFiles) return

    migrationAttemptedRef.current = true
    migrateExtensions({
      onBulkState: (state, operationId, count) => {
        sendSocketRef.current({ type: 'BULK_STATE', operationId, kind: 'migrate', state, ...(count !== undefined ? { count } : {}) })
      },
    })
      .then(({ migrated, s3Resyncing }) => {
        localStorage.setItem('linger_ext_migrated', 'true')
        if (migrated > 0 && !socketConnectedRef.current) refreshDiary()
        // The rename bumped Drive's version on each migrated file, so the server
        // kicked off a re-mirror of them to S3 (see migrate.ts) — start the backfill
        // polling loop so a re-mirror spanning more than one chunk actually runs to
        // completion instead of stopping after the first chunk with nothing left to
        // drive it forward.
        if (s3Resyncing) s3Backfill.startBackfill()
      })
      .catch(error => {
        migrationAttemptedRef.current = false
        if (error instanceof TokenExpiredError) handleExpired()
      })
  }, [isSignedIn, initialLoadComplete, diary.hasLegacyMdFiles, socketConnectedRef, refreshDiary, s3Backfill.startBackfill, handleExpired])

  useEffect(() => {
    if (recollectionOpen) return
    if (!initialLoadComplete) return
    const today = todayYmd()
    const { deterministic: toFetch, randomCandidates } = selectRecollections(diaryDatesRef.current, today)
    const shuffled = weightedOrder(randomCandidates, { today, recentlyShown: loadSeen() })
    const prefetch = shuffled.slice(0, 2) as [string, string] | [string] | []
    setSerendipityPrefetch(prefetch)
    const allToFetch = [...toFetch, ...prefetch]
    if (allToFetch.length === 0) return
    let cancelled = false
    const run = () => {
      if (!cancelled) allToFetch.forEach(d => diaryGetContentRef.current(d, { background: true }).catch(() => {}))
    }
    if (typeof requestIdleCallback !== 'undefined') {
      const id = requestIdleCallback(run, { timeout: 10_000 })
      return () => { cancelled = true; cancelIdleCallback(id) }
    }
    const id = setTimeout(run, 1_500)
    return () => { cancelled = true; clearTimeout(id) }
  }, [initialLoadComplete, recollectionOpen])

  useEffect(() => {
    if (!isSignedIn) return
    const nextDate = dateFromHash() ?? selectedDateRef.current
    setSelectedDate(nextDate)
    selectedDateRef.current = nextDate
  }, [isSignedIn])

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!shouldWarnBeforeUnload({ hasUncommittedLocalEdits: editorDirtyRef.current, hasConflict: false })) return
      event.preventDefault()
    }

    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [])

  const [previousDate, setPreviousDate] = useState<string | null>(null)

  const doNavigateToDate = useCallback((d: string, keepBack = false) => {
    navigateDateUrl(d)
    setSelectedDate(d)
    selectedDateRef.current = d
    setPendingDate(null)
    if (!keepBack) setPreviousDate(null)
  }, [navigateDateUrl])

  const selectDate = useCallback((d: string) => {
    pendingRelatedFromRef.current = null
    if (d !== selectedDateRef.current && editorDirtyRef.current) {
      setPendingDate(d)
      return
    }
    doNavigateToDate(d)
  }, [doNavigateToDate])
  useEffect(() => {
    selectDateRef.current = selectDate
  }, [selectDate])

  useEffect(() => {
    const onHashChange = () => {
      const hashDate = dateFromHash()
      if (hashDate && hashDate !== selectedDateRef.current) {
        selectDate(hashDate)
      }
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [selectDate])

  const handleSearchResultSelect = useCallback((date: string) => {
    setSearchReturnContext(diaryContextKey)
    selectDate(date)
  }, [selectDate, diaryContextKey])

  const handleSearchQueryChange = useCallback(() => {
    setSearchReturnContext(null)
  }, [])

  const handleSelectRelated = useCallback((targetDate: string) => {
    if (targetDate !== selectedDateRef.current && editorDirtyRef.current) {
      pendingRelatedFromRef.current = selectedDateRef.current
      setPendingDate(targetDate)
      return
    }
    setPreviousDate(selectedDateRef.current)
    doNavigateToDate(targetDate, true)
  }, [doNavigateToDate])

  const handleGoBack = useCallback(() => {
    if (previousDate) selectDate(previousDate)
  }, [previousDate, selectDate])

  const handlePendingNavigate = useCallback(() => {
    if (!pendingDate) return
    const relatedFrom = pendingRelatedFromRef.current
    pendingRelatedFromRef.current = null
    if (relatedFrom) setPreviousDate(relatedFrom)
    doNavigateToDate(pendingDate, !!relatedFrom)
  }, [pendingDate, doNavigateToDate])

  const handleCancelNavigation = useCallback(() => {
    pendingRelatedFromRef.current = null
    setPendingDate(null)
    if (dateFromHash() !== selectedDateRef.current) {
      history.replaceState(history.state, '', '#' + selectedDateRef.current)
    }
  }, [])

  const handleAutoSaveToggle = useCallback(() => {
    setAutoSave(prev => {
      const next = !prev
      try {
        localStorage.setItem('linger_autosave', String(next))
      } catch {
        // Ignore storage write failures; keep the in-memory toggle working.
      }
      return next
    })
  }, [])

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'linger_autosave') setAutoSave(e.newValue === 'true')
      else if (e.key === null) setAutoSave(readStoredAutoSave())
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const diaryPrefetchRef = useRef(diary.prefetch)
  useEffect(() => { diaryPrefetchRef.current = diary.prefetch }, [diary.prefetch])

  const prefetchEntry = useCallback((d: string) => {
    diaryGetContentRef.current(d, { background: true }).catch(() => {})
  }, [])

  // Warm every entry in the month the calendar is showing. Debounced so paging
  // quickly through months only fetches the one the user settles on; concurrency
  // is bounded inside diary.prefetch.
  const monthPrefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const displayedMonthRef = useRef<{ year: number; month: number } | null>(null)
  const prefetchMonth = useCallback((year: number, month: number) => {
    displayedMonthRef.current = { year, month }
    if (monthPrefetchTimerRef.current) clearTimeout(monthPrefetchTimerRef.current)
    const prefix = ymd(year, month + 1, 1).slice(0, 8)
    monthPrefetchTimerRef.current = setTimeout(() => {
      const monthDates = diaryDatesRef.current.filter(d => d.startsWith(prefix))
      if (monthDates.length > 0) diaryPrefetchRef.current(monthDates, 3).catch(() => {})
    }, 250)
  }, [])

  const prefetchDisplayedMonth = useCallback(() => {
    const m = displayedMonthRef.current
    if (m) prefetchMonth(m.year, m.month)
  }, [prefetchMonth])

  // Opening the sidebar on mobile reveals the calendar — a strong signal the
  // user is about to tap a date in the month on screen, so warm it.
  useEffect(() => {
    if (sidebarOpen) prefetchDisplayedMonth()
  }, [sidebarOpen, prefetchDisplayedMonth])

  // On a cold first load the entry list can resolve after the calendar's
  // mount-time prefetch already ran against an empty list; re-warm the month in
  // view once entries are available.
  useEffect(() => {
    if (initialLoadComplete) prefetchDisplayedMonth()
  }, [initialLoadComplete, prefetchDisplayedMonth])

  useEffect(() => () => {
    if (monthPrefetchTimerRef.current) clearTimeout(monthPrefetchTimerRef.current)
  }, [])

  const onPrevDay = useCallback(() => {
    selectDate(shiftDate(selectedDateRef.current, -1))
  }, [selectDate])

  const onNextDay = useCallback(() => {
    selectDate(shiftDate(selectedDateRef.current, 1))
  }, [selectDate])

  const handleSignOut = useCallback(() => {
    history.replaceState(null, '', '#')
    setPendingDate(null)
    pendingShareRequest.current = undefined
    setPendingSharedText(null)
    signOut()
  }, [signOut])

  const beforeDiaryFolderSelect = useCallback(async () => {
    if (!canLeaveDiary(editorDirtyRef.current, hasBackgroundSavesRef.current) || tokenExpired) return false
    if (localStorage.getItem('linger_pending_sync_queue') !== null) return false
    try { await waitForMilestoneChanges() } catch { return false }
    const [drafts, pending, pendingMilestones] = await Promise.all([
      getAllDrafts(email ?? undefined),
      new SyncQueueManager(email ?? undefined).getPending(),
      hasPendingMilestones(),
    ])
    // Queued S3 mirror deletions do not block a folder rebind: replaying one
    // after the switch reconciles against the new folder's current state.
    const blockingPending = pending.filter(item => item.type !== 'S3_REMOVE' && item.type !== 'S3_SAVE')
    return canLeaveDiary(editorDirtyRef.current, hasBackgroundSavesRef.current) && !pendingMilestones && drafts.length === 0 && blockingPending.length === 0
  }, [email, tokenExpired, waitForMilestoneChanges, hasBackgroundSavesRef])

  const handleDiaryFolderSelected = useCallback(async () => {
    await Promise.all([clearCache(), new LocalStorageAdapter().clearAll()])
    // Stop this tab and notify other tabs before rebuilding folder-scoped caches.
    announceAccount(null)
    setSettingsOpen(false)
    handleSignOut()
  }, [handleSignOut])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.repeat) {
        if (e.ctrlKey && e.shiftKey && (e.key === 'D' || e.key === 'd')) {
          e.preventDefault()
          changePreference({ theme: effectiveTheme === 'dark' ? 'light' : 'dark' })
          return
        }
        if (e.ctrlKey && e.shiftKey && (e.key === 'F' || e.key === 'f')) {
          e.preventDefault()
          changePreference({ font: fontMode === 'serif' ? 'sans' : 'serif' })
          return
        }
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'K' || e.key === 'k')) {
          e.preventDefault()
          if (isMobileLayout()) openSidebar()
          requestAnimationFrame(() => searchBarRef.current?.focus())
          return
        }
        if (e.key === '?' && !(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLInputElement)) {
          e.preventDefault()
          setShortcutsOpen(v => !v)
          return
        }
      }
      if (!e.altKey || e.ctrlKey || e.metaKey || e.repeat) return
      if (document.activeElement instanceof HTMLInputElement) return
      if (isMac && e.shiftKey && document.activeElement instanceof HTMLTextAreaElement) return

      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        if (e.shiftKey) {
          const prev = findAdjacentEntryDate(diaryDatesRef.current, selectedDateRef.current, 'prev')
          if (prev) selectDate(prev)
        } else {
          selectDate(shiftDate(selectedDateRef.current, -1))
        }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        if (e.shiftKey) {
          const next = findAdjacentEntryDate(diaryDatesRef.current, selectedDateRef.current, 'next')
          if (next) selectDate(next)
        } else {
          selectDate(shiftDate(selectedDateRef.current, 1))
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        selectDate(todayYmd())
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [selectDate, changePreference, effectiveTheme, fontMode, openSidebar])

  const datesSet = useMemo(() => new Set(diary.dates), [diary.dates])
  const otherDraftDates = diary.localDraftDates.filter(date => date !== selectedDate)
  const conflictedDatesSet = useMemo(() => new Set(diary.conflictedDates), [diary.conflictedDates])
  const today = todayYmd()
  const hasPastEntries = diary.dates.some(day => day < today && day !== selectedDate && diary.entryLengths.get(day) !== 0)
  const hint = useMemo(() => recollectionHint(diary.dates, today), [diary.dates, today])

  const handleSave = useCallback(async (
    date: string,
    content: string,
    baseVersion: string | null,
    force?: boolean,
    baseContent?: string | null,
    options?: DiarySaveOptions,
  ) => {
    const result = await diary.save(date, content, baseVersion, force, baseContent, options)
    tfIdf.updateEntry(date, result.entry.content)
    return result
  }, [diary.save, tfIdf.updateEntry])

  const handleSearch = useCallback(async (query: string) => {
    try {
      return await diary.search(query)
    } catch {
      const localResults = await tfIdf.searchLocal(query, 30)
      return { results: localResults, unindexedCount: 0, totalCount: localResults.length }
    }
  }, [diary.search, tfIdf.searchLocal])

  const relatedDates = useMemo(
    () => tfIdf.getSimilar(selectedDate, 3),
    [tfIdf.getSimilar, selectedDate, tfIdf.indexVersion],
  )

  const handleMenuClick = useCallback(() => {
    if (isMobileLayout()) {
      openSidebar()
    }
  }, [openSidebar])

  const handleReturnToSearchResults = useCallback(() => {
    if (isMobileLayout()) handleMenuClick()
    requestAnimationFrame(() => searchBarRef.current?.focusSelectedResult())
  }, [handleMenuClick])

  const handleGoToToday = useCallback(() => {
    selectDate(todayYmd())
  }, [selectDate])

  const handleGetRelatedTokens = useCallback(
    (previewDate: string) => tfIdf.getSharedTokens(selectedDate, previewDate),
    [tfIdf.getSharedTokens, selectedDate],
  )

  const handleConsumeSharedText = useCallback(() => {
    setPendingSharedText(null)
  }, [])

  const handleReauth = useCallback(() => {
    if (googleConnection === 'unavailable') void retryGoogleConnection()
    else retryAfterExpired()
  }, [googleConnection, retryGoogleConnection, retryAfterExpired])

  const handleUseAnotherAccount = useCallback(() => {
    if (accountSwitch !== 'available' || editorDirtyRef.current || hasBackgroundSavesRef.current || diary.pendingSaveDate) return
    // A different Google sub needs a clean sign-in flow so its cache and
    // session cannot overlap the expired editor's account.
    signOut()
  }, [accountSwitch, diary.pendingSaveDate, signOut, hasBackgroundSavesRef])

  useEffect(() => {
    if (!isSignedIn) {
      reauthAccountSubRef.current = null
      setReauthSaveResult(null)
      setReauthSaveFailure(null)
      return
    }
    if (tokenExpired) {
      reauthAccountSubRef.current = googleSub
      setReauthSaveResult(null)
      setReauthSaveFailure(null)
      return
    }
    // The pending edit belongs to the account that expired. Never replay it
    // with credentials for a different Google identity.
    const previousSub = reauthAccountSubRef.current
    reauthAccountSubRef.current = null
    const date = diary.pendingSaveDate
    if (!date || !previousSub || googleSub !== previousSub) return
    const account = getAccountSnapshot()
    diary.retryPendingSave()
      .then(result => {
        if (result && getAccountSnapshot() === account) setReauthSaveResult(result)
      })
      .catch(async error => {
        if (error instanceof TokenExpiredError || getAccountSnapshot() !== account) return
        const draft = email ? await getDraft(date, email).catch(() => undefined) : undefined
        if (getAccountSnapshot() === account) setReauthSaveFailure({ date, error, draftRetained: Boolean(draft) })
      })
  }, [isSignedIn, tokenExpired, googleSub, email, diary.pendingSaveDate, diary.retryPendingSave])

  useEffect(() => {
    if (!isSignedIn || tokenExpired || !initialLoadComplete) return

    let cancelled = false
    const refreshFromDrive = () => {
      if (remoteBulkOperations.current.size) return
      if (document.visibilityState === 'hidden') return
      if (typeof navigator !== 'undefined' && !navigator.onLine) return

      const now = Date.now()
      if (now - lastFocusRefreshRef.current < FOCUS_REFRESH_MIN_MS) return
      lastFocusRefreshRef.current = now
      refreshPreferences()

      diary.refreshEntries()
        .then((changed) => {
          if (!cancelled && changed) {
            setEntryRefreshSignal(v => v + 1)
          }
        })
        .catch(e => {
          if (!cancelled) logClientError('drive_refresh', e)
        })
    }

    window.addEventListener('focus', refreshFromDrive)
    window.addEventListener('online', refreshFromDrive)
    document.addEventListener('visibilitychange', refreshFromDrive)
    return () => {
      cancelled = true
      window.removeEventListener('focus', refreshFromDrive)
      window.removeEventListener('online', refreshFromDrive)
      document.removeEventListener('visibilitychange', refreshFromDrive)
    }
  }, [isSignedIn, tokenExpired, initialLoadComplete, diary.refreshEntries, refreshPreferences])

  return (
    <MotionConfig reducedMotion="user">
    <a href="#main-content" className="skip-link">
      {t.app.skipToMainContent}
    </a>
    <div className="app">
      <AnimatePresence>
        {tokenExpired && !expiryRecovering && <SessionExpiredModal email={email} googleConnection={googleConnection} onReconnect={handleReauth}
          onUseAnotherAccount={handleUseAnotherAccount} accountSwitch={editorDirty || hasBackgroundSaves || diary.pendingSaveDate ? 'blocked' : accountSwitch}
          pendingSave={!!diary.pendingSaveDate} signingIn={signingIn} authError={authError} />}
      </AnimatePresence>
      {bgSaveAlert && (
        <div className={`update-banner notice ${bgSaveAlert.kind === 'conflict' ? 'notice-warning' : 'notice-error'}`} role="alert">
          <span>{bgSaveAlert.kind === 'conflict' ? t.app.backgroundSaveConflict(bgSaveAlert.date) : t.app.backgroundSaveFailed(bgSaveAlert.date)}</span>
          <div className="notice-actions">
            <button className="notice-action" type="button" onClick={() => {
              selectDate(bgSaveAlert.date)
            }}>{t.app.backgroundSaveOpen}</button>
            <button className="update-banner-dismiss" type="button" onClick={() => setBgSaveAlert(null)} aria-label={t.common.close}>✕</button>
          </div>
        </div>
      )}
      {!bgSaveAlert && remoteBulkOperation && (
        <div className="update-banner notice notice-info" role="status">
          <span>{remoteBulkOperation === 'import' ? t.app.remoteImporting : t.app.remoteMigrating}</span>
        </div>
      )}
      {!bgSaveAlert && !remoteBulkOperation && socketToast && (
        <div className="update-banner notice notice-info" role="status">
          <span>{socketToast.message}</span>
          <div className="notice-actions">
            {socketToast.actionLabel && socketToast.onAction && (
              <button className="notice-action" type="button" onClick={socketToast.onAction}>{socketToast.actionLabel}</button>
            )}
            <button className="update-banner-dismiss" type="button" onClick={() => setSocketToast(null)} aria-label={t.common.close}>✕</button>
          </div>
        </div>
      )}
      {exitPromptOpen && (
        <div className={`update-banner exit-guard-banner notice ${editorDirty ? 'notice-warning' : 'notice-info'}`} role="status">
          <span>{editorDirty ? t.app.backAgainToLeaveUnsaved : t.app.backAgainToLeave}</span>
          <div className="notice-actions">
            <button className="update-banner-dismiss" type="button" onClick={dismissExitPrompt} aria-label={t.common.close}>✕</button>
          </div>
        </div>
      )}
      <SidebarShell open={sidebarOpen} onClose={closeSidebar} closeLabel={t.app.closeMenu}>
        <div className="sidebar-top">
          <h1 className="app-title"><AppIcon className="app-title-icon" /> {t.appTitle}</h1>
          <div className="sidebar-actions">
            <button className="btn-close-sidebar" onClick={closeSidebar} title={t.app.closeMenu} aria-label={t.app.closeMenu}>×</button>
          </div>
        </div>
        <SearchBar key={diaryContextKey} ref={searchBarRef} onSearch={handleSearch} onSelect={handleSearchResultSelect} onQueryChange={handleSearchQueryChange} entriesLoading={diary.loading || !!folderRequest} />
        <CalendarView dates={datesSet} entryLengths={diary.entryLengths} conflictedDates={conflictedDatesSet} selectedDate={selectedDate} onSelect={selectDate} onPrefetch={prefetchEntry} onMonthChange={prefetchMonth} holidayCountry={holidayCountry} milestones={milestones} />
        {otherDraftDates.length > 0 && (
          <div className="sidebar-status notice notice-info" role="status">
            <span>{t.app.localDraftsNotice(otherDraftDates.length)}</span>
            <div className="sidebar-conflict-dates notice-actions">
              {otherDraftDates.map(d => (
                <button key={d} type="button" className="notice-action" onClick={() => selectDate(d)}>{d}</button>
              ))}
            </div>
          </div>
        )}
        {diary.conflictedDates.length > 0 && (
          <div className="sidebar-status notice notice-warning" role="status">
            <span>{t.app.conflictedDraftsNotice(diary.conflictedDates.length)}</span>
            <div className="sidebar-conflict-dates notice-actions">
              {diary.conflictedDates.map(d => (
                <button key={d} type="button" className="notice-action" onClick={() => selectDate(d)}>
                  {d}
                </button>
              ))}
            </div>
          </div>
        )}
        {diary.error && <div className="sidebar-status error notice notice-error">{t.app.loadError}</div>}
        {diary.queueError && <div className="sidebar-status notice notice-error" role="alert">{t.app.queueStorageError}</div>}
        {diary.s3QueueError && <div className="sidebar-status notice notice-warning" role="status">{t.app.s3QueueError}</div>}
        {milestonesError && <div className="sidebar-status notice notice-error" role="alert">{t.app.milestonesStorageError}</div>}
        {milestonesSyncError && <div className="sidebar-status notice notice-error" role="status">{t.app.milestonesSyncError}</div>}
        {legacyRecoveryError && <div className="sidebar-status notice notice-error" role="alert">{t.app.legacyRecoveryError}</div>}
        {legacyCache && (
          <div className="sidebar-status notice notice-info notice-row" role="status">
            <span>{t.app.legacyCache}</span>
            <button className="notice-action" type="button" onClick={() => { void recoverOldCache() }}>{t.app.recoverLegacyData}</button>
          </div>
        )}
        {legacyMirror && (
          <div className="sidebar-status notice notice-info notice-row" role="status">
            <span>{t.app.legacyMirror}</span>
            <button className="notice-action" type="button" onClick={() => { void recoverLegacyMirror() }}>{t.app.recoverLegacyData}</button>
          </div>
        )}
        {legacyQueue && (
          <div className="sidebar-status notice notice-info notice-row" role="status">
            <span>{t.app.legacyQueue}</span>
            <button className="notice-action" type="button" onClick={() => { void recoverLegacyQueue() }}>{t.app.recoverLegacyData}</button>
          </div>
        )}
        {legacyMilestones && (
          <div className="sidebar-status notice notice-info notice-row" role="status">
            <span>{t.app.legacyMilestones} {!milestonesRecoveryReady && t.app.milestonesRecoveryNeedsDrive}</span>
            <button className="notice-action" type="button" disabled={!milestonesRecoveryReady} onClick={recoverLegacyMilestones}>
              {t.app.recoverMilestones}
            </button>
          </div>
        )}
        {recovery.reviews.map(review => (
          <div key={review.date} className="sidebar-status notice notice-warning" role="status">
            <span>{t.app.deletionReview(review.date, review.version)}</span>
            {recovery.failed === review.date && <span role="alert">{t.app.deletionReviewFailed}</span>}
            <div className="notice-actions">
              <button className="notice-action" type="button" onClick={() => selectDate(review.date)}>{t.app.backgroundSaveOpen}</button>
              <button className="notice-action" type="button" disabled={recovery.busy}
                onClick={() => void recovery.keep(review)}>{t.app.keepUpdatedEntry}</button>
            </div>
          </div>
        ))}
        {diary.deletionCancelled && <div className="sidebar-status notice notice-warning" role="status">{t.app.deletionCancelled}</div>}
        {diary.s3DeletionCancelled && <div className="sidebar-status notice notice-warning" role="status">{t.app.s3DeletionCancelled}</div>}
        {!diary.loading && !diary.error && (initialLoadComplete && diary.dates.length === 0 || forceEmptyState) && (
          <p className="sidebar-empty-hint">{t.app.noEntriesHint}</p>
        )}
        <div className="sidebar-bottom">
          <AnimatePresence>
            {diary.dates.length > 0 && (
            <motion.button
              className="btn-recollection"
              layout
              onPointerDown={() => void loadRecollectionJourney()}
              onClick={() => setRecollectionOpen(true)}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.22, ease: 'easeOut' }}>
              <svg className="btn-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>
              <span className="recollection-label">
                <span className="btn-text">{t.recollection.open}</span>
                {hint && (
                  <span className="recollection-hint">
                    {hint.kind === 'onThisDay'
                      ? `${t.recollection.hintOnThisDay(hint.yearsAgo)}${t.recollection.hintMore(hint.moreCount)}`
                      : t.recollection.hintCount(hint.count)}
                  </span>
                )}
              </span>
            </motion.button>
            )}
          </AnimatePresence>
          <button className="btn-help" onClick={() => setShortcutsOpen(true)} title={t.settings.keyboardShortcuts}>
            <Keyboard className="btn-icon" size={18} strokeWidth={1.8} aria-hidden="true" />
            <span className="sidebar-help-label">{t.settings.keyboardShortcuts}</span>
          </button>
          <button className="btn-account btn-settings" onClick={() => setSettingsOpen(true)} title={t.common.settings}>
            {email && (
              <span className="account-avatar" aria-hidden="true">
                {email[0].toUpperCase()}
              </span>
            )}
            <span className="account-meta">
              {email && <span className="account-email">{email}</span>}
              <span className="account-sub">{t.common.settings}</span>
            </span>
            <svg className="btn-icon account-gear" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
        </div>
      </SidebarShell>
      <AnimatePresence>
        {settingsOpen && (
          <Suspense fallback={null}>
            <SettingsModal
              autoSave={autoSave}
              onAutoSaveToggle={handleAutoSaveToggle}
              preferencesFailed={preferencesFailed}
              onLanguageChange={value => changePreference({ language: value })}
              onWritingLanguageChange={value => changePreference({ writingLanguage: value })}
              themeMode={themeMode}
              onThemeModeChange={value => changePreference({ theme: value })}
              accentColor={accentColor}
              onAccentChange={value => changePreference({ accent: value })}
              fontMode={fontMode}
              onFontChange={value => changePreference({ font: value })}
              fontSize={fontSize}
              onFontSizeChange={value => changePreference({ fontSize: value })}
              holidayCountry={holidayCountry}
              onHolidayCountryChange={value => changePreference({ holidayCountry: value })}
              dates={folderRequest ? [] : diary.dates}
              exportScopeKey={diaryContextKey}
              onExport={diary.exportAll}
              onImport={async (entries, onProgress) => {
                const account = getAccountSnapshot()
                if (localImport.current?.account === account) throw new Error('Import already running')
                const operationId = crypto.randomUUID()
                localImport.current = { operationId, account }
                socket.send({ type: 'BULK_STATE', operationId, kind: 'import', state: 'started' })
                let importedCount = 0
                try {
                  const result = await diary.importAll(entries, onProgress)
                  importedCount = result.imported.length
                  return result
                } finally {
                  if (localImport.current?.operationId === operationId) localImport.current = null
                  if (getAccountSnapshot() === account) {
                    socket.send({ type: 'BULK_STATE', operationId, kind: 'import', state: 'finished', count: importedCount })
                  }
                }
              }}
              onClose={() => { setSettingsOpen(false); setSettingsS3Focus(false) }}
              initialCategory={settingsS3Focus ? 'data' : 'writing'}
              initialSubview={settingsS3Focus ? 's3' : null}
              scrollToS3Integrity={settingsS3Focus}
              onSignOut={handleSignOut}
              folderRecoveryDisabled={!canLeaveDiary(editorDirty, hasBackgroundSaves) || tokenExpired || vaultBusy || diary.loading}
              beforeDiaryFolderSelect={beforeDiaryFolderSelect}
              onDiaryFolderSelected={handleDiaryFolderSelected}
              passkeyControls={<PasskeySettings key={vaultUserId} phase={vaultPhase} userId={vaultUserId} busy={vaultBusy} error={vaultError} onAdd={addPasskey} refreshSignal={passkeyRefreshSignal} connectedSessionsCount={connectedSessionsCount} />}
              email={email ?? undefined}
              googleSub={googleSub ?? undefined}
              googleClientId={googleClientId ?? undefined}
              milestones={milestones}
              onMilestoneAdd={addMilestone}
              onMilestoneUpdate={updateMilestone}
              onMilestoneRemove={removeMilestone}
              onMilestoneToggleBadge={toggleMilestoneBadge}
              s3BackfillProgress={s3Backfill.backfillProgress}
              s3LastSyncError={s3Backfill.lastSyncError}
              s3LastSyncErrorAt={s3Backfill.lastSyncErrorAt}
              s3BackfillActive={s3Backfill.backfillActive}
              s3SettingsRevision={s3Backfill.settingsRevision}
              onS3StartBackfill={s3Backfill.startBackfill}
              beforeS3Restore={async date => {
                if (!email || legacyQueue || diary.pendingSaveDate === date || editingPresenceDates.includes(date) || tabEditingDates.includes(date)) return false
                const [draft, pending] = await Promise.all([getDraft(date, email), new SyncQueueManager(email).getPending()])
                return !draft && !pending.some(item => item.date === date && (item.type === 'SAVE' || item.type === 'REMOVE'))
                  && !editorDirtyRef.current && !hasBackgroundSavesRef.current
              }}
              onEntryRestored={() => {
                void diary.refreshEntries().then(() => setEntryRefreshSignal(v => v + 1))
              }}
            />
          </Suspense>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {recollectionOpen && (
          <RecollectionDialog onClose={() => setRecollectionOpen(false)}>
            <RecollectionJourney
              dates={diary.dates}
              getContent={handleGetContent}
              serendipityPrefetch={serendipityPrefetch}
              onSelect={(d) => {
                setRecollectionOpen(false)
                selectDate(d)
              }}
              getSimilar={tfIdf.getSimilar}
            />
          </RecollectionDialog>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {shortcutsOpen && (
          <Suspense fallback={null}>
            <KeyboardShortcutsModal onClose={() => setShortcutsOpen(false)} />
          </Suspense>
        )}
      </AnimatePresence>
      <main className="main" id="main-content" tabIndex={-1}>
        {rememberDeviceRetry && <RememberDevicePrompt retryDays={rememberDeviceRetry} onClose={dismissRememberDevice} />}
        <DeviceUnlockNotice userId={vaultUserId} />
        <EntryEditor
          key={`account:${googleSub ?? email ?? 'unknown'}`}
          date={selectedDate}
          cachedCharCount={diary.entryLengths.get(selectedDate)}
          startupCachedContent={startupPreview?.date === selectedDate ? startupPreview.content : undefined}
          onStartupEntryLoaded={dismissStartupPreview}
          getContent={handleGetContent}
          peekCachedEntry={diary.peekCachedEntry}
          onCheckRemoteFreshness={diary.checkEntryFreshness}
          onSave={handleSave}
          onDelete={diary.remove}
          onMenuClick={handleMenuClick}
          canReturnToSearch={searchReturnContext === diaryContextKey}
          onReturnToSearch={handleReturnToSearchResults}
          onDirtyChange={onEditorDirtyChange}
          autoSave={autoSave}
          onPrevDay={onPrevDay}
          onNextDay={onNextDay}
          onSelectDate={selectDate}
          pendingNavDate={pendingDate}
          onPendingNavigate={handlePendingNavigate}
          onCancelNavigation={handleCancelNavigation}
          reauthSaveResult={reauthSaveResult}
          reauthSaveFailure={reauthSaveFailure}
          isSignedIn={!tokenExpired}
          draftOwner={status === 'signedIn' ? email : null}
          isOnline={isOnline}
          onExpired={handleExpired}
          onGoToToday={handleGoToToday}
          refreshSignal={entryRefreshSignal}
          knownDates={datesSet}
          diaryListLoaded={diary.freshListLoaded}
          holidayCountry={holidayCountry}
          milestones={milestones}
          onMilestoneAdd={addMilestone}
          onOpenRecollection={() => setRecollectionOpen(true)}
          showRecollection={hasPastEntries}
          recollectionYearsAgo={hint?.kind === 'onThisDay' ? hint.yearsAgo : undefined}
          relatedDates={relatedDates}
          relatedDatesPending={tfIdf.building || (tfIdf.ready && !tfIdf.hasEntry(selectedDate))}
          onSelectRelated={handleSelectRelated}
          getRelatedTokens={handleGetRelatedTokens}
          backDate={previousDate ?? undefined}
          onGoBack={handleGoBack}
          pendingSharedText={pendingSharedText}
          s3BackupEnabled={s3Backfill.backupEnabled}
          sharedEntryId={diary.sharedEntryId}
          folderSharing={folderSharing.sharing}
          editingElsewhere={editingPresenceDates.includes(selectedDate) || tabEditingDates.includes(selectedDate)}
          onConsumeSharedText={handleConsumeSharedText}
          onShareAppended={(date) => socket.send({ type: 'SHARE_APPENDED', date })}
          onBackgroundSavingChange={setEditorBgSaving}
          onBackgroundSaveError={setBgSaveAlert}
          onOpenS3Integrity={() => { setSettingsS3Focus(true); setSettingsOpen(true) }}
        />
      </main>
    </div>
    </MotionConfig>
  )
}
