import { useState, useCallback, useEffect, useRef, useMemo, Suspense } from 'react'
import { AnimatePresence, MotionConfig, motion } from 'motion/react'
import { Keyboard, RotateCcw } from 'lucide-react'
import type { useTheme } from '../hooks/useTheme'
import type { useAccentColor } from '../hooks/useAccentColor'
import type { useFont } from '../hooks/useFont'
import type { useFontSize } from '../hooks/useFontSize'
import { useLatestRef } from '../hooks/useEvent'
import { isMobileLayout, useMobileSidebar } from '../hooks/useMobileSidebar'
import type { ImportResult, SearchResult } from '../hooks/useDiary'
import { createDemoData } from '../data/demoData'
import { CalendarView } from './CalendarView'
import { SidebarShell } from './SidebarShell'
import { EntryEditor } from './EntryEditor'
import { RecollectionDialog } from './RecollectionDialog'
import { SearchBar, type SearchBarHandle } from './SearchBar'
import { SettingsModal, RecollectionJourney, KeyboardShortcutsModal, loadRecollectionJourney } from './lazy'
import { AppIcon } from './AppIcon'
import { useI18n } from '../i18n'
import { MAX_MILESTONE_BADGES, MAX_MILESTONES, type DiaryExportResult, type LoadedDiaryEntry, type Milestone } from '../types'
import { dateFromHash, shiftDate, todayYmd, findAdjacentEntryDate } from '../utils/date'
import { recollectionRandomCandidates } from '../utils/recollectionDates'
import { recollectionHint } from '../utils/recollectionHint'
import { weightedOrder } from '../utils/serendipityWeights'
import { clearSeen, loadSeen } from '../utils/serendipitySeen'
import { localMatchSnippet, rankSearchResults } from '../utils/diarySearch'
import { buildIndex, findSimilar, sharedTokens, updateIndex, type TfIdfDoc, type TfIdfIndex } from '../utils/tfidf'

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

interface DemoEntryRecord {
  content: string
  version: number
  modifiedTime: string
}

type DemoAction = 'exit' | 'setup' | 'reset'

interface DemoConfirmation {
  action: DemoAction
  entries: { date: string; content: string }[]
}

function DemoLeaveDialog({ action, entries, onCancel, onConfirm }: DemoConfirmation & {
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [copyState, setCopyState] = useState<'idle' | 'pending' | 'copied' | 'failed'>('idle')
  const text = entries.length === 1 ? entries[0].content
    : entries.map(entry => `${entry.date}\n${entry.content}`).join('\n\n')

  useEffect(() => {
    const dialog = dialogRef.current!
    dialog.showModal()
    return () => { if (dialog.open) dialog.close() }
  }, [])

  async function copyEntries() {
    setCopyState('pending')
    try {
      await navigator.clipboard.writeText(text)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }

  return (
    <dialog ref={dialogRef} className="export-confirm-dialog demo-leave-dialog"
      aria-labelledby="demo-leave-title" aria-describedby="demo-leave-help"
      onCancel={event => { event.preventDefault(); onCancel() }}>
      <h3 className="export-confirm-title" id="demo-leave-title">{t.demo.leaveTitle}</h3>
      <p className="export-confirm-desc" id="demo-leave-help">{t.demo.leaveHelp}</p>
      {text && (
        <>
          <button type="button" className="export-confirm-cancel" onClick={copyEntries} disabled={copyState === 'pending'}>
            {t.demo.copyEntries(entries.length)}
          </button>
          <div role="status" className="export-confirm-desc">
            {copyState === 'copied' && t.entry.copiedToClipboard}
            {copyState === 'failed' && t.demo.copyFailed}
          </div>
          {copyState === 'failed' && (
            <textarea readOnly aria-label={t.demo.copyEntries(entries.length)} value={text} onFocus={event => event.target.select()} />
          )}
        </>
      )}
      <div className="export-confirm-actions">
        <button type="button" className="export-confirm-cancel" onClick={onCancel}>{t.common.cancel}</button>
        <button type="button" className="export-confirm-start" disabled={copyState === 'pending'} onClick={onConfirm}>
          {action === 'reset' ? t.demo.discardAndReset : action === 'setup' ? t.demo.discardAndStart : t.demo.discardAndExit}
        </button>
      </div>
    </dialog>
  )
}

function buildEntryMap(entries: { date: string; content: string }[], timestamp: string): Map<string, DemoEntryRecord> {
  const map = new Map<string, DemoEntryRecord>()
  for (const entry of entries) {
    map.set(entry.date, {
      content: entry.content,
      version: 1,
      modifiedTime: timestamp,
    })
  }
  return map
}

function buildIndexFromMap(map: Map<string, DemoEntryRecord>): TfIdfIndex {
  const docs: TfIdfDoc[] = []
  map.forEach((record, date) => {
    docs.push({ date, content: record.content })
  })
  return buildIndex(docs)
}

function toLoadedEntry(date: string, record: DemoEntryRecord): LoadedDiaryEntry {
  return {
    entry: { date, content: record.content },
    meta: {
      id: `demo-${date}`,
      name: `diary-${date}.txt`,
      version: String(record.version),
      modifiedTime: record.modifiedTime,
    },
  }
}

function generateMilestoneId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `demo-m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export interface DemoAppProps {
  theme: ReturnType<typeof useTheme>
  accent: ReturnType<typeof useAccentColor>
  font: ReturnType<typeof useFont>
  fontSizeControl: ReturnType<typeof useFontSize>
  editorDirty: boolean
  onEditorDirtyChange: (dirty: boolean) => void
  onExitDemo: (options?: { startSetup?: boolean }) => void
}

export function DemoApp({
  theme,
  accent,
  font,
  fontSizeControl,
  editorDirty,
  onEditorDirtyChange,
  onExitDemo,
}: DemoAppProps) {
  const { t, language } = useI18n()
  const { mode: themeMode, setMode: setThemeMode, toggleTheme } = theme
  const { accent: accentColor, setAccent } = accent
  const { mode: fontMode, setMode: setFontMode, toggleFont } = font
  const { fontSize, setFontSize } = fontSizeControl

  const [baseToday] = useState(todayYmd)
  const [initialSeed] = useState(() => createDemoData(language, baseToday))
  const [entriesMap, setEntriesMap] = useState<Map<string, DemoEntryRecord>>(() =>
    buildEntryMap(initialSeed.entries, new Date().toISOString()),
  )
  const entriesRef = useLatestRef(entriesMap)

  const [milestones, setMilestones] = useState<Milestone[]>(() => initialSeed.milestones)
  const touchedDatesRef = useRef(new Set<string>())
  const milestonesTouchedRef = useRef(false)
  const [hasUserChanges, setHasUserChanges] = useState(false)
  const [confirmation, setConfirmation] = useState<DemoConfirmation | null>(null)
  const mainRef = useRef<HTMLElement>(null)

  const tfidfIndexRef = useRef<TfIdfIndex | null>(null)
  if (tfidfIndexRef.current === null) {
    tfidfIndexRef.current = buildIndexFromMap(entriesMap)
  }
  const [tfidfVersion, setTfidfVersion] = useState(0)

  const [selectedDate, setSelectedDate] = useState(() => dateFromHash() ?? baseToday)
  const selectedDateRef = useLatestRef(selectedDate)
  const editorDirtyRef = useLatestRef(editorDirty)

  const { sidebarOpen, exitPromptOpen, dismissExitPrompt, openSidebar, closeSidebar, navigateDateUrl } = useMobileSidebar(selectedDate)

  const [autoSave, setAutoSave] = useState(false)
  const [pendingDate, setPendingDate] = useState<string | null>(null)
  const pendingRelatedFromRef = useRef<string | null>(null)
  const [previousDate, setPreviousDate] = useState<string | null>(null)
  const [canReturnToSearch, setCanReturnToSearch] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [recollectionOpen, setRecollectionOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [resetCounter, setResetCounter] = useState(0)
  const [editorGeneration, setEditorGeneration] = useState(0)
  const searchBarRef = useRef<SearchBarHandle>(null)
  const prevLanguageRef = useRef(language)

  useEffect(() => () => {
    clearSeen()
  }, [])

  // Refresh untouched sample entries/milestones when the user switches UI language in demo mode.
  useEffect(() => {
    if (prevLanguageRef.current === language) return
    prevLanguageRef.current = language

    const seed = createDemoData(language, baseToday)
    const nowIso = new Date().toISOString()
    const nextMap = new Map(entriesRef.current)
    for (const item of seed.entries) {
      if (touchedDatesRef.current.has(item.date)) continue
      const existing = nextMap.get(item.date)
      nextMap.set(item.date, {
        content: item.content,
        version: existing?.version ?? 1,
        modifiedTime: existing?.modifiedTime ?? nowIso,
      })
    }
    entriesRef.current = nextMap
    setEntriesMap(nextMap)
    tfidfIndexRef.current = buildIndexFromMap(nextMap)
    setTfidfVersion(v => v + 1)

    if (!milestonesTouchedRef.current) {
      setMilestones(seed.milestones)
    }

    if (!editorDirtyRef.current && !touchedDatesRef.current.has(selectedDateRef.current)) {
      setEditorGeneration(g => g + 1)
    }
  }, [language, baseToday, editorDirtyRef])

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
  }, [doNavigateToDate, editorDirtyRef])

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
    setCanReturnToSearch(true)
    selectDate(date)
  }, [selectDate])

  const handleSearchQueryChange = useCallback(() => {
    setCanReturnToSearch(false)
  }, [])

  const handleSelectRelated = useCallback((targetDate: string) => {
    if (targetDate !== selectedDateRef.current && editorDirtyRef.current) {
      pendingRelatedFromRef.current = selectedDateRef.current
      setPendingDate(targetDate)
      return
    }
    setPreviousDate(selectedDateRef.current)
    doNavigateToDate(targetDate, true)
  }, [doNavigateToDate, editorDirtyRef])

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

  const handleMenuClick = useCallback(() => {
    if (isMobileLayout()) {
      openSidebar()
    }
  }, [openSidebar])

  const handleReturnToSearchResults = useCallback(() => {
    if (isMobileLayout()) handleMenuClick()
    requestAnimationFrame(() => searchBarRef.current?.focusSelectedResult())
  }, [handleMenuClick])

  const onPrevDay = useCallback(() => {
    selectDate(shiftDate(selectedDateRef.current, -1))
  }, [selectDate])

  const onNextDay = useCallback(() => {
    selectDate(shiftDate(selectedDateRef.current, 1))
  }, [selectDate])

  const handleGoToToday = useCallback(() => {
    selectDate(baseToday)
  }, [selectDate, baseToday])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (confirmation) return
      if (!e.repeat) {
        if (e.ctrlKey && e.shiftKey && (e.key === 'D' || e.key === 'd')) {
          e.preventDefault()
          toggleTheme()
          return
        }
        if (e.ctrlKey && e.shiftKey && (e.key === 'F' || e.key === 'f')) {
          e.preventDefault()
          toggleFont()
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
          const prev = findAdjacentEntryDate(entriesRef.current.keys(), selectedDateRef.current, 'prev')
          if (prev) selectDate(prev)
        } else {
          selectDate(shiftDate(selectedDateRef.current, -1))
        }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        if (e.shiftKey) {
          const next = findAdjacentEntryDate(entriesRef.current.keys(), selectedDateRef.current, 'next')
          if (next) selectDate(next)
        } else {
          selectDate(shiftDate(selectedDateRef.current, 1))
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        selectDate(baseToday)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [baseToday, selectDate, toggleTheme, toggleFont, openSidebar, confirmation])

  const getContent = useCallback(async (date: string): Promise<LoadedDiaryEntry | null> => {
    const record = entriesRef.current.get(date)
    return record ? toLoadedEntry(date, record) : null
  }, [])

  const handleSave = useCallback(async (date: string, content: string): Promise<LoadedDiaryEntry> => {
    const prev = entriesRef.current.get(date)
    const nextRecord: DemoEntryRecord = {
      content,
      version: (prev?.version ?? 0) + 1,
      modifiedTime: new Date().toISOString(),
    }
    const nextMap = new Map(entriesRef.current)
    nextMap.set(date, nextRecord)
    entriesRef.current = nextMap
    setEntriesMap(nextMap)

    touchedDatesRef.current.add(date)
    setHasUserChanges(true)

    tfidfIndexRef.current = updateIndex(tfidfIndexRef.current ?? buildIndex([]), date, content)
    setTfidfVersion(v => v + 1)

    return toLoadedEntry(date, nextRecord)
  }, [])

  const handleDelete = useCallback(async (date: string): Promise<void> => {
    const nextMap = new Map(entriesRef.current)
    nextMap.delete(date)
    entriesRef.current = nextMap
    setEntriesMap(nextMap)

    touchedDatesRef.current.add(date)
    setHasUserChanges(true)

    tfidfIndexRef.current = buildIndexFromMap(nextMap)
    setTfidfVersion(v => v + 1)
  }, [])

  const handleSearch = useCallback(async (query: string): Promise<SearchResult> => {
    const terms = query.trim().split(/\s+/).filter(Boolean)
    const found = new Map<string, { snippet: string; text: string }>()
    for (const [date, { content }] of entriesMap) {
      const snippet = localMatchSnippet(content, terms)
      if (snippet !== null) found.set(date, { snippet, text: content })
    }
    return { ...rankSearchResults(found, terms, query), unindexedCount: 0 }
  }, [entriesMap])

  const handleExport = useCallback(async (
    exportDates: string[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<DiaryExportResult> => {
    const entries: { date: string; content: string }[] = []
    const missing: string[] = []
    let done = 0
    for (const date of exportDates) {
      const record = entriesRef.current.get(date)
      if (record) entries.push({ date, content: record.content })
      else missing.push(date)
      done += 1
      onProgress?.(done, exportDates.length)
    }
    return { entries, missing, failed: [] }
  }, [])

  const handleImport = useCallback(async (
    imported: { date: string; content: string }[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<ImportResult> => {
    const nextMap = new Map(entriesRef.current)
    const nowIso = new Date().toISOString()
    const importedDates: string[] = []
    const skippedDates: string[] = []

    let done = 0
    for (const { date, content } of imported) {
      const existing = nextMap.get(date)
      if (existing && existing.content === content) {
        skippedDates.push(date)
      } else {
        nextMap.set(date, {
          content,
          version: (existing?.version ?? 0) + 1,
          modifiedTime: nowIso,
        })
        touchedDatesRef.current.add(date)
        importedDates.push(date)
      }
      done += 1
      onProgress?.(done, imported.length)
    }

    if (importedDates.length > 0) {
      entriesRef.current = nextMap
      setEntriesMap(nextMap)
      setHasUserChanges(true)
      tfidfIndexRef.current = buildIndexFromMap(nextMap)
      setTfidfVersion(v => v + 1)
      if (importedDates.includes(selectedDateRef.current)) {
        setEditorGeneration(g => g + 1)
      }
    }

    return { imported: importedDates, skipped: skippedDates, failed: [] }
  }, [])

  const addMilestone = useCallback((label: string, date: string, emoji?: string, recurring?: boolean) => {
    milestonesTouchedRef.current = true
    setHasUserChanges(true)
    setMilestones(current => {
      if (current.length >= MAX_MILESTONES) return current
      const enabled = current.filter(a => a.showBadge !== false).length
      return [
        ...current,
        {
          id: generateMilestoneId(),
          label,
          date,
          ...(enabled >= MAX_MILESTONE_BADGES ? { showBadge: false } : {}),
          ...(emoji ? { emoji } : {}),
          ...(recurring !== undefined ? { recurring } : {}),
        },
      ]
    })
  }, [])

  const updateMilestone = useCallback((id: string, label: string, date: string, emoji?: string, recurring?: boolean) => {
    milestonesTouchedRef.current = true
    setHasUserChanges(true)
    setMilestones(current =>
      current.map(a =>
        a.id === id
          ? { ...a, label, date, ...(emoji ? { emoji } : {}), ...(recurring !== undefined ? { recurring } : {}) }
          : a,
      ),
    )
  }, [])

  const removeMilestone = useCallback((id: string) => {
    milestonesTouchedRef.current = true
    setHasUserChanges(true)
    setMilestones(current => current.filter(a => a.id !== id))
  }, [])

  const toggleMilestoneBadge = useCallback((id: string) => {
    milestonesTouchedRef.current = true
    setHasUserChanges(true)
    setMilestones(current => {
      const target = current.find(a => a.id === id)
      if (!target || (target.showBadge === false && current.filter(a => a.showBadge !== false).length >= MAX_MILESTONE_BADGES)) {
        return current
      }
      return current.map(a => (a.id === id ? { ...a, showBadge: a.showBadge === false ? undefined : false } : a))
    })
  }, [])

  const handleResetDemo = useCallback(() => {
    const fresh = createDemoData(language, baseToday)
    const nextMap = buildEntryMap(fresh.entries, new Date().toISOString())
    touchedDatesRef.current.clear()
    milestonesTouchedRef.current = false
    entriesRef.current = nextMap
    setEntriesMap(nextMap)
    setMilestones(fresh.milestones)
    setHasUserChanges(false)
    tfidfIndexRef.current = buildIndexFromMap(nextMap)
    setTfidfVersion(v => v + 1)
    setPendingDate(null)
    pendingRelatedFromRef.current = null
    setPreviousDate(null)
    setCanReturnToSearch(false)
    onEditorDirtyChange(false)
    setSelectedDate(baseToday)
    selectedDateRef.current = baseToday
    navigateDateUrl(baseToday)
    setResetCounter(c => c + 1)
  }, [language, baseToday, onEditorDirtyChange, navigateDateUrl])

  function finishDemo(action: DemoAction) {
    setConfirmation(null)
    if (action === 'reset') handleResetDemo()
    else if (action === 'setup') onExitDemo({ startSetup: true })
    else onExitDemo()
  }

  function requestAction(action: DemoAction) {
    if (!hasUserChanges && !editorDirty) return finishDemo(action)
    const edited = new Set(touchedDatesRef.current)
    if (editorDirty) edited.add(selectedDate)
    // Include the current unsaved text without persisting demo data anywhere.
    const current = mainRef.current?.querySelector<HTMLTextAreaElement>('textarea.editor-textarea')?.value
    const entries = Array.from(edited).sort().flatMap(date => {
      const content = date === selectedDate && editorDirty ? current : entriesMap.get(date)?.content
      return content ? [{ date, content }] : []
    })
    setConfirmation({ action, entries })
  }

  const dates = useMemo(() => Array.from(entriesMap.keys()).sort().reverse(), [entriesMap])
  const entryLengths = useMemo(() => new Map(Array.from(entriesMap, ([day, record]) => [day, record.content.length])), [entriesMap])
  const datesSet = useMemo(() => new Set(dates), [dates])
  const hasPastEntries = dates.some(day => day < baseToday && day !== selectedDate && entryLengths.get(day) !== 0)
  const hint = useMemo(() => recollectionHint(dates, baseToday), [dates, baseToday])

  const serendipityPrefetch = useMemo(() => {
    const candidates = recollectionRandomCandidates(dates, baseToday)
    return weightedOrder(candidates, { today: baseToday, recentlyShown: loadSeen() }).slice(0, 2) as [string, string] | [string] | []
  }, [dates, baseToday])

  const relatedDates = useMemo(() => {
    void tfidfVersion
    const idx = tfidfIndexRef.current
    return idx ? findSimilar(idx, selectedDate, 3) : []
  }, [selectedDate, tfidfVersion])

  const handleGetRelatedTokens = useCallback((previewDate: string) => {
    const idx = tfidfIndexRef.current
    return idx ? sharedTokens(idx, selectedDate, previewDate, 8) : []
  }, [selectedDate])

  const handleGetSimilar = useCallback((date: string, limit = 3) => {
    const idx = tfidfIndexRef.current
    return idx ? findSimilar(idx, date, limit) : []
  }, [])

  return (
    <MotionConfig reducedMotion="user">
      <a href="#main-content" className="skip-link">
        {t.app.skipToMainContent}
      </a>
      <div className="demo-shell">
        {confirmation && (
          <DemoLeaveDialog {...confirmation} onCancel={() => setConfirmation(null)} onConfirm={() => finishDemo(confirmation.action)} />
        )}
        <div className="demo-banner" role="region" aria-label={t.demo.bannerLabel}>
          <div className="demo-banner-info">
            <span className="demo-badge">{t.demo.badge}</span>
            <span className="demo-banner-text">{t.demo.notice}</span>
          </div>
          <div className="demo-banner-actions">
            {(hasUserChanges || editorDirty) && (
              <button
                type="button"
                className="demo-banner-btn demo-banner-reset"
                onClick={() => requestAction('reset')}
              >
                <RotateCcw size={13} strokeWidth={2} aria-hidden="true" />
                {t.demo.reset}
              </button>
            )}
            <button
              type="button"
              className="demo-banner-cta"
              onClick={() => requestAction('setup')}
            >
              {t.demo.startUsing}
            </button>
            <button
              type="button"
              className="demo-banner-btn"
              onClick={() => requestAction('exit')}
            >
              {t.demo.exit}
            </button>
          </div>
        </div>
        <div className="app demo-app">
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
            <SearchBar
              key={`demo-search-${resetCounter}`}
              ref={searchBarRef}
              onSearch={handleSearch}
              onSelect={handleSearchResultSelect}
              onQueryChange={handleSearchQueryChange}
              entriesLoading={false}
            />
            <CalendarView
              dates={datesSet}
              entryLengths={entryLengths}
              selectedDate={selectedDate}
              onSelect={selectDate}
              holidayCountry="off"
              milestones={milestones}
            />
            {dates.length === 0 && (
              <p className="sidebar-empty-hint">{t.app.noEntriesHint}</p>
            )}
            <div className="sidebar-bottom">
              <AnimatePresence>
                {dates.length > 0 && (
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
                <span className="account-avatar" aria-hidden="true">D</span>
                <span className="account-meta">
                  <span className="account-email">{t.demo.sidebarTitle}</span>
                  <span className="account-sub">{t.common.settings}</span>
                </span>
                <svg className="btn-icon account-gear" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
              </button>
            </div>
          </SidebarShell>
          <AnimatePresence>
            {settingsOpen && (
              <Suspense fallback={null}>
                <SettingsModal
                  demoMode
                  autoSave={autoSave}
                  onAutoSaveToggle={() => setAutoSave(prev => !prev)}
                  themeMode={themeMode}
                  onThemeModeChange={setThemeMode}
                  accentColor={accentColor}
                  onAccentChange={setAccent}
                  fontMode={fontMode}
                  onFontChange={setFontMode}
                  fontSize={fontSize}
                  onFontSizeChange={setFontSize}
                  holidayCountry="off"
                  onHolidayCountryChange={() => {}}
                  dates={dates}
                  exportScopeKey={`demo-${resetCounter}`}
                  onExport={handleExport}
                  onImport={handleImport}
                  onClose={() => setSettingsOpen(false)}
                  onSignOut={() => requestAction('exit')}
                  onStartSignUp={() => requestAction('setup')}
                  milestones={milestones}
                  onMilestoneAdd={addMilestone}
                  onMilestoneUpdate={updateMilestone}
                  onMilestoneRemove={removeMilestone}
                  onMilestoneToggleBadge={toggleMilestoneBadge}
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
                  dates={dates}
                  getContent={getContent}
                  serendipityPrefetch={serendipityPrefetch}
                  onSelect={(d) => {
                    setRecollectionOpen(false)
                    selectDate(d)
                  }}
                  getSimilar={handleGetSimilar}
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
              key={`demo:${resetCounter}:${editorGeneration}`}
              demoMode
              date={selectedDate}
              cachedCharCount={entryLengths.get(selectedDate)}
              getContent={getContent}
              onSave={handleSave}
              onDelete={handleDelete}
              onMenuClick={handleMenuClick}
              canReturnToSearch={canReturnToSearch}
              onReturnToSearch={handleReturnToSearchResults}
              onDirtyChange={onEditorDirtyChange}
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
              knownDates={datesSet}
              diaryListLoaded={true}
              holidayCountry="off"
              milestones={milestones}
              onMilestoneAdd={addMilestone}
              onOpenRecollection={() => setRecollectionOpen(true)}
              showRecollection={hasPastEntries}
              recollectionYearsAgo={hint?.kind === 'onThisDay' ? hint.yearsAgo : undefined}
              relatedDates={relatedDates}
              onSelectRelated={handleSelectRelated}
              getRelatedTokens={handleGetRelatedTokens}
              backDate={previousDate ?? undefined}
              onGoBack={handleGoBack}
              s3BackupEnabled={false}
            />
          </main>
        </div>
      </div>
    </MotionConfig>
  )
}
