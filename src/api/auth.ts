import { accountRequest, invalidateAccount } from '../lib/accountSession'
import { clearOAuthCredentials, getAccessToken, getIdToken, setOAuthCredentials, type OAuthCredentials } from '../lib/oauthCredentials'
import { clearVaultKey, getVaultRevision, getVaultUserId, setVaultKeyHeader } from '../lib/passkeyVault'
import { AuthFlowError } from '../lib/authFeedback'
import { rememberPasskeyRegistration } from '../lib/passkeyRegistrationHistory'

let signInGeneration = 0
let cancelPendingSignIn: ((error: Error) => void) | null = null
const PENDING_REFRESH_TTL_MS = 5 * 60_000
let pendingRefresh: { userId: string | null; expiresAt: number } | null = null
let pendingRefreshTimer: number | null = null

export function clearPendingGoogleCredential(): void {
  pendingRefresh = null
  if (pendingRefreshTimer !== null) window.clearTimeout(pendingRefreshTimer)
  pendingRefreshTimer = null
}

function setPendingGoogleCredential(hasRefresh: boolean, userId: string | null): void {
  clearPendingGoogleCredential()
  if (!hasRefresh) return
  const pending = { userId, expiresAt: Date.now() + PENDING_REFRESH_TTL_MS }
  pendingRefresh = pending
  pendingRefreshTimer = window.setTimeout(() => {
    if (pendingRefresh === pending) clearPendingGoogleCredential()
  }, PENDING_REFRESH_TTL_MS)
}

function getPendingGoogleCredential() {
  const pending = pendingRefresh
  if (pending && Date.now() >= pending.expiresAt) {
    clearPendingGoogleCredential()
    return null
  }
  return pending
}

function updatePasskeyAccountName(userId: string | null, email: string | null, rpId: string | null): void {
  if (!userId || !email || !rpId || typeof PublicKeyCredential === 'undefined') return
  const api = PublicKeyCredential as typeof PublicKeyCredential & {
    signalCurrentUserDetails?: (options: { rpId: string; userId: string; name: string; displayName: string }) => Promise<void>
  }
  if (!api.signalCurrentUserDetails) return
  const bytes = new TextEncoder().encode(userId)
  const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  // This is a best-effort hint to the credential provider, never an auth step.
  try {
    void api.signalCurrentUserDetails({ rpId, userId: encoded, name: email, displayName: email }).catch(() => {})
  } catch { /* A provider may reject the optional update synchronously. */ }
}

interface GoogleSignInOptions { signal?: AbortSignal; selectAccount?: boolean; setup?: boolean; renew?: boolean }

function googlePopup(options: GoogleSignInOptions, retirePrevious = false): Promise<SessionInfo | null> {
  options.signal?.throwIfAborted()
  const generation = retirePrevious ? signInGeneration : ++signInGeneration
  cancelPendingSignIn?.(new Error('Google sign-in was superseded'))
  cancelPendingSignIn = null
  if (!retirePrevious) {
    clearOAuthCredentials()
    clearPendingGoogleCredential()
  }
  return new Promise((resolve, reject) => {
    const channelId = crypto.randomUUID()
    let channel: BroadcastChannel | null = null
    if ('BroadcastChannel' in window) {
      try { channel = new BroadcastChannel(`linger-oauth-${channelId}`) } catch { /* postMessage remains the fallback. */ }
    }
    const params = new URLSearchParams({ channel_id: channelId })
    if (options.selectAccount) params.set('select_account', '1')
    if (options.setup) params.set('setup', '1')
    if (options.renew === false) params.set('reuse', '1')
    if (retirePrevious) params.set('retire_previous', '1')
    const loginUrl = `/auth/login?${params.toString()}`
    const popup = window.open(loginUrl, `linger-google-signin-${channelId}`, 'popup,width=520,height=680')
    if (!popup) {
      channel?.close()
      reject(new Error('Google sign-in popup was blocked. Allow popups and try again.'))
      return
    }

    let finished = false
    let receivedCredential = false
    const finish = (error?: Error, info?: SessionInfo | null) => {
      if (finished) return
      finished = true
      options.signal?.removeEventListener('abort', onAbort)
      window.removeEventListener('message', onMessage)
      channel?.close()
      window.clearInterval(closeCheck)
      window.clearTimeout(timeout)
      try { if (!popup.closed) popup.close() } catch { /* A cross-origin popup may prevent closing. */ }
      if (cancelPendingSignIn === cancel) cancelPendingSignIn = null
      if (error) {
        if (!retirePrevious && generation === signInGeneration) {
          clearOAuthCredentials()
          clearPendingGoogleCredential()
        }
        reject(error)
      }
      else if (info !== undefined) resolve(info)
      else reject(new Error('Google sign-in did not complete'))
    }
    const cancel = (error: Error) => finish(error)

    const onAbort = () => cancel(new DOMException('Google sign-in cancelled', 'AbortError'))
    const handleMessage = (data: unknown, requireChannelId = false) => {
      if (finished || generation !== signInGeneration) return
      const message = data as { type?: unknown; credential?: unknown; channelId?: unknown; result?: unknown }
      if (retirePrevious) {
        if (message?.type !== 'linger-recovery-verified' || message.channelId !== channelId) return
        if (message.result === 'ready') {
          finish(undefined, null)
        } else {
          const code = message.result === 'account_mismatch' ? 'account_mismatch' : 'network'
          finish(new AuthFlowError(code, 'Could not confirm Google account for passkey recovery'))
        }
        return
      }
      if (message?.type !== 'linger-oauth-complete' || !message.credential || typeof message.credential !== 'object') return
      if (requireChannelId && message.channelId !== channelId) return
      if (message.channelId !== undefined && message.channelId !== channelId) return
      const credential = message.credential as { accessToken?: unknown; idToken?: unknown; expiresAt?: unknown; hasRefreshToken?: unknown; email?: unknown }
      if (typeof credential.accessToken !== 'string' || typeof credential.idToken !== 'string' || typeof credential.expiresAt !== 'number') {
        finish(new Error('Google sign-in returned an invalid response'))
        return
      }
      if (receivedCredential) return
      receivedCredential = true
      const candidate: OAuthCredentials = { accessToken: credential.accessToken, idToken: credential.idToken, expiresAt: credential.expiresAt }
      if (options.setup) {
        // Setup has no signed-in session to mix credentials with, and passkey
        // registration re-verifies this credential server-side before binding.
        try { setOAuthCredentials(candidate) }
        catch (error) { finish(error instanceof Error ? error : new Error('Google sign-in failed')); return }
        setPendingGoogleCredential(credential.hasRefreshToken === true, null)
        if (typeof credential.email !== 'string' || !credential.email) { finish(new Error('Google did not return a verified email')); return }
        try { channel?.postMessage({ type: 'linger-oauth-ack', channelId }) } catch { /* Optional acknowledgement. */ }
        finish(undefined, { signedIn: false, email: credential.email, googleSub: null, googleClientId: null, userId: null })
        return
      }
      // Do not publish the popup credential until the server has verified it
      // against the unlocked account. Direct Drive calls made by a still
      // signed-in tab (e.g. during re-authentication) must never run with an
      // unverified token that a popup may have just replaced in memory.
      checkSession({ failOnUnavailable: true, credential: candidate }).then(info => {
        if (finished || generation !== signInGeneration) return
        if (!info.signedIn) throw new Error('Google sign-in could not be verified')
        try { setOAuthCredentials(candidate) }
        catch (error) { finish(error instanceof Error ? error : new Error('Google sign-in failed')); return }
        setPendingGoogleCredential(credential.hasRefreshToken === true, getVaultUserId())
        try { channel?.postMessage({ type: 'linger-oauth-ack', channelId }) } catch { /* Sign-in can finish without the acknowledgement. */ }
        finish(undefined, info)
      }).catch(error => { if (!finished) finish(error instanceof Error ? error : new Error('Google sign-in failed')) })
    }
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== popup) return
      handleMessage(event.data)
    }
    const onChannelMessage = (event: MessageEvent) => handleMessage(event.data, true)

    window.addEventListener('message', onMessage)
    if (channel) channel.addEventListener('message', onChannelMessage)
    const closeCheck = window.setInterval(() => {
      // Browsers may report a COOP-isolated OAuth popup as closed even while it
      // is still navigating through Google. BroadcastChannel can still deliver
      // the callback, so only use this cancellation check without that fallback.
      if (!channel && !receivedCredential && popup.closed) finish(new Error('Google sign-in was cancelled'))
    }, 250)
    const timeout = window.setTimeout(() => finish(new Error('Google sign-in timed out')), 5 * 60_000)
    cancelPendingSignIn = cancel
    options.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function startSignIn(options: GoogleSignInOptions = {}): Promise<SessionInfo> {
  const info = await googlePopup(options)
  if (!info) throw new Error('Google sign-in did not complete')
  return info
}

export async function retirePreviousAccounts(): Promise<number> {
  const userId = getVaultUserId()
  if (!userId) throw new AuthFlowError('account_mismatch', 'Unlock the current passkey account first')
  await googlePopup({ selectAccount: true, renew: false }, true)
  if (userId !== getVaultUserId()) throw new AuthFlowError('account_mismatch', 'Passkey account changed')

  const headers = new Headers()
  setVaultKeyHeader(headers)
  const response = await fetch('/auth/passkey/recovery', {
    method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', headers,
  })
  if (response.status === 401) throw new AuthFlowError('account_mismatch', 'Passkey account changed')
  if (response.status === 409) throw new AuthFlowError('recovery_connection', 'A saved Google connection is required')
  if (!response.ok) throw new AuthFlowError('network', 'Passkey recovery temporarily unavailable')
  const result = await response.json() as { revokedPasskeys: number }
  return result.revokedPasskeys
}

export async function refreshGoogleCredentials(storePending = false): Promise<boolean> {
  const generation = signInGeneration
  const vaultRevision = getVaultRevision()
  const userId = getVaultUserId()
  if (!userId) return false
  const headers = new Headers({ 'Content-Type': 'application/json' })
  setVaultKeyHeader(headers)
  const pending = getPendingGoogleCredential()
  if (storePending && !pending) return false
  // Retry an interrupted save before falling back to the stored credential.
  // Bind Google-first setup's credential on its first authenticated save.
  if (pending && pending.userId === null) pending.userId = userId
  if (pending && pending.userId !== userId) {
    if (pendingRefresh === pending) clearPendingGoogleCredential()
    return false
  }
  const response = await fetch('/auth/refresh', {
    method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', headers,
    body: JSON.stringify({}),
  })
  if (!response.ok) {
    if (response.headers.get('X-Linger-Session-Revoked') === '1'
      && generation === signInGeneration && vaultRevision === getVaultRevision()) {
      invalidateAccount()
      return false
    }
    // Network errors, throttling, conflicts, and server failures are retryable.
    if (response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500) {
      throw new Error('Google authorization temporarily unavailable')
    }
    if (generation === signInGeneration && pendingRefresh === pending) clearPendingGoogleCredential()
    return false
  }
  const credentials = await response.json() as { accessToken: string; idToken: string; expiresAt: number }
  if (generation !== signInGeneration || userId !== getVaultUserId()) return false
  if (pending && getPendingGoogleCredential() !== pending) return false
  setOAuthCredentials(credentials)
  if (pendingRefresh === pending) clearPendingGoogleCredential()
  return true
}

export function hasPendingGoogleCredential(): boolean { return getPendingGoogleCredential() !== null }

export function getPendingGoogleCredentialRemainingMs(): number | null {
  const pending = getPendingGoogleCredential()
  return pending ? Math.max(0, pending.expiresAt - Date.now()) : null
}

export interface SessionInfo {
  signedIn: boolean
  email: string | null
  googleSub: string | null
  googleClientId: string | null
  userId: string | null
}

export async function checkSession({ failOnUnavailable = false, credential }: { failOnUnavailable?: boolean; credential?: OAuthCredentials } = {}): Promise<SessionInfo> {
  // An explicit credential is verified against the server without publishing
  // it to the in-memory store first (see googlePopup). Match the expiry
  // window getAccessToken applies to stored credentials.
  if (credential && (!credential.accessToken || !credential.idToken || !Number.isFinite(credential.expiresAt) || credential.expiresAt <= Date.now() + 5_000)) {
    return { signedIn: false, email: null, googleSub: null, googleClientId: null, userId: null }
  }
  const accessToken = credential?.accessToken ?? getAccessToken()
  if (!accessToken) return { signedIn: false, email: null, googleSub: null, googleClientId: null, userId: null }
  const requestVaultUserId = getVaultUserId()
  try {
    const headers = new Headers({ Authorization: `Bearer ${accessToken}` })
    setVaultKeyHeader(headers)
    const idToken = credential?.idToken ?? getIdToken()
    if (idToken) headers.set('X-Linger-Google-ID-Token', idToken)
    const resp = await fetch('/auth/session', { method: 'POST', credentials: 'include', headers, cache: 'no-store', redirect: 'error' })
    if (resp.status === 401) return { signedIn: false, email: null, googleSub: null, googleClientId: null, userId: null }
    if (!resp.ok) throw new AuthFlowError('network', 'Session check temporarily unavailable')
    const data = await resp.json() as { signedIn: boolean; email?: string | null; googleSub?: string | null; googleClientId?: string | null; userId?: string | null; rpId?: string | null }
    const unlockedUserId = getVaultUserId()
    if (requestVaultUserId && unlockedUserId !== requestVaultUserId) {
      return { signedIn: false, email: null, googleSub: null, googleClientId: null, userId: null }
    }
    if (unlockedUserId && data.userId && unlockedUserId !== data.userId) {
      if (requestVaultUserId === unlockedUserId) {
        clearPendingGoogleCredential()
        clearVaultKey()
        // An explicit candidate was never published; only clear the stored
        // credentials when they are the ones that just failed verification.
        if (!credential || getAccessToken() === credential.accessToken) clearOAuthCredentials()
      }
      return { signedIn: false, email: null, googleSub: null, googleClientId: null, userId: null }
    }
    if (data.signedIn && unlockedUserId && data.userId === unlockedUserId) {
      updatePasskeyAccountName(data.userId, data.email ?? null, typeof data.rpId === 'string' && data.rpId ? data.rpId : null)
      if (data.email) await rememberPasskeyRegistration(data.email)
      // The vault may have changed while the registration lookup awaited;
      // do not report this verification as belonging to the new account.
      if (getVaultUserId() !== unlockedUserId) {
        return { signedIn: false, email: null, googleSub: null, googleClientId: null, userId: null }
      }
    }
    return {
      signedIn: Boolean(data.signedIn),
      email: data.email ?? null,
      googleSub: data.googleSub ?? null,
      googleClientId: data.googleClientId ?? null,
      userId: data.userId ?? null,
    }
  } catch (error) {
    if (failOnUnavailable) throw error
    return { signedIn: false, email: null, googleSub: null, googleClientId: null, userId: null }
  }
}

export async function revokeSession(): Promise<void> {
  signInGeneration++
  cancelPendingSignIn?.(new Error('Google sign-in was cancelled by logout'))
  cancelPendingSignIn = null
  clearPendingGoogleCredential()
  clearOAuthCredentials()
  const { init } = accountRequest({ method: 'POST' })
  const headers = new Headers(init.headers)
  setVaultKeyHeader(headers)
  if (!headers.has('X-Linger-Vault-Key')) {
    headers.set('X-Linger-Force-Lock', '1')
  }
  clearVaultKey()
  const response = await fetch('/auth/logout', { ...init, headers, credentials: 'include', redirect: 'error' })
  if (!response.ok) throw new Error('Logout failed')
}
