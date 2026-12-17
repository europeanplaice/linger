import { canLeaveDiary } from '../lib/entryWrites'
import { useState, useCallback, useEffect, useRef, useMemo, Suspense } from 'react'
import { AnimatePresence, MotionConfig, motion } from 'motion/react'
import { Folder, Keyboard } from 'lucide-react'
import type { useTheme } from '../hooks/useTheme'
import type { useAccentColor } from '../hooks/useAccentColor'
import type { useFont } from '../hooks/useFont'
import type { useFontSize } from '../hooks/useFontSize'
import { readStoredAutoSave } from '../hooks/useAutoSave'
import { useLocalDiary } from '../hooks/useLocalDiary'
import { useLatestRef } from '../hooks/useEvent'
import { isMobileLayout, useMobileSidebar } from '../hooks/useMobileSidebar'
import { entryPathForDate, type LocalDirectoryHandle } from '../lib/localFolderStorage'
import type { LocalPreferences } from '../lib/preferencesSchema'
import { CalendarView } from './CalendarView'
import { SidebarShell } from './SidebarShell'
import { EntryEditor } from './EntryEditor'
import { RecollectionDialog } from './RecollectionDialog'
import { SearchBar, type SearchBarHandle } from './SearchBar'
import { SettingsModal, RecollectionJourney, KeyboardShortcutsModal, loadRecollectionJourney } from './lazy'
import { AppIcon } from './AppIcon'
import { useI18n, type Language } from '../i18n'
import type { WritingLanguagePreference } from '../hooks/useWritingLanguage'
import { dateFromHash, initialDiaryDate, todayYmd, shiftDate, findAdjacentEntryDate } from '../utils/date'
import { recollectionRandomCandidates } from '../utils/recollectionDates'
import { recollectionHint } from '../utils/recollectionHint'
import { weightedOrder } from '../utils/serendipityWeights'
import { loadSeen } from '../utils/serendipitySeen'

const FOCUS_REFRESH_MIN_MS = 1000
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

export interface LocalAppProps {
  handle: LocalDirectoryHandle
  theme: ReturnType<typeof useTheme>
  accent: ReturnType<typeof useAccentColor>
  font: ReturnType<typeof useFont>
  fontSizeControl: ReturnType<typeof useFontSize>
  editorDirty: boolean
  onEditorDirtyChange: (dirty: boolean) => void
  onChangeFolder: () => Promise<void>
  onReconnectFolder: () => Promise<boolean>
  onCloseFolder: (options?: { forget?: boolean }) => Promise<void>
}

// A directory name is not an identity. Reset all folder-scoped state together.
export function LocalApp(props: LocalAppProps) {
  const [session, setSession] = useState({ handle: props.handle, id: 0 })
  if (session.handle !== props.handle) {
    setSession({ handle: props.handle, id: session.id + 1 })
    return null
  }
  return <LocalWorkspace key={session.id} {...props} />
}

function LocalWorkspace({
  handle,
  theme,
  accent,
  font,
  fontSizeControl,
  editorDirty,
  onEditorDirtyChange,
  onChangeFolder,
  onReconnectFolder,
  onCloseFolder,
}: LocalAppProps) {
  const { t, language, setLanguage, writing } = useI18n()
  const { mode: themeMode, setMode: setThemeMode, toggleTheme } = theme
  const { accent: accentColor, setAccent } = accent
  const { mode: fontMode, setMode: setFontMode, toggleFont } = font
  const { fontSize, setFontSize } = fontSizeControl

  const [autoSave, setAutoSave] = useState<boolean>(readStoredAutoSave)
  const [selectedDate, setSelectedDate] = useState(initialDiaryDate)
  const { sidebarOpen, exitPromptOpen, dismissExitPrompt, openSidebar, closeSidebar, navigateDateUrl } = useMobileSidebar(selectedDate)
  const [pendingDate, setPendingDate] = useState<string | null>(null)
  const [previousDate, setPreviousDate] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [recollectionOpen, setRecollectionOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [entryRefreshSignal, setEntryRefreshSignal] = useState(0)
  const [searchReturnContext, setSearchReturnContext] = useState<string | null>(null)
  const [backgroundSaving, setBackgroundSaving] = useState(false)
  const [folderActionBusy, setFolderActionBusy] = useState(false)
  const [folderActionError, setFolderActionError] = useState<string | null>(null)

  const leaveBlocked = folderActionBusy || !canLeaveDiary(editorDirty, backgroundSaving)
  const selectedDateRef = useRef(selectedDate)
  selectedDateRef.current = selectedDate
  const editorDirtyRef = useRef(editorDirty)
  editorDirtyRef.current = editorDirty
  const mainRef = useRef<HTMLElement>(null)
  const searchBarRef = useRef<SearchBarHandle>(null)
  const lastFocusRefreshRef = useRef(0)

  const prefCallbacksRef = useLatestRef({
    themeMode,
    accentColor,
    fontMode,
    fontSize,
    language,
    writingLanguage: writing.preference,
    autoSave,
    setThemeMode,
    setAccent,
    setFontMode,
    setFontSize,
    setLanguage,
    setWritingLanguage: writing.setLanguage,
    setAutoSave,
  })

  const applyFolderPreferences = useCallback((prefs: LocalPreferences) => {
    const cur = prefCallbacksRef.current
    if (prefs.theme && prefs.theme !== cur.themeMode) cur.setThemeMode(prefs.theme)
    if (prefs.accent && prefs.accent !== cur.accentColor) cur.setAccent(prefs.accent)
    if (prefs.font && prefs.font !== cur.fontMode) cur.setFontMode(prefs.font)
    if (prefs.fontSize && prefs.fontSize !== cur.fontSize) cur.setFontSize(prefs.fontSize)
    if (prefs.writingLanguage && prefs.writingLanguage !== cur.writingLanguage) cur.setWritingLanguage(prefs.writingLanguage)
    if (prefs.language && prefs.language !== cur.language) cur.setLanguage(prefs.language, { persist: false })
    if (typeof prefs.autoSave === 'boolean' && prefs.autoSave !== cur.autoSave) cur.setAutoSave(prefs.autoSave)
  }, [prefCallbacksRef])

  const handleExternalEntryChange = useCallback((changedDates: string[]) => {
    if (changedDates.includes(selectedDateRef.current)) {
      setEntryRefreshSignal(v => v + 1)
    }
  }, [])

  const diary = useLocalDiary({
    handle,
    onExternalEntryChange: handleExternalEntryChange,
    onPreferencesLoaded: applyFolderPreferences,
  })

  const currentPreferencesBaseline = useCallback((): LocalPreferences => ({
    theme: prefCallbacksRef.current.themeMode,
    accent: prefCallbacksRef.current.accentColor,
    font: prefCallbacksRef.current.fontMode,
    fontSize: prefCallbacksRef.current.fontSize,
    writingLanguage: prefCallbacksRef.current.writingLanguage,
    language: prefCallbacksRef.current.language,
    autoSave: prefCallbacksRef.current.autoSave,
  }), [prefCallbacksRef])

  const changePreference = useCallback((edits: LocalPreferences) => {
    applyFolderPreferences(edits)
    diary.updatePreferences(edits, currentPreferencesBaseline())
  }, [applyFolderPreferences, currentPreferencesBaseline, diary])

  const handleAutoSaveToggle = useCallback(() => {
    const next = !prefCallbacksRef.current.autoSave
    setAutoSave(next)
    diary.updatePreferences({ autoSave: next }, currentPreferencesBaseline())
  }, [currentPreferencesBaseline, diary, prefCallbacksRef])

  const handleThemeChange = useCallback((next: typeof themeMode) => {
    changePreference({ theme: next })
  }, [changePreference])

  const handleAccentChange = useCallback((next: typeof accentColor) => {
    changePreference({ accent: next })
  }, [changePreference])

  const handleFontChange = useCallback((next: typeof fontMode) => {
    changePreference({ font: next })
  }, [changePreference])

  const handleFontSizeChange = useCallback((next: typeof fontSize) => {
    changePreference({ fontSize: next })
  }, [changePreference])

  const handleLanguageChange = useCallback((next: Language) => {
    changePreference({ language: next })
  }, [changePreference])

  const handleWritingLanguageChange = useCallback((next: WritingLanguagePreference) => {
    changePreference({ writingLanguage: next })
  }, [changePreference])

  const handleToggleThemeShortcut = useCallback(() => {
    const next = theme.effectiveTheme === 'dark' ? 'light' : 'dark'
    toggleTheme()
    diary.updatePreferences({ theme: next }, currentPreferencesBaseline())
  }, [currentPreferencesBaseline, diary, theme.effectiveTheme, toggleTheme])

  const handleToggleFontShortcut = useCallback(() => {
    const next = fontMode === 'serif' ? 'sans' : 'serif'
    toggleFont()
    diary.updatePreferences({ font: next }, currentPreferencesBaseline())
  }, [currentPreferencesBaseline, diary, fontMode, toggleFont])

  // Refresh listing when returning to the window (detects external file additions/deletions).
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now()
      if (now - lastFocusRefreshRef.current < FOCUS_REFRESH_MIN_MS) return
      lastFocusRefreshRef.current = now
      if (!editorDirtyRef.current) {
        void diary.refresh()
      }
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [diary])

  const contextKey = `local:${handle.name}`
  const canReturnToSearch = searchReturnContext === contextKey

  const selectDate = useCallback((date: string, options?: { fromSearch?: boolean; fromRelated?: boolean }) => {
    setSearchReturnContext(options?.fromSearch ? contextKey : null)
    if (options?.fromRelated) setPreviousDate(selectedDateRef.current)
    else setPreviousDate(null)

    if (date === selectedDateRef.current) {
      closeSidebar()
      return
    }
    if (editorDirtyRef.current) {
      setPendingDate(date)
      return
    }
    setSelectedDate(date)
    navigateDateUrl(date)
    closeSidebar()
  }, [closeSidebar, contextKey, navigateDateUrl])

  const handlePendingNavigate = useCallback(() => {
    if (!pendingDate) return
    const target = pendingDate
    setPendingDate(null)
    setSelectedDate(target)
    navigateDateUrl(target)
    closeSidebar()
  }, [closeSidebar, navigateDateUrl, pendingDate])

  const handleCancelNavigation = useCallback(() => {
    setPendingDate(null)
  }, [])

  const handleGoToToday = useCallback(() => {
    selectDate(todayYmd())
  }, [selectDate])

  const handleGoBack = useCallback(() => {
    if (!previousDate) return
    const target = previousDate
    setPreviousDate(null)
    selectDate(target)
  }, [previousDate, selectDate])

  const handleSearchResultSelect = useCallback((date: string) => {
    selectDate(date, { fromSearch: true })
  }, [selectDate])

  const handleSearchQueryChange = useCallback(() => {
    setSearchReturnContext(null)
  }, [])

  const handleReturnToSearchResults = useCallback(() => {
    if (isMobileLayout()) {
      openSidebar()
      requestAnimationFrame(() => searchBarRef.current?.focusSelectedResult())
    } else {
      searchBarRef.current?.focusSelectedResult()
    }
  }, [openSidebar])

  const handleMenuClick = useCallback(() => {
    openSidebar()
  }, [openSidebar])

  // Sync browser back/forward hash navigation.
  useEffect(() => {
    const onHashChange = () => {
      const fromHash = dateFromHash()
      if (!fromHash || fromHash === selectedDateRef.current) return
      if (editorDirtyRef.current) {
        setPendingDate(fromHash)
        return
      }
      setSelectedDate(fromHash)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  // Keyboard shortcuts matching AuthenticatedApp.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey : e.ctrlKey
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (isMobileLayout()) openSidebar()
        requestAnimationFrame(() => searchBarRef.current?.focus())
        return
      }
      if (mod && !e.altKey && e.key === '/') {
        e.preventDefault()
        setShortcutsOpen(prev => !prev)
        return
      }
      if (!e.altKey || e.ctrlKey || e.metaKey) return
      const target = e.target as HTMLElement | null
      const inEditable = target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable)

      if (e.key.toLowerCase() === 'd' && !e.shiftKey) {
        e.preventDefault()
        handleToggleThemeShortcut()
      } else if (e.key.toLowerCase() === 'f' && !e.shiftKey) {
        e.preventDefault()
        handleToggleFontShortcut()
      } else if (e.key.toLowerCase() === 'r' && !e.shiftKey && !inEditable) {
        e.preventDefault()
        setRecollectionOpen(true)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        if (e.shiftKey) {
          const prev = findAdjacentEntryDate(diary.dates, selectedDateRef.current, 'prev')
          if (prev) selectDate(prev)
        } else {
          selectDate(shiftDate(selectedDateRef.current, -1))
        }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        if (e.shiftKey) {
          const next = findAdjacentEntryDate(diary.dates, selectedDateRef.current, 'next')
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
  }, [diary.dates, handleToggleFontShortcut, handleToggleThemeShortcut, openSidebar, selectDate])

  const onPrevDay = useCallback(() => {
    selectDate(shiftDate(selectedDateRef.current, -1))
  }, [selectDate])

  const onNextDay = useCallback(() => {
    selectDate(shiftDate(selectedDateRef.current, 1))
  }, [selectDate])

  const today = todayYmd()
  const hint = useMemo(() => recollectionHint(diary.dates, today), [diary.dates, today])
  const hasPastEntries = useMemo(() => diary.dates.some(d => d !== selectedDate), [diary.dates, selectedDate])

  const serendipityPrefetch = useMemo(() => {
    const candidates = recollectionRandomCandidates(diary.dates, today)
    if (candidates.length === 0) return []
    return weightedOrder(candidates, { today, recentlyShown: loadSeen() }).slice(0, 2) as [string, string] | [string] | []
  }, [diary.dates, today])

  const relatedDates = useMemo(() => {
    void diary.tfidfVersion
    return diary.getSimilar(selectedDate, 5)
  }, [diary, selectedDate])

  const handleSelectRelated = useCallback((date: string) => {
    selectDate(date, { fromRelated: true })
  }, [selectDate])

  const handleGetRelatedTokens = useCallback((otherDate: string) => {
    void diary.tfidfVersion
    return diary.getSharedTokens(selectedDate, otherDate, 5)
  }, [diary, selectedDate])

  const handleReconnectClick = useCallback(async () => {
    setFolderActionBusy(true)
    setFolderActionError(null)
    try {
      const granted = await onReconnectFolder()
      if (granted) {
        await diary.refresh()
        setEntryRefreshSignal(v => v + 1)
      } else {
        setFolderActionError(t.localFolder.permissionDenied)
      }
    } catch {
      setFolderActionError(t.localFolder.openFailed)
    } finally {
      setFolderActionBusy(false)
    }
  }, [diary, onReconnectFolder, t.localFolder.openFailed, t.localFolder.permissionDenied])

  const handleChangeFolderClick = useCallback(async () => {
    if (leaveBlocked) return
    setFolderActionBusy(true)
    setFolderActionError(null)
    try {
      await onChangeFolder()
    } catch {
      setFolderActionError(t.localFolder.openFailed)
    } finally {
      setFolderActionBusy(false)
    }
  }, [leaveBlocked, onChangeFolder, t.localFolder.openFailed])

  const handleCloseFolderClick = useCallback(() => {
    if (!leaveBlocked) void onCloseFolder({ forget: false })
  }, [leaveBlocked, onCloseFolder])

  const handleForgetFolderClick = useCallback(() => {
    if (!leaveBlocked) void onCloseFolder({ forget: true })
  }, [leaveBlocked, onCloseFolder])

  const localFilePath = useMemo(() => entryPathForDate(handle.name, selectedDate), [handle.name, selectedDate])

  return (
    <MotionConfig reducedMotion="user">
      <div className="app local-app" inert={folderActionBusy}>
        {exitPromptOpen && (
          <div className={`update-banner exit-guard-banner notice ${editorDirty ? 'notice-warning' : 'notice-info'}`} role="status">
            <span>{editorDirty ? t.app.backAgainToLeaveUnsaved : t.app.backAgainToLeave}</span>
            <div className="notice-actions">
              <button className="update-banner-dismiss" type="button" onClick={dismissExitPrompt} aria-label={t.common.close}>✕</button>
            </div>
          </div>
        )}
        {diary.unsupportedDates.length > 0 && !diary.folderIssue && !folderActionError && (
          <div className="update-banner local-folder-banner notice notice-warning" role="alert">
            <span>{t.localFolder.unsupportedMarkdown} {diary.unsupportedDates.join(', ')}</span>
          </div>
        )}
        {(diary.folderIssue || folderActionError) && (
          <div className="update-banner local-folder-banner notice notice-warning" role="alert">
            <span>
              {folderActionError
                ?? (diary.folderIssue === 'not-found' ? t.localFolder.folderNotFound : t.localFolder.permissionLost)}
            </span>
            <div className="notice-actions">
              {diary.folderIssue === 'permission' && (
                <button
                  type="button"
                  className="update-banner-btn"
                  disabled={folderActionBusy}
                  onClick={() => { void handleReconnectClick() }}
                >
                  {t.localFolder.reconnect}
                </button>
              )}
              <button
                type="button"
                className="update-banner-btn"
                disabled={leaveBlocked}
                title={leaveBlocked ? t.localFolder.saveBeforeLeaving : undefined}
                onClick={() => { void handleChangeFolderClick() }}
              >
                {t.localFolder.chooseAnother}
              </button>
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
          <SearchBar
            ref={searchBarRef}
            onSearch={diary.search}
            onSelect={handleSearchResultSelect}
            onQueryChange={handleSearchQueryChange}
            entriesLoading={diary.loading}
          />
          <CalendarView
            dates={diary.datesSet}
            entryLengths={diary.entryLengths}
            selectedDate={selectedDate}
            onSelect={selectDate}
            holidayCountry="off"
            milestones={diary.milestones}
          />
          {!diary.loading && diary.dates.length === 0 && (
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
                  transition={{ duration: 0.22, ease: 'easeOut' }}
                >
                  <svg className="btn-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l3 2" /></svg>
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
              <span className="account-avatar local-folder-avatar" aria-hidden="true">
                <Folder size={15} strokeWidth={2} />
              </span>
              <span className="account-meta">
                <span className="account-email" title={handle.name}>{handle.name}</span>
                <span className="account-sub">{t.localFolder.sidebarSub}</span>
              </span>
              <svg className="btn-icon account-gear" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
            </button>
          </div>
        </SidebarShell>

        <AnimatePresence>
          {settingsOpen && (
            <Suspense fallback={null}>
              <SettingsModal
                localMode
                folderRecoveryDisabled={leaveBlocked}
                localFolderName={handle.name}
                onChangeLocalFolder={handleChangeFolderClick}
                onForgetLocalFolder={handleForgetFolderClick}
                autoSave={autoSave}
                onAutoSaveToggle={handleAutoSaveToggle}
                preferencesFailed={diary.preferencesFailed}
                onLanguageChange={handleLanguageChange}
                onWritingLanguageChange={handleWritingLanguageChange}
                themeMode={themeMode}
                onThemeModeChange={handleThemeChange}
                accentColor={accentColor}
                onAccentChange={handleAccentChange}
                fontMode={fontMode}
                onFontChange={handleFontChange}
                fontSize={fontSize}
                onFontSizeChange={handleFontSizeChange}
                holidayCountry="off"
                onHolidayCountryChange={() => {}}
                dates={diary.dates}
                onExport={diary.exportAll}
                onImport={diary.importAll}
                onClose={() => setSettingsOpen(false)}
                onSignOut={handleCloseFolderClick}
                milestones={diary.milestones}
                onMilestoneAdd={diary.addMilestone}
                onMilestoneUpdate={diary.updateMilestone}
                onMilestoneRemove={diary.removeMilestone}
                onMilestoneToggleBadge={diary.toggleMilestoneBadge}
                s3BackfillProgress={null}
                s3LastSyncError={null}
                s3LastSyncErrorAt={null}
                s3BackfillActive={false}
                onS3StartBackfill={() => {}}
              />
            </Suspense>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {recollectionOpen && (
            <RecollectionDialog onClose={() => setRecollectionOpen(false)}>
              <RecollectionJourney
                dates={diary.dates}
                getContent={diary.getContent}
                serendipityPrefetch={serendipityPrefetch}
                onSelect={(d) => {
                  setRecollectionOpen(false)
                  selectDate(d)
                }}
                getSimilar={diary.getSimilar}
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

        <main ref={mainRef} className="main" id="main-content" tabIndex={-1}>
          <EntryEditor
            localMode
            localFilePath={localFilePath}
            date={selectedDate}
            cachedCharCount={diary.entryLengths.get(selectedDate)}
            getContent={diary.getContent}
            onCheckRemoteFreshness={diary.checkEntryFreshness}
            onSave={diary.save}
            onDelete={diary.remove}
            onMenuClick={handleMenuClick}
            canReturnToSearch={canReturnToSearch}
            onReturnToSearch={handleReturnToSearchResults}
            onDirtyChange={onEditorDirtyChange}
            onBackgroundSavingChange={setBackgroundSaving}
            autoSave={autoSave}
            onPrevDay={onPrevDay}
            onNextDay={onNextDay}
            onSelectDate={selectDate}
            pendingNavDate={pendingDate}
            onPendingNavigate={handlePendingNavigate}
            onCancelNavigation={handleCancelNavigation}
            reauthSaveResult={null}
            reauthSaveFailure={null}
            isSignedIn={false}
            draftOwner={null}
            isOnline={true}
            onExpired={() => {}}
            onGoToToday={handleGoToToday}
            refreshSignal={entryRefreshSignal}
            knownDates={diary.datesSet}
            diaryListLoaded={diary.freshListLoaded && !diary.unsupportedDates.includes(selectedDate)}
            holidayCountry="off"
            milestones={diary.milestones}
            onMilestoneAdd={diary.addMilestone}
            onOpenRecollection={() => setRecollectionOpen(true)}
            showRecollection={hasPastEntries}
            recollectionYearsAgo={hint?.kind === 'onThisDay' ? hint.yearsAgo : undefined}
            relatedDates={relatedDates}
            relatedDatesPending={diary.indexing}
            onSelectRelated={handleSelectRelated}
            getRelatedTokens={handleGetRelatedTokens}
            backDate={previousDate ?? undefined}
            onGoBack={handleGoBack}
            s3BackupEnabled={false}
          />
        </main>
      </div>
    </MotionConfig>
  )
}
