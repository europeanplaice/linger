import { useI18n } from '../i18n'
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Cloud, Folder } from 'lucide-react'
import { AppIcon } from './AppIcon'
import { LoginLanguageSwitcher } from './LoginLanguageSwitcher'
import { authFeedback } from '../lib/authFeedback'
import type { PasskeyPhase } from '../lib/authFeedback'
import type { RememberDays } from '../lib/tabSession'
import type { ExpiredDeviceUnlock, SavedSessionConnection } from '../hooks/useAuth'
import { Turnstile } from './Turnstile'
import { RememberDeviceChoice } from './RememberDeviceChoice'
import { hasAnyRegisteredPasskey, PASSKEY_REGISTRATION_HISTORY_PREFIX } from '../lib/passkeyRegistrationHistory'

interface Props {
  busy: boolean
  error: string | null
  onSetup: (remember: RememberDays, recovery?: boolean, token?: string) => void
  setupEmail: string | null
  onBeginSetup: (recovery?: boolean) => void
  onCancelSetup: () => void
  onUnlock: (remember: RememberDays, preferImmediate?: boolean, token?: string | Promise<string>) => void
  phase?: PasskeyPhase | null
  onClearError?: () => void
  savedSessionConnection?: SavedSessionConnection
  onRetrySavedSession?: () => void
  staticPreview?: boolean
  onTryDemo?: () => void
  initialView?: 'welcome' | 'setup'
  deviceUnlockExpired?: ExpiredDeviceUnlock | null
  localFolderSupported?: boolean
  rememberedLocalFolderName?: string | null
  localFolderBusy?: boolean
  localFolderError?: string | null
  onOpenLocalFolder?: () => void
  onReopenLocalFolder?: () => void
  onForgetLocalFolder?: () => void
}

export function PasskeyGate({ busy, error, onSetup, setupEmail, onBeginSetup, onCancelSetup, onUnlock, onClearError, phase, savedSessionConnection = 'idle', onRetrySavedSession, staticPreview, onTryDemo, initialView, deviceUnlockExpired = null, localFolderSupported = false, rememberedLocalFolderName = null, localFolderBusy = false, localFolderError = null, onOpenLocalFolder, onReopenLocalFolder, onForgetLocalFolder }: Props) {
  const { t, language } = useI18n()
  const title = useRef<HTMLHeadingElement>(null)
  const [view, setView] = useState<'welcome' | 'options' | 'setup' | 'recovery' | 'local'>(() => initialView ?? 'welcome')
  useEffect(() => {
    if (initialView === 'setup') {
      setView('setup')
      setRecoveryConfirmed(false)
    }
  }, [initialView])
  const [hasPasskeyHistory, setHasPasskeyHistory] = useState(hasAnyRegisteredPasskey)
  const [storageTab, setStorageTab] = useState<'drive' | 'local'>(() =>
    rememberedLocalFolderName && !hasAnyRegisteredPasskey() && !deviceUnlockExpired ? 'local' : 'drive'
  )
  useEffect(() => {
    if (staticPreview || typeof window === 'undefined') return
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(PASSKEY_REGISTRATION_HISTORY_PREFIX)) {
        setHasPasskeyHistory(hasAnyRegisteredPasskey())
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [staticPreview])
  const currentView = savedSessionConnection !== 'idle' ? 'saved-session' : error === 'already_registered' || (view === 'welcome' && error) ? 'options' : view
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false)
  const [rememberChoice, setRememberChoice] = useState<RememberDays | null>(null)
  const rememberDays: RememberDays = rememberChoice ?? (deviceUnlockExpired ? (deviceUnlockExpired.days ?? 7) : 0)
  const [token, setToken] = useState('')
  const [verificationFailed, setVerificationFailed] = useState(false)
  const pendingToken = useRef<{ resolve: (token: string) => void; reject: (error: Error) => void } | null>(null)
  const receiveToken = (value: string) => {
    if (value) setVerificationFailed(false)
    if (value && pendingToken.current) {
      pendingToken.current.resolve(value)
      pendingToken.current = null
      setToken('')
    } else setToken(value)
  }
  const failToken = () => {
    pendingToken.current?.reject(new Error('Verification unavailable'))
    pendingToken.current = null
  }
  const verificationError = () => { setVerificationFailed(true); failToken() }
  useEffect(() => () => { pendingToken.current?.reject(new Error('Verification cancelled')); pendingToken.current = null }, [])
  const [resetKey, setResetKey] = useState(0)
  const pendingReset = useRef(false)
  const sawBusy = useRef(false)
  useEffect(() => {
    if (!pendingReset.current) return
    if (busy) sawBusy.current = true
    else if (sawBusy.current) {
      failToken()
      pendingReset.current = false
      sawBusy.current = false
      setResetKey(value => value + 1)
    }
  }, [busy])
  const focusTarget = setupEmail ? `${currentView}-account` : currentView
  const previousFocusTarget = useRef(focusTarget)
  useEffect(() => {
    if (previousFocusTarget.current !== focusTarget) title.current?.focus()
    previousFocusTarget.current = focusTarget
  }, [focusTarget])
  const changeView = (next: typeof view) => {
    if (setupEmail || currentView === 'setup' || currentView === 'recovery') onCancelSetup()
    onClearError?.()
    setView(next)
    setRecoveryConfirmed(false)
  }
  const setup = currentView === 'setup' || currentView === 'recovery'
  const localGuide = currentView === 'local'
  const recovery = currentView === 'recovery'
  const options = currentView === 'options'
  const preferPasskey = options || hasPasskeyHistory || deviceUnlockExpired !== null
  const restoringSession = currentView === 'saved-session'
  const unlock = (preferImmediate: boolean) => {
    if (busy) return
    if (!preferImmediate) setView('options')
    onClearError?.()
    let verification: string | Promise<string> = token
    if (!verification) {
      verification = new Promise<string>((resolve, reject) => { pendingToken.current = { resolve, reject } })
      void verification.catch(() => {})
    }
    onUnlock(preferPasskey ? rememberDays : 0, preferImmediate, verification)
    setToken('')
    pendingReset.current = true
  }
  const connectGoogle = () => {
    setRecoveryConfirmed(false)
    onBeginSetup(recovery)
  }
  const progress = phase === 'google' ? t.login.googleConnecting : phase === 'create' ? t.login.passkeyCreating : phase === 'verify' ? t.login.passkeyVerifying : phase === 'restore' ? t.login.googleRestoring : t.login.passkeyWorking
  const connectingGoogle = busy && phase === 'google'
  const showDrivePrivacy = setup && !recovery && !setupEmail
  const currentStep = !setupEmail ? 0 : phase === 'verify' ? 2 : 1
  const showLocalFolderOption = !restoringSession && !staticPreview && localFolderSupported && !setup && !localGuide && Boolean(onOpenLocalFolder)
  const showStorageTabs = showLocalFolderOption && !options
  const activeStorage: 'drive' | 'local' = !showStorageTabs
    ? (localGuide ? 'local' : 'drive')
    : (error || deviceUnlockExpired)
      ? 'drive'
      : localFolderError
        ? 'local'
        : storageTab
  const selectStorageTab = (next: 'drive' | 'local') => {
    if (next !== activeStorage) onClearError?.()
    setStorageTab(next)
  }
  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, current: 'drive' | 'local') => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      const next = current === 'drive' ? 'local' : 'drive'
      selectStorageTab(next)
      const targetId = next === 'drive' ? 'storage-tab-drive' : 'storage-tab-local'
      document.getElementById(targetId)?.focus()
    }
  }
  const localFolderAction = showLocalFolderOption ? (
    <div
      id="storage-panel-local"
      role={showStorageTabs ? 'tabpanel' : undefined}
      aria-labelledby={showStorageTabs ? 'storage-tab-local' : undefined}
      hidden={showStorageTabs && activeStorage !== 'local'}
      className="storage-panel passkey-local-folder"
    >
      <p className="storage-description">{t.localFolder.localDescription}</p>
      {rememberedLocalFolderName && onReopenLocalFolder ? (
        <>
          <button
            className="btn-signin-google passkey-primary passkey-local-action"
            type="button"
            disabled={busy || localFolderBusy}
            aria-busy={localFolderBusy || undefined}
            onClick={onReopenLocalFolder}
          >
            <Folder size={16} strokeWidth={2} aria-hidden="true" />
            <span>{t.localFolder.reopenAction(rememberedLocalFolderName)}</span>
          </button>
          <div className="passkey-local-subactions">
            <button
              className="btn-use-another-account"
              type="button"
              disabled={busy || localFolderBusy}
              onClick={() => changeView('local')}
            >
              {t.localFolder.howToUse}
            </button>
            <button
              className="btn-use-another-account"
              type="button"
              disabled={busy || localFolderBusy}
              onClick={onOpenLocalFolder}
            >
              {t.localFolder.chooseAnother}
            </button>
            {onForgetLocalFolder && (
              <button
                className="btn-use-another-account"
                type="button"
                disabled={busy || localFolderBusy}
                aria-describedby="local-unlink-note"
                onClick={onForgetLocalFolder}
              >
                {t.localFolder.forgetShort}
              </button>
            )}
          </div>
          {onForgetLocalFolder && <p className="storage-unlink-note" id="local-unlink-note">{t.localFolder.unlinkNote}</p>}
        </>
      ) : (
        <button
          className="btn-signin-google passkey-primary passkey-local-action"
          type="button"
          disabled={busy || localFolderBusy}
          aria-busy={localFolderBusy || undefined}
          onClick={() => changeView('local')}
        >
          <Folder size={16} strokeWidth={2} aria-hidden="true" />
          <span>{t.localFolder.openAction}</span>
        </button>
      )}
      {localFolderError && (
        <p className="session-expired-msg notice notice-error" role="alert">{localFolderError}</p>
      )}
    </div>
  ) : null

  return (
    <section id="top" className="login-screen passkey-gate" aria-labelledby="passkey-gate-title">
      <div className={`login-card passkey-gate-card${showLocalFolderOption ? ' storage-choice' : ''}`}>
        {showLocalFolderOption && !options ? (
          <div className="storage-brand">
            <AppIcon className="login-logo passkey-gate-logo" fetchPriority="high" />
            <span>{t.documentTitle}</span>
          </div>
        ) : !restoringSession && <AppIcon className="login-logo passkey-gate-logo" fetchPriority="high" />}
        {!showLocalFolderOption && !restoringSession && !recovery && !setup && !options && !localGuide && <p className="login-brand">{t.documentTitle}</p>}
        <h1 ref={title} tabIndex={-1} id="passkey-gate-title">
          {restoringSession ? t.login.savedSessionTitle
            : localGuide ? t.localFolder.guideTitle
            : recovery ? t.login.passkeyRecoverySetupTitle
            : setup ? t.login.passkeySetupTitle
            : options ? t.login.passkeyOptionsTitle
            : showLocalFolderOption ? t.localFolder.storageHeading : t.login.landingHeading}
        </h1>
        {restoringSession ? <>
          <p role="status">{savedSessionConnection === 'restoring' ? t.login.savedSessionRestoring : t.login.savedSessionUnavailable}</p>
          <button className="btn-signin-google passkey-primary" type="button" onClick={onRetrySavedSession} disabled={savedSessionConnection === 'restoring'}>{t.login.googleRetry}</button>
        </> : localGuide ? <>
          <p id="passkey-gate-description">{t.localFolder.guideDescription}</p>
          <ol className="passkey-steps" aria-label={t.localFolder.guideTitle}>
            {t.localFolder.guideSteps.map(step => (
              <li key={step.title}>
                <strong>{step.title}</strong>
                <span>{step.body}</span>
              </li>
            ))}
          </ol>
          {localFolderError && (
            <p className="session-expired-msg notice notice-error" role="alert">{localFolderError}</p>
          )}
          <div className="passkey-gate-actions passkey-gate-navigation">
            <button
              className="btn-signin-google passkey-primary passkey-local-primary"
              type="button"
              disabled={localFolderBusy}
              aria-busy={localFolderBusy || undefined}
              aria-describedby="passkey-gate-description"
              onClick={onOpenLocalFolder}
            >
              <Folder size={16} strokeWidth={2} aria-hidden="true" />
              <span>{t.localFolder.chooseFolderPrimary}</span>
            </button>
            <button
              className="btn-use-another-account"
              type="button"
              disabled={localFolderBusy}
              onClick={() => changeView('welcome')}
            >
              {t.login.passkeyBackToSignIn}
            </button>
          </div>
          <details className="passkey-recovery-help passkey-about-help">
            <summary>{t.localFolder.guideDetailsTitle}</summary>
            <ul className="passkey-local-notes">
              {t.localFolder.guideDetailsItems.map((item, i) => <li key={i}>{item}</li>)}
            </ul>
          </details>
        </> : <>
          {(!showLocalFolderOption || options) && <p id="passkey-gate-description">{recovery ? t.login.passkeyRecoveryAccountHelp : setup ? t.login.passkeyDescription : options ? t.login.passkeyOptionsDescription : t.login.passkeySignInDescription}</p>}
          {!setup && deviceUnlockExpired && <p className="passkey-remember-expired notice notice-warning" role="status">{t.login.passkeyRememberExpired(deviceUnlockExpired.days)}</p>}
          {setup && <>
            <ol className="passkey-steps" aria-label={recovery ? t.login.passkeyRecoverySetupTitle : t.login.passkeySetupTitle}>
              {[t.login.passkeyStepGoogle, t.login.passkeyStepCreate, t.login.passkeyStepVerify].map((step, index) => <li key={step} aria-current={currentStep === index ? 'step' : undefined}>{step}</li>)}
            </ol>
            {setupEmail && <>
              <p className="login-account">{t.login.googleAccount}<br /><strong>{setupEmail}</strong></p>
              <p id="passkey-verify-help">{t.login.passkeyVerifyHelp}</p>
              {recovery && <>
                <p id="passkey-recovery-help">{t.login.passkeyRecoveryHelp}</p>
                <p>{t.login.passkeyRecoveryNext}</p>
                <label className="passkey-remember"><input type="checkbox" checked={recoveryConfirmed} disabled={busy} aria-describedby="passkey-recovery-help" onChange={event => setRecoveryConfirmed(event.target.checked)} /><span>{t.login.passkeyRecoveryConfirm}</span></label>
              </>}
            </>}
          </>}
          {error && !(options && error === 'cancelled') && <p className={`session-expired-msg notice${error === 'cancelled' ? '' : ' notice-error'}`} role={error === 'cancelled' ? 'status' : 'alert'}>{authFeedback(error, t.login)}</p>}
          <p className="passkey-progress" role="status">{busy ? progress : ''}</p>
          {!staticPreview && (!setup || setupEmail) && (
            <div className="passkey-gate-turnstile" hidden={showStorageTabs && activeStorage === 'local'}>
              <Turnstile key={setup ? 'register' : 'login'} action={setup ? 'register' : 'login'} onToken={receiveToken} onFailure={verificationError} resetKey={resetKey} language={language} paused={busy} />
            </div>
          )}
          {showStorageTabs && (
            <div className="storage-tabs" role="tablist" aria-label={t.localFolder.storageHeading}>
              <button
                id="storage-tab-drive"
                className="storage-tab"
                type="button"
                role="tab"
                aria-selected={activeStorage === 'drive'}
                aria-controls="storage-panel-drive"
                tabIndex={activeStorage === 'drive' ? 0 : -1}
                onClick={() => selectStorageTab('drive')}
                onKeyDown={event => onTabKeyDown(event, 'drive')}
              >
                <Cloud size={15} aria-hidden="true" />
                <span>Google Drive</span>
              </button>
              <button
                id="storage-tab-local"
                className="storage-tab"
                type="button"
                role="tab"
                aria-selected={activeStorage === 'local'}
                aria-controls="storage-panel-local"
                tabIndex={activeStorage === 'local' ? 0 : -1}
                onClick={() => selectStorageTab('local')}
                onKeyDown={event => onTabKeyDown(event, 'local')}
              >
                <Folder size={15} aria-hidden="true" />
                <span>{t.localFolder.localTitle}</span>
              </button>
            </div>
          )}
          <div
            id={showStorageTabs ? 'storage-panel-drive' : undefined}
            role={showStorageTabs ? 'tabpanel' : undefined}
            aria-labelledby={showStorageTabs ? 'storage-tab-drive' : undefined}
            hidden={showStorageTabs && activeStorage !== 'drive'}
            className={showLocalFolderOption ? 'storage-panel passkey-drive-folder' : undefined}
          >
            {showStorageTabs && (
              <p id={options ? undefined : 'passkey-gate-description'} className="storage-description">{t.localFolder.driveDescription}</p>
            )}
            <div className="passkey-gate-actions passkey-gate-navigation">
              {setup ? <>
                {showDrivePrivacy && (
                  <div id="passkey-drive-privacy">
                    <h2>{t.login.passkeyDrivePrivacyTitle}</h2>
                    <p>{t.login.passkeyDrivePrivacy}</p>
                    <p>{t.login.passkeyDriveScope}</p>
                  </div>
                )}
                <button className="btn-signin-google passkey-primary" type="button" disabled={staticPreview || busy || (!!setupEmail && verificationFailed) || (!!setupEmail && !token) || (recovery && !!setupEmail && !recoveryConfirmed)}
                  aria-describedby={setupEmail ? 'passkey-verify-help' : showDrivePrivacy ? 'passkey-gate-description passkey-drive-privacy' : 'passkey-gate-description'}
                  aria-busy={busy}
                  onClick={() => setupEmail ? (onSetup(0, recovery, token), setToken(''), pendingReset.current = true) : connectGoogle()}>
                  {setupEmail ? (recovery ? t.login.passkeyRecoveryCreate : t.login.passkeySetup) : t.login.passkeyConnectGoogle}
                </button>
                {setupEmail && <button className="btn-use-another-account" type="button" disabled={busy} onClick={connectGoogle}>{t.login.passkeyChooseGoogle}</button>}
                <button className="btn-use-another-account" type="button"
                  disabled={staticPreview || (busy && !connectingGoogle)}
                  onClick={connectingGoogle ? onCancelSetup : () => changeView('welcome')}>
                  {connectingGoogle ? t.common.cancel : t.login.passkeyBackToSignIn}
                </button>
              </> : preferPasskey ? <>
                <button className="btn-signin-google passkey-primary" type="button" disabled={staticPreview || busy || verificationFailed}
                  aria-describedby="passkey-gate-description"
                  aria-busy={busy}
                  onClick={() => unlock(!options)}>
                  {t.login.passkeyUnlock}
                </button>
                <button className="passkey-secondary" type="button" disabled={staticPreview || busy} onClick={() => changeView('setup')}>
                  {t.login.passkeyFirstTime}
                </button>
                <RememberDeviceChoice value={rememberDays} onChange={setRememberChoice} disabled={staticPreview || busy} />
                {!showLocalFolderOption && onTryDemo && (
                  <button className="btn-use-another-account passkey-demo-link" type="button" disabled={staticPreview || busy} onClick={onTryDemo}>
                    {t.login.tryDemo}
                  </button>
                )}
              </> : <>
                <button className="btn-signin-google passkey-primary" type="button" disabled={staticPreview || busy}
                  aria-describedby="passkey-gate-description"
                  onClick={() => changeView('setup')}>
                  {t.login.passkeyFirstTime}
                </button>
                {!showLocalFolderOption && onTryDemo && (
                  <button className="passkey-secondary passkey-demo-action" type="button" disabled={staticPreview || busy} onClick={onTryDemo}>
                    {t.login.tryDemo}
                  </button>
                )}
                <div className="passkey-returning-row">
                  <span className="passkey-returning-hint">{t.login.passkeyReturningHint}</span>
                  <button className="btn-use-another-account passkey-returning-action" type="button" disabled={staticPreview || busy || verificationFailed}
                    aria-busy={busy}
                    onClick={() => unlock(false)}>
                    {t.login.passkeyUnlock}
                  </button>
                </div>
              </>}
            </div>
            {setup && !recovery && (
              <details className="passkey-recovery-help passkey-about-help">
                <summary>{t.login.passkeyAboutTitle}</summary>
                <h2>{t.login.passkeyAboutWhatTitle}</h2>
                <p>{t.login.passkeyAboutWhatBody}</p>
                <h2>{t.login.passkeyAboutWhyTitle}</h2>
                <p>{t.login.passkeyAboutWhyBody}</p>
              </details>
            )}
            {!setup && (
              <details className="passkey-recovery-help">
                <summary>{t.login.passkeyRecoveryTitle}</summary>
                <h2>{t.login.passkeyOtherDeviceTitle}</h2>
                <p>{t.login.passkeyOtherDeviceHelp}</p>
                <button type="button" className="btn-use-another-account" disabled={staticPreview || busy || verificationFailed} onClick={() => unlock(false)}>{t.login.passkeyOtherDeviceAction}</button>
                <h2>{t.login.passkeyLostTitle}</h2>
                <p>{t.login.passkeyRecoveryAccountHelp}</p>
                <button type="button" className="btn-use-another-account" disabled={staticPreview || busy} onClick={() => changeView('recovery')}>{t.login.passkeyRecoveryStart}</button>
              </details>
            )}
            {error && !(options && error === 'cancelled') && onClearError && <button className="passkey-error-dismiss" type="button" onClick={() => { if (options) setView('options'); onClearError() }}>{t.common.close}</button>}
          </div>
          {localFolderAction}
          {showLocalFolderOption && onTryDemo && (
            <div className="storage-demo">
              <button className="btn-use-another-account" type="button" disabled={busy || localFolderBusy} onClick={onTryDemo}>
                {t.localFolder.demoAction}
              </button>
            </div>
          )}
        </>}
        <p className="login-footer">
          <a href="#about">{t.login.aboutLinger}</a>
          <a href="/blog/" target="_blank" rel="noopener noreferrer">{t.login.blog}</a>
          <a href="/privacy" target="_blank" rel="noopener noreferrer">{t.login.privacyPolicy}</a>
          <a href="/terms-of-service" target="_blank" rel="noopener noreferrer">{t.login.termsOfService}</a>
        </p>
        <LoginLanguageSwitcher disabled={staticPreview} />
      </div>
      {!restoringSession && !setup && !options && !localGuide && (
        <a className="landing-scroll-cue" href="#screenshots">
          <span>{t.login.scrollToDetails}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </a>
      )}
    </section>
  )
}
