import { logClientError } from '../lib/clientLog'
import { useState, useEffect, useCallback, useRef } from 'react'
import { startSignIn, checkSession, revokeSession, refreshGoogleCredentials, clearPendingGoogleCredential, hasPendingGoogleCredential, getPendingGoogleCredentialRemainingMs } from '../api/auth'
import { accountIdentity, announceAccount, getAccountSnapshot, invalidateAccount, matchesAuthEventAccount, readAuthEvent, setActiveAccount, subscribeAccountChanges } from '../lib/accountSession'
import { clearOAuthCredentials, getOAuthCredentials } from '../lib/oauthCredentials'
import { clearVaultKey, getVaultRevision, getVaultUserId } from '../lib/passkeyVault'
import { addPasskey as addPasskeyCredential, loginWithPasskey, registerPasskey } from '../api/passkeys'
import { clearTabSession, enableTabSession, restoreTabSession } from '../lib/tabSession'
import type { RememberDays, RestoredDeviceAccount } from '../lib/tabSession'
import { broadcastVaultLock, subscribeVaultHandoff } from '../lib/vaultHandoff'
import { authFeedbackCode } from '../lib/authFeedback'
import type { PasskeyPhase } from '../lib/authFeedback'
import { hasRegisteredPasskey } from '../lib/passkeyRegistrationHistory'
import { clearSeen } from '../utils/serendipitySeen'

export type AuthStatus = 'initializing' | 'signedOut' | 'signedIn'

export type AuthErrorCode = 'sign_in_failed' | 'account_mismatch' | 'cancelled' | 'network' | 'popup_blocked'
export type GoogleConnection = 'idle' | 'restoring' | 'unavailable' | 'required'
export type SavedSessionConnection = Exclude<GoogleConnection, 'required'>
export interface ExpiredDeviceUnlock { days: 1 | 7 | null }

interface StartupPreview extends RestoredDeviceAccount {
  date: string
  owner: string
  content: string
}

interface SignInOptions {
  selectAccount?: boolean
  expectedGoogleSub?: string | null
}

export interface AuthState {
  status: AuthStatus
  tokenExpired: boolean
  /** True while a silent credential refresh is still deciding whether the expiry is real. */
  expiryRecovering: boolean
  hadSession: boolean
  startupPreview: StartupPreview | null
  dismissStartupPreview: () => void
  email: string | null
  googleSub: string | null
  googleClientId: string | null
  authError: AuthErrorCode | null
  signingIn: boolean
  clearAuthError: () => void
  signIn: (options?: SignInOptions) => void
  signOut: () => void
  handleExpired: () => void
  retryAfterExpired: (selectAccount?: boolean) => void
  vaultStatus: 'locked' | 'unlocked' | 'unsupported'
  vaultBusy: boolean
  vaultError: string | null
  vaultUserId: string | null
  vaultPhase: PasskeyPhase | null
  googleConnection: GoogleConnection
  retryGoogleConnection: () => Promise<void>
  savedSessionConnection: SavedSessionConnection
  retrySavedSession: () => void
  rememberDeviceRetry: 1 | 7 | null
  dismissRememberDevice: () => void
  deviceUnlockExpired: ExpiredDeviceUnlock | null
  setupPasskey: (remember?: RememberDays, recovery?: boolean, token?: string) => Promise<void>
  setupEmail: string | null
  beginSetup: (recovery?: boolean) => void
  cancelSetup: () => void
  unlockPasskey: (remember?: RememberDays, preferImmediate?: boolean, token?: string | Promise<string>) => Promise<void>
  addPasskey: () => Promise<void>
  lockVault: () => void
  clearVaultError: () => void
}

const KNOWN_AUTH_ERROR_CODES: readonly AuthErrorCode[] = ['sign_in_failed', 'account_mismatch']

function rememberSession(signedIn: boolean): void {
  try { localStorage.setItem('linger_had_session', String(signedIn)) } catch { /* Tracking must not prevent authentication changes. */ }
}

export function useAuth(startupDate?: string, options?: { skipInitialCheck?: boolean }): AuthState {
  const skipInitialCheck = options?.skipInitialCheck === true
  const [status, setStatus] = useState<AuthStatus>('initializing')
  const [tokenExpired, setTokenExpired] = useState(false)
  // A 401 often only means the access token lapsed while the PWA was suspended
  // (timers do not run in the background). Hide the reconnect modal until the
  // silent refresh has actually failed, so it does not flash on resume.
  const [expiryRecovering, setExpiryRecovering] = useState(false)
  const tokenExpiredRef = useRef(false)
  const requestCredentialRefresh = useRef<(() => Promise<void>) | null>(null)
  const [email, setEmail] = useState<string | null>(null)
  const [googleSub, setGoogleSub] = useState<string | null>(null)
  const [googleClientId, setGoogleClientId] = useState<string | null>(null)
  const [hadSession] = useState<boolean>(
    () => { try { return localStorage.getItem('linger_had_session') === 'true' } catch { return false } }
  )
  const [startupPreview, setStartupPreview] = useState<StartupPreview | null>(null)
  const dismissStartupPreview = useCallback(() => setStartupPreview(null), [])
  const [authError, setAuthError] = useState<AuthErrorCode | null>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [vaultStatus, setVaultStatus] = useState<'locked' | 'unlocked' | 'unsupported'>('locked')
  const [vaultBusy, setVaultBusy] = useState(false)
  const [vaultError, setVaultError] = useState<string | null>(null)
  const [vaultUserId, setVaultUserId] = useState<string | null>(null)
  const [setupEmail, setSetupEmail] = useState<string | null>(null)
  const [vaultPhase, setVaultPhase] = useState<PasskeyPhase | null>(null)
  const [googleConnection, setGoogleConnection] = useState<GoogleConnection>('idle')
  const [savedSessionConnection, setSavedSessionConnection] = useState<SavedSessionConnection>('idle')
  const [restoreAttempt, setRestoreAttempt] = useState(0)
  const retrySavedSession = useCallback(() => {
    setSavedSessionConnection('restoring')
    setRestoreAttempt(attempt => attempt + 1)
  }, [])
  const [rememberDeviceRetry, setRememberDeviceRetry] = useState<1 | 7 | null>(null)
  const dismissRememberDevice = useCallback(() => {
    setRememberDeviceRetry(null)
  }, [])
  // Set when automatic unlock aged out, so the gate can explain the re-prompt
  // and re-offer the same window instead of looking like it forgot the choice.
  const [deviceUnlockExpired, setDeviceUnlockExpired] = useState<ExpiredDeviceUnlock | null>(null)
  const googleRetryInFlight = useRef(false)
  const vaultRevision = useRef(0)
  const vaultOperation = useRef<AbortController | null>(null)
  const authRevision = useRef(0)
  const restoring = useRef(true)
  // Only skip forced consent after a refresh has proved the stored credential works.
  const needsGoogleCredential = useRef(true)

  const lockVaultLocal = useCallback(() => {
    setStartupPreview(null)
    setRememberDeviceRetry(null)
    setDeviceUnlockExpired(null)
    setGoogleConnection('idle')
    setSavedSessionConnection('idle')
    setVaultPhase(null)
    needsGoogleCredential.current = true
    vaultRevision.current++
    vaultOperation.current?.abort()
    vaultOperation.current = null
    clearVaultKey()
    clearOAuthCredentials()
    clearPendingGoogleCredential()
    setSetupEmail(null)
    setVaultUserId(null)
    setVaultStatus('locked')
    setVaultBusy(false)
  }, [])

  const retryGoogleConnection = useCallback(async () => {
    const userId = getVaultUserId()
    if (!userId || googleRetryInFlight.current) return
    googleRetryInFlight.current = true
    const authVersion = authRevision.current
    const vaultVersion = vaultRevision.current
    const isCurrent = () => {
      if (authVersion !== authRevision.current || vaultVersion !== vaultRevision.current) return false
      if (userId === getVaultUserId()) return true
      if (!getVaultUserId()) {
        void clearTabSession({ keepCookie: true })
        setVaultUserId(null)
        setVaultStatus('locked')
        setStatus('signedOut')
        setGoogleConnection('idle')
      }
      return false
    }
    setGoogleConnection('restoring')
    try {
      // Setup may have been interrupted before the verified Google identity
      // was linked to the new vault. Complete that step before saving its token.
      if (hasPendingGoogleCredential()) await checkSession({ failOnUnavailable: true })
      if (!isCurrent()) return
      const refreshed = await refreshGoogleCredentials()
      if (!isCurrent()) return
      needsGoogleCredential.current = !refreshed
      const info = await checkSession({ failOnUnavailable: true })
      if (!isCurrent()) return
      setGoogleConnection(info.signedIn ? 'idle' : 'required')
      if (!info.signedIn) return
      const account = accountIdentity(info)
      if (account) { setActiveAccount(account, false, info.email); announceAccount(account) }
      rememberSession(true)
      setEmail(info.email)
      setGoogleSub(info.googleSub)
      setGoogleClientId(info.googleClientId)
      setStatus('signedIn')
      setTokenExpired(false)
    } catch {
      if (isCurrent()) setGoogleConnection('unavailable')
    } finally { googleRetryInFlight.current = false }
  }, [])

  useEffect(() => {
    clearSeen()
    const unsubscribe = subscribeAccountChanges(event => {
      setStartupPreview(preview => preview && matchesAuthEventAccount(event.account, accountIdentity(preview)) ? preview : null)
      // Initial session restoration checks the event again after the response;
      // two tabs restoring the same account must not sign each other out.
      if (restoring.current && event.account !== null) return
      if (event.account === null || !matchesAuthEventAccount(event.account, getAccountSnapshot().account)) invalidateAccount()
    }, () => {
      setStartupPreview(null)
      authRevision.current++
      needsGoogleCredential.current = true
      restoring.current = false
      rememberSession(false)
      vaultRevision.current++
      vaultOperation.current?.abort()
      vaultOperation.current = null
      clearVaultKey()
      void clearTabSession({ keepCookie: true })
      clearPendingGoogleCredential()
      setVaultUserId(null)
      setVaultStatus('locked')
      setVaultBusy(false)
      setStatus('signedOut')
      setTokenExpired(false)
      setAuthError(null)
      setSigningIn(false)
      setGoogleConnection('idle')
      setSavedSessionConnection('idle')
      setVaultPhase(null)
      setRememberDeviceRetry(null)
      setDeviceUnlockExpired(null)
    })
    return unsubscribe
  }, [])

  useEffect(() => subscribeVaultHandoff({
    respondToRequests: true,
    onLocked: () => {
      invalidateAccount()
    },
  }), [])

  useEffect(() => {
    const clearOnPageExit = () => {
      setStartupPreview(null)
      vaultOperation.current?.abort()
      vaultOperation.current = null
      clearVaultKey()
      clearOAuthCredentials()
      clearPendingGoogleCredential()
    }
    const resetAfterHistoryRestore = (event: PageTransitionEvent) => {
      // A bfcache restore keeps React state, although pagehide discarded keys.
      // Re-enter the unlock flow instead of leaving an unusable signed-in view.
      if (event.persisted) window.location.reload()
    }
    window.addEventListener('pagehide', clearOnPageExit)
    window.addEventListener('pageshow', resetAfterHistoryRestore)
    return () => {
      window.removeEventListener('pagehide', clearOnPageExit)
      window.removeEventListener('pageshow', resetAfterHistoryRestore)
    }
  }, [])

  // Pick up an OAuth failure once and remove it from copied/reloaded URLs.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const code = params.get('auth_error')
    if (!code) return
    if ((KNOWN_AUTH_ERROR_CODES as string[]).includes(code)) {
      setAuthError(code as AuthErrorCode)
    }
    params.delete('auth_error')
    const newSearch = params.toString()
    window.history.replaceState(null, '', window.location.pathname + (newSearch ? `?${newSearch}` : '') + window.location.hash)
  }, [])

  const clearAuthError = useCallback(() => {
    setAuthError(null)
  }, [])

  useEffect(() => {
    // Dev-only: ?preview-auth bypasses the session check for local UI work.
    // import.meta.env.DEV is replaced with `false` in production builds so
    // this block is dead code outside the dev server.
    if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('preview-auth')) {
      setActiveAccount(accountIdentity({ email: 'preview@example.com' }))
      restoring.current = false
      setStatus('signedIn')
      setEmail('preview@example.com')
      return
    }
    if (skipInitialCheck) {
      restoring.current = false
      setStatus('signedOut')
      return
    }
    let cancelled = false
    let connectionUnavailable = false
    const revision = authRevision.current
    const startedEvent = readAuthEvent()?.id
    const isCurrent = () => !cancelled && revision === authRevision.current
    restoring.current = true
    let previewPending = true
    const showCachedEntry = (account: RestoredDeviceAccount) => {
      if (!hadSession || !startupDate) return
      const keyRevision = getVaultRevision()
      const canShowPreview = () => {
        const event = readAuthEvent()
        return previewPending && isCurrent() && getVaultRevision() === keyRevision &&
          (!event || matchesAuthEventAccount(event.account, accountIdentity(account)))
      }
      if (!canShowPreview()) return
      void import('../lib/secureCache').then(async ({ readStartupCachedEntry }) => {
        if (!canShowPreview()) return
        const entry = await readStartupCachedEntry(account, startupDate)
        if (entry && canShowPreview()) setStartupPreview({ ...account, ...entry, date: startupDate })
      }).catch(() => {})
    }
    restoreTabSession(isCurrent, showCachedEntry, days => {
      if (isCurrent()) setDeviceUnlockExpired({ days })
    }).then(async restored => {
      if (!isCurrent() || restored === 'unavailable') return null
      if (restored === 'restored') {
        try {
          const refreshed = await refreshGoogleCredentials()
          if (!cancelled && revision === authRevision.current) {
            needsGoogleCredential.current = !refreshed
            setGoogleConnection(refreshed ? 'idle' : 'required')
          }
        } catch {
          connectionUnavailable = true
          if (!cancelled && revision === authRevision.current) setGoogleConnection('unavailable')
        }
      }
      return checkSession({ failOnUnavailable: true }).catch(() => {
        connectionUnavailable = true
        if (!cancelled && revision === authRevision.current && getVaultUserId()) setGoogleConnection('unavailable')
        return { signedIn: false, email: null, googleSub: null, googleClientId: null, userId: null }
      })
    }).then(info => {
      previewPending = false
      if (!isCurrent()) return
      const activeVaultUser = getVaultUserId()
      setStartupPreview(preview => preview && info?.signedIn && info.googleSub === preview.googleSub &&
        activeVaultUser === preview.userId && info.email?.trim().toLowerCase() === preview.owner.trim().toLowerCase() ? preview : null)
      const account = info?.signedIn ? accountIdentity(info) : null
      const latest = readAuthEvent()
      if (latest && latest.id !== startedEvent && !matchesAuthEventAccount(latest.account, account)) {
        invalidateAccount()
        return
      }
      restoring.current = false
      if (!info) {
        setSavedSessionConnection('unavailable')
        setStatus('signedOut')
        return
      }
      setSavedSessionConnection('idle')
      if (activeVaultUser) {
        setVaultUserId(activeVaultUser)
        setVaultStatus('unlocked')
      } else {
        setVaultUserId(null)
        setVaultStatus('locked')
      }
      setActiveAccount(account, !info.signedIn && !connectionUnavailable, info.email)
      if (account) announceAccount(account)
      if (!connectionUnavailable || info.signedIn) rememberSession(info.signedIn)
      if (!info.signedIn) {
        if (!connectionUnavailable) clearOAuthCredentials()
      }
      setStatus(info.signedIn ? 'signedIn' : 'signedOut')
      setEmail(info.email)
      setGoogleSub(info.googleSub)
      setGoogleClientId(info.googleClientId)
    })
    return () => { cancelled = true }
  }, [hadSession, restoreAttempt, skipInitialCheck, startupDate])

  useEffect(() => {
    if (status !== 'signedIn' || !vaultUserId || !googleSub || !email) return
    let current = true
    void import('../lib/secureCache').then(({ rememberStartupCacheOwner }) => {
      if (current) return rememberStartupCacheOwner(googleSub)
    }).catch(() => {})
    return () => { current = false }
  }, [status, vaultUserId, googleSub, email])

  useEffect(() => {
    if (savedSessionConnection !== 'unavailable') return
    const timer = window.setTimeout(retrySavedSession, 30_000)
    window.addEventListener('online', retrySavedSession)
    return () => { window.clearTimeout(timer); window.removeEventListener('online', retrySavedSession) }
  }, [savedSessionConnection, retrySavedSession])

  const signIn = useCallback((options: SignInOptions = {}) => {
    setStartupPreview(null)
    const revision = ++authRevision.current
    restoring.current = false
    setAuthError(null)
    setSigningIn(true)
    const pendingSignIn = startSignIn({ selectAccount: Boolean(options.selectAccount), renew: needsGoogleCredential.current })
    // Do not retain the previous Google credentials during account switching.
    pendingSignIn.then(async info => {
      if (revision !== authRevision.current) return
      const unlockedUserId = getVaultUserId()
      if (info.userId && unlockedUserId && info.userId !== unlockedUserId) {
        clearVaultKey()
        void clearTabSession({ keepCookie: true })
        setVaultUserId(null)
        setVaultStatus('locked')
        throw new Error('vault_account_mismatch')
      }
      if (options.expectedGoogleSub !== undefined && info.googleSub !== options.expectedGoogleSub) {
        clearOAuthCredentials()
        clearVaultKey()
        void clearTabSession({ keepCookie: true })
        setVaultUserId(null)
        setVaultStatus('locked')
        throw new Error('account_mismatch')
      }
      const account = accountIdentity(info)
      if (!account) throw new Error('Google sign-in did not return an account')
      if (hasPendingGoogleCredential()) {
        const refreshed = await refreshGoogleCredentials(true).catch(() => false)
        if (revision !== authRevision.current) return
        needsGoogleCredential.current = !refreshed
      }
      if (revision !== authRevision.current) return
      setActiveAccount(account, getAccountSnapshot().account !== account, info.email)
      announceAccount(account)
      rememberSession(true)
      setEmail(info.email)
      setGoogleSub(info.googleSub)
      setGoogleClientId(info.googleClientId)
      setTokenExpired(false)
      setStatus('signedIn')
      setSigningIn(false)
      setGoogleConnection('idle')
    }).catch(error => {
      if (revision !== authRevision.current) return
      // Cancelling Google consent does not lose the already-unlocked passkey.
      // Account invalidation and actual vault mismatches clear it separately.
      if (!getVaultUserId()) {
        setVaultUserId(null)
        setVaultStatus('locked')
      }
      setSigningIn(false)
      const code = authFeedbackCode(error)
      if (code === 'network' && getVaultUserId()) setGoogleConnection('unavailable')
      setAuthError(['account_mismatch', 'cancelled', 'network', 'popup_blocked'].includes(code) ? code as AuthErrorCode : 'sign_in_failed')
      if (code === 'verification_failed') logClientError('google_sign_in', error)
    })
  }, [])

  const beginSetup = useCallback((recovery = false) => {
    const revision = ++authRevision.current
    restoring.current = false
    setVaultBusy(true)
    setVaultError(null)
    setSetupEmail(null)
    setVaultPhase('google')
    const controller = new AbortController()
    vaultOperation.current?.abort()
    vaultOperation.current = controller
    void startSignIn({ setup: true, selectAccount: true, signal: controller.signal }).then(async info => {
      if (revision !== authRevision.current) return
      if (!info.email) throw new Error('Google did not return an email address')
      const registered = !recovery && await hasRegisteredPasskey(info.email)
      if (revision !== authRevision.current) return
      if (registered) {
        clearOAuthCredentials()
        clearPendingGoogleCredential()
        setVaultError('already_registered')
        return
      }
      setSetupEmail(info.email)
    }).catch(error => {
      if (revision === authRevision.current) setVaultError(authFeedbackCode(error))
    }).finally(() => {
      if (vaultOperation.current === controller) vaultOperation.current = null
      if (revision === authRevision.current) { setVaultBusy(false); setVaultPhase(null) }
    })
  }, [])

  const cancelSetup = useCallback(() => {
    authRevision.current++
    vaultOperation.current?.abort()
    vaultOperation.current = null
    setVaultBusy(false)
    setVaultPhase(null)
    clearOAuthCredentials()
    clearPendingGoogleCredential()
    setSetupEmail(null)
    setVaultError(null)
  }, [])

  const runVaultAction = useCallback(async (action: 'setup' | 'unlock' | 'add', remember: RememberDays = 0, preferImmediate = false, recovery = false, token?: string | Promise<string>) => {
    if (action !== 'add') {
      setStartupPreview(null)
      // Explicit authentication supersedes startup restoration. A delayed
      // response must not invalidate the account unlocked by this operation.
      authRevision.current++
      restoring.current = false
      setSavedSessionConnection('idle')
      setRememberDeviceRetry(null)
      setStatus(current => current === 'initializing' ? 'signedOut' : current)
    }
    const revision = ++vaultRevision.current
    vaultOperation.current?.abort()
    const controller = new AbortController()
    vaultOperation.current = controller
    setVaultBusy(true)
    setVaultError(null)
    const onPhase = (phase: PasskeyPhase) => { if (revision === vaultRevision.current) setVaultPhase(phase) }
    try {
      if (action === 'setup') {
        if (!setupEmail) throw new Error('Connect Google before creating a passkey')
        const result = await registerPasskey(controller.signal, setupEmail, onPhase, recovery, typeof token === 'string' ? token : undefined, remember || undefined)
        if (revision !== vaultRevision.current) { if (getVaultUserId() === result.userId) clearVaultKey(); return }
        setVaultUserId(result.userId)
      } else if (action === 'unlock') {
        const result = await loginWithPasskey(controller.signal, preferImmediate, token, remember || undefined)
        if (revision !== vaultRevision.current) { if (getVaultUserId() === result.userId) clearVaultKey(); return }
        setVaultUserId(result.userId)
      } else if (action === 'add') {
        const userId = getVaultUserId()
        if (!userId) throw new Error('Unlock the vault before adding another passkey')
        await addPasskeyCredential(userId, controller.signal, email, onPhase)
        if (revision !== vaultRevision.current) return
      }
      if (action !== 'add') {
        setDeviceUnlockExpired(null)
        if (remember) {
          void enableTabSession(remember).catch(() => {
            if (revision === vaultRevision.current && getVaultUserId()) setRememberDeviceRetry(remember)
          })
        } else {
          const userId = getVaultUserId()
          if (userId) void clearTabSession({ userId })
        }
        if (action === 'unlock') {
          onPhase('restore')
          await retryGoogleConnection()
          if (revision !== vaultRevision.current) return
          if (!getVaultUserId()) return
          setVaultStatus('unlocked')
          return
        }
        let info
        let refreshed = false
        try {
          onPhase('restore')
          info = await checkSession({ failOnUnavailable: true })
          if (info.signedIn) {
            refreshed = await refreshGoogleCredentials(true).catch(() => false)
            if (revision !== vaultRevision.current) return
            needsGoogleCredential.current = !refreshed
            info = await checkSession({ failOnUnavailable: true })
          }
        } catch {
          if (revision === vaultRevision.current) {
            setGoogleConnection('unavailable')
            setVaultStatus('unlocked')
            setSetupEmail(null)
          }
          return
        }
        if (revision !== vaultRevision.current) return
        setSetupEmail(null)
        setVaultStatus('unlocked')
        if (info.signedIn) {
          const account = accountIdentity(info)
          if (account) { setActiveAccount(account, false, info.email); announceAccount(account) }
          rememberSession(true)
          setEmail(info.email)
          setGoogleSub(info.googleSub)
          setGoogleClientId(info.googleClientId)
          setGoogleConnection(hasPendingGoogleCredential() ? 'unavailable' : 'idle')
          setStatus('signedIn')
          setTokenExpired(false)
        } else {
          setGoogleConnection(refreshed ? 'unavailable' : 'required')
        }
      } else setVaultStatus('unlocked')
    } catch (error) {
      if (revision === vaultRevision.current) {
        if (action !== 'add') {
          clearVaultKey()
          setVaultUserId(null)
          setVaultStatus('locked')
        }
        const code = authFeedbackCode(error)
        setVaultError(code)
        if (action !== 'add' && code === 'unsupported') setVaultStatus('unsupported')
      }
    } finally {
      if (vaultOperation.current === controller) vaultOperation.current = null
      if (revision === vaultRevision.current) { setVaultBusy(false); setVaultPhase(null) }
    }
  }, [email, setupEmail, retryGoogleConnection])

  const setupPasskey = useCallback((remember: RememberDays = 0, recovery = false, token?: string) => runVaultAction('setup', remember, false, recovery, token), [runVaultAction])
  const unlockPasskey = useCallback((remember: RememberDays = 0, preferImmediate = false, token?: string | Promise<string>) => runVaultAction('unlock', remember, preferImmediate, false, token), [runVaultAction])
  const addPasskey = useCallback(() => runVaultAction('add'), [runVaultAction])
  const lockVault = useCallback(() => {
    const userId = getVaultUserId()
    lockVaultLocal()
    if (userId) void clearTabSession({ userId })
    broadcastVaultLock(userId ?? undefined)
  }, [lockVaultLocal])
  const clearVaultError = useCallback(() => setVaultError(null), [])

  const signOut = useCallback(() => {
    setStartupPreview(null)
    setRememberDeviceRetry(null)
    setDeviceUnlockExpired(null)
    setGoogleConnection('idle')
    setSavedSessionConnection('idle')
    setVaultPhase(null)
    needsGoogleCredential.current = true
    const account = getAccountSnapshot().account
    const userId = getVaultUserId()
    if (userId) {
      void clearTabSession({ userId })
      broadcastVaultLock(userId)
    }
    revokeSession().then(() => {
      // A delayed logout completion must not clear a newly signed-in account.
      const latest = readAuthEvent()
      if (getAccountSnapshot().account === null && (!latest || matchesAuthEventAccount(latest.account, account))) announceAccount(null)
    }).catch(() => {})
    vaultRevision.current++
    vaultOperation.current?.abort()
    vaultOperation.current = null
    clearVaultKey()
    setVaultUserId(null)
    setVaultStatus('locked')
    setVaultBusy(false)
    authRevision.current++
    restoring.current = false
    setActiveAccount(null, true)
    rememberSession(false)
    setStatus('signedOut')
    setTokenExpired(false)
    setAuthError(null)
    setSigningIn(false)
  }, [])

  const markExpired = useCallback((recover: boolean) => {
    clearOAuthCredentials()
    if (recover && !tokenExpiredRef.current) setExpiryRecovering(true)
    if (!recover) setExpiryRecovering(false)
    tokenExpiredRef.current = true
    setTokenExpired(true)
  }, [])
  const handleExpired = useCallback(() => markExpired(true), [markExpired])

  useEffect(() => {
    tokenExpiredRef.current = tokenExpired
    if (!tokenExpired) setExpiryRecovering(false)
  }, [tokenExpired])

  useEffect(() => {
    if (!expiryRecovering) return
    // Never hide the modal indefinitely if no refresh attempt can run.
    const timer = setTimeout(() => setExpiryRecovering(false), 15_000)
    return () => clearTimeout(timer)
  }, [expiryRecovering])

  useEffect(() => {
    if (status !== 'signedOut' || vaultStatus !== 'unlocked' || googleConnection !== 'unavailable') return
    const retry = () => { void retryGoogleConnection() }
    const timer = setTimeout(retry, 30_000)
    window.addEventListener('online', retry)
    return () => { clearTimeout(timer); window.removeEventListener('online', retry) }
  }, [status, vaultStatus, googleConnection, retryGoogleConnection])

  useEffect(() => {
    if (status !== 'signedIn' || vaultStatus !== 'unlocked' || signingIn) return
    let stopped = false
    let inFlight = false
    let rejected = false
    const revision = authRevision.current
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      if (stopped || inFlight || rejected || revision !== authRevision.current) return
      clearTimeout(timer)
      inFlight = true
      try {
        const refreshed = await refreshGoogleCredentials()
        if (stopped || revision !== authRevision.current) return
        if (refreshed) {
          needsGoogleCredential.current = false
          tokenExpiredRef.current = false
          setTokenExpired(false)
          setExpiryRecovering(false)
          setGoogleConnection('idle')
          schedule()
        } else {
          needsGoogleCredential.current = true
          rejected = true
          setGoogleConnection('required')
          markExpired(false)
        }
      } catch {
        if (stopped || revision !== authRevision.current) return
        setGoogleConnection('unavailable')
        setExpiryRecovering(false)
        // A temporary outage does not invalidate the saved Google authorization.
        timer = setTimeout(refresh, 30_000)
      } finally { inFlight = false }
    }
    const schedule = () => {
      const credentials = getOAuthCredentials()
      const delay = credentials ? credentials.expiresAt - Date.now() - 60_000 : 1000
      const pendingRemaining = getPendingGoogleCredentialRemainingMs()
      const nextDelay = pendingRemaining !== null
        ? Math.min(30_000, delay, pendingRemaining - 5_000)
        : delay
      timer = setTimeout(refresh, Math.max(1000, nextDelay))
    }
    const onOnline = () => { void refresh() }
    // Timers are frozen while an installed PWA is in the background; renew a
    // lapsed or nearly expired token as soon as the app becomes visible again.
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      const credentials = getOAuthCredentials()
      if (!credentials || credentials.expiresAt - Date.now() < 60_000) void refresh()
    }
    requestCredentialRefresh.current = refresh
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('pageshow', onVisible)
    schedule()
    return () => {
      stopped = true
      requestCredentialRefresh.current = null
      clearTimeout(timer)
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('pageshow', onVisible)
    }
  }, [status, vaultStatus, signingIn, markExpired])

  // A Drive 401 can arrive while a resume refresh is already in flight.
  // Request recovery without restarting the effect that owns the refresh.
  useEffect(() => {
    if (tokenExpired) void requestCredentialRefresh.current?.()
  }, [status, vaultStatus, signingIn, tokenExpired])

  const retryAfterExpired = useCallback((selectAccount = false) => {
    signIn({ selectAccount, expectedGoogleSub: googleSub })
  }, [googleSub, signIn])

  return { status, tokenExpired, expiryRecovering, hadSession, startupPreview, dismissStartupPreview, email, googleSub, googleClientId, authError, signingIn, clearAuthError, signIn, signOut, handleExpired, retryAfterExpired, vaultStatus, vaultBusy, vaultError, vaultUserId, vaultPhase, googleConnection, retryGoogleConnection, savedSessionConnection, retrySavedSession, rememberDeviceRetry, dismissRememberDevice, deviceUnlockExpired, setupPasskey, setupEmail, beginSetup, cancelSetup, unlockPasskey, addPasskey, lockVault, clearVaultError }
}
