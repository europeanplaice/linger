/// <reference types="vite/client" />

interface Window {
  __historyXss?: boolean
  calendarHarness: {
    selectedDates: () => string[]
  }
  themeHarness: {
    mode: () => 'light' | 'dark' | 'system'
    effectiveTheme: () => 'light' | 'dark'
    toggle: () => void
  }
  fontHarness: {
    mode: () => 'serif' | 'sans'
    toggle: () => void
  }
  exportButtonHarness: {
    render: (entries?: { date: string; content: string }[], options?: { failOnceDates?: string[]; missingDates?: string[] }) => void
    exportCalls: () => number
    progressCalls: () => { done: number; total: number }[]
  }
  importButtonHarness: {
    render: (opts?: {
      existingDates?: string[]
      result?: { imported: string[]; skipped: string[]; failed: string[] }
      delayMs?: number
      reject?: boolean
      existingMilestones?: import('../src/types').Milestone[]
      milestoneResult?: { imported: number; skipped: number }
    }) => void
    importCalls: () => { date: string; content: string }[][]
    progressCalls: () => { done: number; total: number }[]
    milestoneImportCalls: () => import('../src/types').Milestone[][]
  }
  settingsHarness: {
    render: (opts?: { autoSave?: boolean; modalOpen?: boolean; themeMode?: 'light' | 'dark' | 'system'; accentColor?: import('../src/hooks/useAccentColor').AccentColor; fontSize?: import('../src/hooks/useFontSize').FontSize; email?: string; milestones?: import('../src/types').Milestone[] }) => void
    getStoredAutoSave: () => string | null
    getStoredTheme: () => string | null
    exportCalls: () => { hasProgress: boolean }[]
    importCalls: () => { count: number; hasProgress: boolean }[]
    setExportReject: (v: boolean) => void
    signOutCount: () => number
  }
  searchHarness: {
    render: (opts?: {
      entriesLoading?: boolean
    }) => void
    setSearchResult: (query: string, result: import('../src/hooks/useDiary').SearchResult) => void
    calls: () => string[]
    selectedDates: () => string[]
  }
  diaryHarness: {
    q: (...responses: { status: number; body: unknown; delayMs?: number }[]) => void
    calls: () => { url: string; method: string; body?: string }[]
    clearCalls: () => void
    start: () => void
    save: (
      date: string,
      content: string,
      baseVersion: string | null,
      force?: boolean,
      baseContent?: string | null,
    ) => Promise<
      | { ok: true; result: import('../src/types').LoadedDiaryEntry }
      | { ok: false; conflict: unknown; error: string }
    >
    triggerGetContent: (date: string, options?: { forceNetwork?: boolean; background?: boolean }) => Promise<import('../src/types').LoadedDiaryEntry | null>
    search: (query: string) => Promise<import('../src/hooks/useDiary').SearchResult>
    exportAll: () => Promise<import('../src/types').DiaryExportResult>
    importAll: (entries: { date: string; content: string }[]) => Promise<
      | { ok: true; result: import('../src/hooks/useDiary').ImportResult }
      | { ok: false; error: string }
    >
    refreshEntries: () => Promise<void>
    retryPendingSave: () => Promise<
      | { ok: true; result: import('../src/types').LoadedDiaryEntry | null }
      | { ok: false; conflict: unknown; error: string }
    >
    progressCalls: () => { done: number; total: number }[]
    resetFolderState: () => void
    expiredCalls: () => number
    clearExpiredCalls: () => void
    evictedCalls: () => string[][]
    clearEvictedCalls: () => void
    setEmail: (e: string | null) => void
    setSelectedDate: (date: string | undefined) => void
    seedLocalStorageUser: (u: string | null) => void
    seedIdb: (entries: { owner?: string; date: string; meta: unknown; content?: unknown; snippet?: string }[]) => Promise<void>
    seedDrafts: (drafts: { date: string; content: string; baseVersion: string | null; baseContent: string | null; savedAt: number; conflicted?: boolean }[]) => Promise<void>
    getDrafts: () => Promise<{ date: string; content: string; baseVersion: string | null; baseContent: string | null; savedAt: number; conflicted?: boolean }[]>
  }
  editorHarness: {
    render: (opts: {
      date?: string
      initialContent?: string
      version?: string | null
      saveReject?: 'conflict' | 'error' | 'abort'
      getContentReject?: 'tokenExpired' | 'error'
      deleteReject?: 'error'
      autoSave?: boolean
      getContentDelayMs?: number
      pendingNavDate?: string | null
      token?: string | null
      saveDelayMs?: number
      knownDates?: string[]
      diaryListLoaded?: boolean
      milestones?: import('../src/types').Milestone[]
      enableMilestoneAdd?: boolean
      relatedDates?: string[]
      relatedDatesPending?: boolean
      s3BackupEnabled?: boolean | null
    }) => void
    saveCalls: () => { date: string; content: string; baseVersion: string | null; force?: boolean }[]
    saveCallsWithBaseContent: () => {
      date: string
      content: string
      baseVersion: string | null
      force?: boolean
      baseContent?: string | null
    }[]
    getContentCalls: () => { date: string }[]
    setRemoteEntry: (content: string, version: string | null) => void
    setSaveModifiedTime: (modifiedTime: string) => void
    setSaveReject: (value: 'conflict' | 'error' | 'abort' | null) => void
    setConflictRemote: (content: string | null, version: string | null) => void
    setFreshnessChanged: (changed: boolean | null) => void
    deleteCalls: () => { date: string }[]
    deleteCallsWithTarget: () => { date: string; fileId?: string; baseVersion?: string }[]
    pendingNavigateCalls: () => { date: string | null }[]
    cancelNavigationCalls: () => { date: string | null }[]
    menuClickCount: () => number
    goToTodayCount: () => number
    prevDayCount: () => number
    nextDayCount: () => number
    selectedDateCalls: () => string[]
    dirtyChanges: () => boolean[]
    clearCalls: () => void
    windowOpenCalls: () => { url: string; target: string }[]
    EntryConflictError: typeof import('../src/hooks/useDiary').EntryConflictError
    setToken: (token: string | null) => void
    setAutoSave: (autoSave: boolean) => void
    setPendingNavDate: (date: string | null) => void
    expiredCalls: () => number
    setDate: (date: string) => void
    setKnownDates: (dates: string[]) => void
    setRelatedDates: (dates: string[] | undefined, pending?: boolean) => void
    setRefreshSignal: (n: number) => void
    setReauthSaveResult: (entry: import('../src/types').LoadedDiaryEntry | null) => void
    setContentForDate: (date: string, content: string, version: string | null) => void
    blockGetContent: (date: string) => void
    unblockGetContent: () => void
    blockSave: () => void
    unblockSave: () => void
    setOnline: (online: boolean) => void
    milestoneAddCalls: () => { label: string; date: string; emoji?: string; recurring?: boolean }[]
    isBackgroundSaving: () => boolean
    backgroundSaveErrors: () => { date: string; kind: 'conflict' | 'error' }[]
  }
  historyHarness: {
    list: (resp: { status: number; body: unknown; delayMs?: number }) => void
    content: (responses: Record<string, { status: number; body: unknown; delayMs?: number }>) => void
    reset: () => void
    render: (opts?: { date?: string; fileId?: string; baseVersion?: string | null; text?: string; savedText?: string; isDirty?: boolean; autoSave?: boolean; showUnsavedInAutoSave?: boolean }) => void
    calls: () => { url: string; method: string }[]
    saveCalls: () => { date: string; content: string; baseVersion: string | null; force?: boolean }[]
    saveCallsWithBaseContent: () => {
      date: string
      content: string
      baseVersion: string | null
      force?: boolean
      baseContent?: string | null
    }[]
    restoredCalls: () => import('../src/types').LoadedDiaryEntry[]
    closeCalls: () => number
    expiredCalls: () => number
    setSaveReject: (v: 'conflict' | 'error' | null) => void
  }
  loginScreenHarness: {
    render: (opts?: {
      tokenExpired?: boolean
      authError?: import('../src/hooks/useAuth').AuthErrorCode | null
    }) => void
    dismissedAuthError: boolean
  }
  recollectionHarness: {
    render: (opts: { dates: string[]; contents?: Record<string, string>; serendipityPrefetch?: string[]; getSimilar?: (date: string, limit?: number) => string[] }) => void
    selectedDates: () => string[]
    closeCount: () => number
    getContentCalls: () => string[]
    seenDates: () => string[]
  }
}
