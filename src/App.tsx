import { useState, useEffect, useCallback, useRef, Suspense, type ReactNode } from 'react'
import { useAuth } from './hooks/useAuth'
import { useTheme } from './hooks/useTheme'
import { useAccentColor } from './hooks/useAccentColor'
import { useFont } from './hooks/useFont'
import { useFontSize } from './hooks/useFontSize'
import { useServiceWorkerUpdate } from './hooks/useServiceWorkerUpdate'
import { useDeployVersionCheck } from './hooks/useDeployVersionCheck'
import { Landing } from './components/Landing'
import { PasskeyGate } from './components/PasskeyGate'
import { RememberDevicePrompt } from './components/RememberDevicePrompt'
import { AuthenticatedApp, DemoApp, loadAuthenticatedApp, loadDemoApp } from './components/lazy'
import { AppIcon } from './components/AppIcon'
import { StartupEntryPreview } from './components/StartupEntryPreview'
import { DatabaseNotice } from './components/DatabaseNotice'
import { todayYmd, weekdayLabel, diaryDateLabel, diaryDateParts, initialDiaryDate, dateFromHash } from './utils/date'
import { I18nProvider, readStoredLanguage, useI18n, type Language } from './i18n'
import { resolveWritingLanguage } from './hooks/useWritingLanguage'
import { EntryFontStyles } from './fonts/EntryFontStyles'
import { getActiveEntryFontStylesheets, prepareUiFontStylesheets, prepareWritingFontStylesheets } from './fonts/entryFontRegions'
import { areEntryFontStylesheetsLoaded, ensureEntryFontStylesheets, FONT_STYLESHEET_WAIT_MS } from './fonts/entryFontStylesheets'
import { clearSeen } from './utils/serendipitySeen'

function hasInitialDemoParam(): boolean {
  if (typeof window === 'undefined') return false
  return new URLSearchParams(window.location.search).get('demo') === '1'
}

function RestoringScreen({ selectedDate, cachedContent }: { selectedDate: string; cachedContent?: string }) {
  const { t, locale } = useI18n()
  const weekday = weekdayLabel(selectedDate, locale)
  const dateParts = diaryDateParts(selectedDate, locale, true)
  const isToday = selectedDate === todayYmd()

  return (
    <div className="app restoring-app">
      <aside className="sidebar restoring-sidebar open">
        <div className="sidebar-top">
          <h1 className="app-title"><AppIcon className="app-title-icon" /> {t.appTitle}</h1>
        </div>
        <div className="restoring-search" />
        <div className="restoring-calendar" aria-hidden="true">
          <div className="entry-skeleton-row medium" />
          <div className="entry-skeleton-row" />
          <div className="entry-skeleton-row" />
          <div className="entry-skeleton-row" />
          <div className="entry-skeleton-row short" />
        </div>
      </aside>
      <main className="main">
        <div className="editor restoring-editor">
          <div className="editor-header">
            <span className="btn-menu restoring-header-placeholder" aria-hidden="true">☰</span>
            <div className="editor-date-group">
              <span className="btn-day-nav restoring-header-placeholder" aria-hidden="true">‹</span>
              <h2>
                <span
                  className="entry-date-text"
                  data-today={isToday || undefined}
                  aria-label={isToday ? `${diaryDateLabel(selectedDate, true, 'long', locale, true)}${weekday ? ` ${weekday}` : ''}, ${t.common.today}` : undefined}
                >
                  {dateParts.yearFirst && dateParts.year && <span className="entry-date-year">{dateParts.year}</span>}
                  <span className="entry-date-monthday">
                    {dateParts.monthDay}
                    {weekday && !(!dateParts.yearFirst && dateParts.year) && <span className="entry-date-weekday">{weekday}</span>}
                  </span>
                  {!dateParts.yearFirst && dateParts.year && (
                    <span className="entry-date-year">
                      {dateParts.year}
                      {weekday && <span className="entry-date-weekday">{weekday}</span>}
                    </span>
                  )}
                </span>
              </h2>
              <span className="btn-day-nav restoring-header-placeholder" aria-hidden="true">›</span>
            </div>
            <div className="editor-actions">
              <span className="btn-more restoring-header-placeholder" aria-hidden="true">···</span>
            </div>
          </div>
          <div className="editor-meta editor-meta--loading" aria-hidden="true">
            {isToday ? <span className="editor-meta-today">{t.common.today}</span> : null}
          </div>
          <div className="restoring-editor-body">
            {cachedContent !== undefined ? <StartupEntryPreview content={cachedContent} /> : (
              <div className="entry-skeleton" aria-label={t.app.loading} aria-live="polite">
                <div className="entry-skeleton-row short" />
                <div className="entry-skeleton-row" />
                <div className="entry-skeleton-row medium" />
                <div className="entry-skeleton-row" />
                <div className="entry-skeleton-row long" />
                <div className="entry-skeleton-row medium" />
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  )
}

/**
 * Synchronizes the in-memory UI language when entering and leaving demo mode
 * without mutating the user's persisted language preference.
 */
export function useDemoLanguage(inDemo: boolean, landingLanguage: Language): () => void {
  const { setLanguage } = useI18n()
  const appliedRef = useRef(false)

  useEffect(() => {
    if (inDemo && !appliedRef.current) {
      appliedRef.current = true
      setLanguage(landingLanguage, { persist: false })
    } else if (!inDemo && appliedRef.current) {
      appliedRef.current = false
      setLanguage(readStoredLanguage(), { persist: false })
    }
  }, [inDemo, landingLanguage, setLanguage])

  return useCallback(() => {
    appliedRef.current = true
    setLanguage(landingLanguage, { persist: false })
  }, [landingLanguage, setLanguage])
}

interface AppContentProps {
  auth: ReturnType<typeof useAuth>
  theme: ReturnType<typeof useTheme>
  accent: ReturnType<typeof useAccentColor>
  font: ReturnType<typeof useFont>
  fontSizeControl: ReturnType<typeof useFontSize>
  editorDirty: boolean
  onEditorDirtyChange: (dirty: boolean) => void
  updatePending: boolean
  dismissUpdate: () => void
  applyUpdate: () => void
  restoringDate: string
  inDemo: boolean
  showLanding: boolean
  waitingForAuthFonts: boolean
  passkeyInitialView: 'welcome' | 'setup'
  landingLanguage: Language
  onEnterDemo: () => void
  onExitDemo: (options?: { startSetup?: boolean }) => void
}

function AppContent({
  auth,
  theme,
  accent,
  font,
  fontSizeControl,
  editorDirty,
  onEditorDirtyChange,
  updatePending,
  dismissUpdate,
  applyUpdate,
  restoringDate,
  inDemo,
  showLanding,
  waitingForAuthFonts,
  passkeyInitialView,
  landingLanguage,
  onEnterDemo,
  onExitDemo,
}: AppContentProps) {
  const {
    status,
    tokenExpired,
    startupPreview,
    email,
    authError,
    signingIn,
    clearAuthError,
    signIn,
    retryAfterExpired,
    vaultStatus, vaultBusy, vaultError, setupPasskey, setupEmail, beginSetup, cancelSetup, unlockPasskey, lockVault, clearVaultError,
    vaultPhase, googleConnection, retryGoogleConnection, savedSessionConnection, retrySavedSession, rememberDeviceRetry, dismissRememberDevice, deviceUnlockExpired,
  } = auth

  const applyDemoLanguage = useDemoLanguage(inDemo, landingLanguage)

  const handleEnterDemo = useCallback(() => {
    applyDemoLanguage()
    onEnterDemo()
  }, [applyDemoLanguage, onEnterDemo])

  const passkeyGate = vaultStatus !== 'unlocked' ? (
    <PasskeyGate phase={vaultPhase} busy={vaultBusy} error={vaultError} setupEmail={setupEmail} onBeginSetup={beginSetup} onCancelSetup={cancelSetup}
      onSetup={(remember, recovery, token) => { void setupPasskey(remember, recovery, token) }} onUnlock={(remember, preferImmediate, token) => { void unlockPasskey(remember, preferImmediate, token) }}
      onClearError={clearVaultError} savedSessionConnection={savedSessionConnection} onRetrySavedSession={retrySavedSession}
      onTryDemo={handleEnterDemo} initialView={passkeyInitialView} deviceUnlockExpired={deviceUnlockExpired} />
  ) : undefined
  const restoringScreen = <RestoringScreen selectedDate={restoringDate} cachedContent={startupPreview?.date === restoringDate ? startupPreview.content : undefined} />
  const authResolved = status === 'signedOut'

  let content: ReactNode
  if (inDemo) {
    content = (
      <Suspense fallback={restoringScreen}>
        <DemoApp
          theme={theme}
          accent={accent}
          font={font}
          fontSizeControl={fontSizeControl}
          editorDirty={editorDirty}
          onEditorDirtyChange={onEditorDirtyChange}
          onExitDemo={onExitDemo}
        />
      </Suspense>
    )
  } else if (showLanding) {
    content = (
      <Landing
        rememberDevicePrompt={authResolved && rememberDeviceRetry && vaultStatus === 'unlocked' && <RememberDevicePrompt retryDays={rememberDeviceRetry} onClose={dismissRememberDevice} />}
        googleConnection={googleConnection}
        onRetryConnection={() => { void retryGoogleConnection() }}
        signingIn={signingIn || waitingForAuthFonts}
        email={email}
        passkeyGate={passkeyGate}
        onLockVault={vaultStatus === 'unlocked' ? lockVault : undefined}
        onSignIn={() => signIn()}
        onUseAnotherAccount={() => signIn({ selectAccount: true })}
        onRetry={() => retryAfterExpired()}
        tokenExpired={tokenExpired}
        authResolved={authResolved}
        authError={authError}
        onDismissAuthError={clearAuthError}
      />
    )
  } else if (status === 'initializing') {
    content = restoringScreen
  } else {
    content = (
      <Suspense fallback={restoringScreen}>
        <AuthenticatedApp
          auth={auth}
          theme={theme}
          accent={accent}
          font={font}
          fontSizeControl={fontSizeControl}
          editorDirty={editorDirty}
          onEditorDirtyChange={onEditorDirtyChange}
          updatePending={updatePending}
          dismissUpdate={dismissUpdate}
          applyUpdate={applyUpdate}
        />
      </Suspense>
    )
  }

  return (
    <>
      <EntryFontStyles enabled={!showLanding && font.mode !== 'system'} />
      <DatabaseNotice />
      {content}
    </>
  )
}

export default function App({ landingLanguage }: { landingLanguage: Language }) {
  const [initialDate] = useState(initialDiaryDate)
  const auth = useAuth(initialDate)
  const {
    status,
    tokenExpired,
    hadSession,
    signingIn,
    vaultStatus, vaultBusy, setupEmail,
  } = auth
  const theme = useTheme()
  const accent = useAccentColor()
  const font = useFont()
  const fontSizeControl = useFontSize()
  const [editorDirty, setEditorDirty] = useState(false)
  const [restoringDate, setRestoringDate] = useState(initialDate)
  const [demoMode, setDemoMode] = useState(() => !hadSession && hasInitialDemoParam())
  const [passkeyInitialView, setPasskeyInitialView] = useState<'welcome' | 'setup'>('welcome')
  const inDemo = demoMode && status !== 'signedIn' && !tokenExpired && !(status === 'initializing' && hadSession)

  const { triggerUpdateCheck, updatePending, dismissUpdate, applyUpdate } = useServiceWorkerUpdate(
    editorDirty,
    inDemo || status !== 'signedOut' || vaultStatus === 'unlocked' || vaultBusy || signingIn || setupEmail !== null,
  )
  useDeployVersionCheck(triggerUpdateCheck)

  // The `session-restoring` class (set by an inline script in index.html when a
  // prior session exists) hides the prerendered landing before React mounts. Once
  // React owns the DOM it must come off, so a later sign-out reveals the landing.
  useEffect(() => {
    document.documentElement.classList.remove('session-restoring')
  }, [])

  useEffect(() => {
    if (status !== 'initializing') return
    const onHashChange = () => setRestoringDate(initialDiaryDate())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [status])

  // Preload the authenticated shell in parallel with session restore for
  // returning visitors so there is no extra waterfall once auth resolves.
  useEffect(() => {
    if (hadSession || vaultStatus === 'unlocked' || status === 'signedIn') {
      void loadAuthenticatedApp()
    }
  }, [hadSession, vaultStatus, status])

  useEffect(() => {
    if (inDemo) {
      void loadDemoApp()
    }
  }, [inDemo])

  const enterDemo = useCallback(() => {
    void loadDemoApp()
    setPasskeyInitialView('welcome')
    setDemoMode(true)
  }, [])

  const exitDemo = useCallback((options?: { startSetup?: boolean }) => {
    clearSeen()
    setEditorDirty(false)
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href)
      const hadDemoParam = url.searchParams.has('demo')
      const hadDateHash = dateFromHash() !== null
      if (hadDemoParam || hadDateHash) {
        url.searchParams.delete('demo')
        const nextUrl = url.pathname + url.search + (hadDateHash ? '' : url.hash)
        history.replaceState(null, '', nextUrl)
      }
    }
    setPasskeyInitialView(options?.startSetup ? 'setup' : 'welcome')
    setDemoMode(false)
  }, [])

  const authResolved = status === 'signedOut'
  const rawShowLanding = !inDemo && ((status === 'initializing' && !hadSession) || (authResolved && !tokenExpired))
  const [settledAuthFontKey, setSettledAuthFontKey] = useState('')
  const authFontStylesheets = !rawShowLanding && (inDemo || status !== 'initializing')
    ? getActiveEntryFontStylesheets(inDemo ? landingLanguage : readStoredLanguage(), resolveWritingLanguage(), font.mode !== 'system')
    : []
  const authFontKey = authFontStylesheets.join('\n')
  const waitingForAuthFonts = !inDemo && !hadSession && authFontKey !== '' && authFontKey !== settledAuthFontKey && !areEntryFontStylesheetsLoaded(authFontStylesheets)
  const showLanding = !inDemo && (rawShowLanding || waitingForAuthFonts)

  useEffect(() => {
    if (!waitingForAuthFonts || !authFontKey) return
    let cancelled = false
    void ensureEntryFontStylesheets(authFontKey.split('\n'), FONT_STYLESHEET_WAIT_MS).then(() => {
      if (!cancelled) setSettledAuthFontKey(authFontKey)
    })
    return () => { cancelled = true }
  }, [waitingForAuthFonts, authFontKey])

  return (
    <I18nProvider
      landingLanguage={showLanding ? landingLanguage : undefined}
      prepareUiFonts={prepareUiFontStylesheets}
      prepareWritingFonts={prepareWritingFontStylesheets}
    >
      <AppContent
        auth={auth}
        theme={theme}
        accent={accent}
        font={font}
        fontSizeControl={fontSizeControl}
        editorDirty={editorDirty}
        onEditorDirtyChange={setEditorDirty}
        updatePending={updatePending}
        dismissUpdate={dismissUpdate}
        applyUpdate={applyUpdate}
        restoringDate={restoringDate}
        inDemo={inDemo}
        showLanding={showLanding}
        waitingForAuthFonts={waitingForAuthFonts}
        passkeyInitialView={passkeyInitialView}
        landingLanguage={landingLanguage}
        onEnterDemo={enterDemo}
        onExitDemo={exitDemo}
      />
    </I18nProvider>
  )
}
