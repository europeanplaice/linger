import { verificationOrigin } from '../../src/utils/verificationOrigin'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import type { Env } from './session'
import { clearSetupPendingRefreshCookie, makePendingRefreshCookie, makeSessionCookie, openSetupPendingRefreshToken, parseSessionId, parseSetupPendingRefreshCookie, sealPendingRefreshToken, SESSION_TTL, jsonResponse } from './session'
import { ACTIVE_SESSION, checkAuthRateLimit, createPasskeySession, DEVICE_UNLOCK_CONFIRMATION_MS, getPasskeySessionInfo, getPasskeySessionUserId, sessionStorageId } from './authStore'
import { constantTimeEqual, deriveServerVaultKey, openVaultValue, sealVaultValue, validVaultKey } from './vaultCrypto'
import { isDeviceUnlockDuration } from './deviceUnlock'

const CHALLENGE_TTL_MS = 5 * 60 * 1000
const CHALLENGE_COOKIE = 'linger_passkey_state'
const SECURE_CHALLENGE_COOKIE = '__Secure-linger_passkey_state'
const MAX_BODY_BYTES = 128 * 1024
// This is a public, versioned PRF input shared by the app. It lets login evaluate
// PRF before the discoverable credential reveals which user's wrapper to fetch.
export const PASSKEY_PRF_INPUT = 'bGluZ2VyLXZhdWx0LWtleS12MQ'

type PasskeyEnv = Env & { AUTH_DB: D1Database }
type ChallengePurpose = 'register' | 'login' | 'add'
interface ChallengeRow {
  challenge: string
  wrap_challenge: string
  purpose: ChallengePurpose
  user_id: string | null
  prf_salt: string | null
  device_unlock_session_id: string | null
  device_unlock_days: number | null
}
interface CredentialRow {
  credential_id: string
  user_id: string
  public_key: ArrayBuffer | Uint8Array
  counter: number
  transports: string
  prf_salt: string
  wrapped_master_key: string
}

function hasAuthDb(env: Env): env is PasskeyEnv { return !!env.AUTH_DB }

function base64url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)))
}

function passkeyAccountLabel(userId: string): { userName: string; userDisplayName: string } {
  // Distinguish separate Linger vaults in credential managers without using account data.
  const prefix = userId.slice(0, 8)
  return { userName: `Linger-${prefix}`, userDisplayName: `Linger (${prefix})` }
}

async function digest(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

function passkeyAllowedOrigins(env: Env): Set<string> {
  const configured = new URL(env.SESSION_DOMAIN)
  const allowed = new Set([configured.origin])
  if (configured.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(configured.hostname)) {
    allowed.add(`http://${configured.hostname}:5173`)
  }
  return allowed
}

function relyingParty(request: Request, env: Env): { origin: string; rpID: string } {
  const configured = new URL(env.SESSION_DOMAIN)
  // Origin is checked against this narrow allowlist before this function runs.
  // It identifies the browser's actual origin when a local Vite proxy targets
  // Pages at :8788, while the RP ID remains the configured local hostname.
  const browserOrigin = request.headers.get('Origin')
  if (!browserOrigin || !passkeyAllowedOrigins(env).has(browserOrigin)) throw new Error('Session origin does not match request')
  return { origin: browserOrigin, rpID: configured.hostname }
}

function secureCookie(env: Env): boolean { return !env.SESSION_DOMAIN.startsWith('http://') }

function parseCookie(request: Request): string | null {
  const header = request.headers.get('Cookie') ?? ''
  for (const target of [SECURE_CHALLENGE_COOKIE, CHALLENGE_COOKIE]) {
    for (const part of header.split(';')) {
      const trimmed = part.trim()
      const equals = trimmed.indexOf('=')
      if (equals < 0 || trimmed.slice(0, equals) !== target) continue
      const raw = trimmed.slice(equals + 1)
      if (!raw) continue
      try { return decodeURIComponent(raw) || null } catch { return null }
    }
  }
  return null
}

function challengeCookie(value: string, env: Env): string {
  const secure = secureCookie(env)
  const name = secure ? SECURE_CHALLENGE_COOKIE : CHALLENGE_COOKIE
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Strict; Path=/auth/passkey; Max-Age=300${secure ? '; Secure' : ''}`
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function clearChallengeCookie(env: Env): string {
  const secure = secureCookie(env)
  const name = secure ? SECURE_CHALLENGE_COOKIE : CHALLENGE_COOKIE
  return `${name}=; HttpOnly; SameSite=Strict; Path=/auth/passkey; Max-Age=0${secure ? '; Secure' : ''}`
}

function sameOrigin(request: Request, env: Env): Response | null {
  const origin = request.headers.get('Origin')
  let allowed: Set<string>
  let isLocalDev: boolean
  try {
    allowed = passkeyAllowedOrigins(env)
    const configured = new URL(env.SESSION_DOMAIN)
    isLocalDev = configured.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(configured.hostname)
  } catch { return jsonResponse({ error: 'Passkeys unavailable' }, 503) }
  if (!origin || !allowed.has(origin)) return jsonResponse({ error: 'Forbidden' }, 403)
  const fetchSite = request.headers.get('Sec-Fetch-Site')
  const allowedFetchSites = isLocalDev ? ['same-origin', 'same-site'] : ['same-origin']
  if (fetchSite && !allowedFetchSites.includes(fetchSite)) return jsonResponse({ error: 'Forbidden' }, 403)
  return null
}

function withChallengeCookie(response: Response, value: string, env: Env): Response {
  const headers = new Headers(response.headers)
  headers.append('Set-Cookie', challengeCookie(value, env))
  return new Response(response.body, { status: response.status, headers })
}

function withClearedChallengeCookie(response: Response, env: Env, sessionCookie?: string, extraCookies?: string[]): Response {
  const headers = new Headers(response.headers)
  headers.append('Set-Cookie', clearChallengeCookie(env))
  if (sessionCookie) headers.append('Set-Cookie', sessionCookie)
  if (extraCookies) {
    for (const cookie of extraCookies) headers.append('Set-Cookie', cookie)
  }
  return new Response(response.body, { status: response.status, headers })
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get('Content-Length') ?? 0)
  if (declared > MAX_BODY_BYTES) return null
  if (!request.body) return null
  try {
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_BODY_BYTES) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    const raw = new TextDecoder().decode(bytes)
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch { return null }
}

function validWrappedKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{80}={0,2}$/.test(value)) return false
  try { return atob(value).length === 60 } catch { return false }
}

function validHkdfSalt(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) return false
  try { return atob(value).length === 32 } catch { return false }
}

function validWebAuthnResponse(value: unknown, requirePrf = true): value is AuthenticationResponseJSON | RegistrationResponseJSON {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  if (typeof candidate.id !== 'string' || typeof candidate.rawId !== 'string' || candidate.type !== 'public-key' ||
    !candidate.response || typeof candidate.response !== 'object' || Array.isArray(candidate.response)) return false
  if (!requirePrf) return true
  // The browser has already checked that PRF returned bytes. Those bytes never
  // cross the network; only the WebAuthn extension's non-secret enabled flag is
  // accepted here, and it is never persisted.
  const extensions = candidate.clientExtensionResults
  if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)) return false
  const prf = (extensions as Record<string, unknown>).prf
  return !!prf && typeof prf === 'object' && !Array.isArray(prf) && (prf as Record<string, unknown>).enabled === true
}

async function beginChallenge(
  env: PasskeyEnv,
  purpose: ChallengePurpose,
  userId: string | null,
  prfSalt: string | null,
  challenge: string,
  wrapChallenge: string,
  deviceUnlock?: { sessionId: string; days: 1 | 7 },
): Promise<string> {
  await env.AUTH_DB.prepare('DELETE FROM passkey_challenges WHERE id IN (SELECT id FROM passkey_challenges WHERE expires_at <= ? LIMIT 100)')
    .bind(Date.now()).run()
  const cookie = randomToken()
  const id = await digest(cookie)
  await env.AUTH_DB.prepare(`INSERT INTO passkey_challenges
    (id, challenge, wrap_challenge, purpose, user_id, prf_salt, expires_at, device_unlock_session_id, device_unlock_days)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, challenge, wrapChallenge, purpose, userId, prfSalt, Date.now() + CHALLENGE_TTL_MS,
      deviceUnlock?.sessionId ?? null, deviceUnlock?.days ?? null).run()
  return cookie
}

async function consumeChallenge(request: Request, env: PasskeyEnv, purpose: ChallengePurpose): Promise<ChallengeRow | null> {
  const cookie = parseCookie(request)
  if (!cookie || cookie.length > 100) return null
  const row = await env.AUTH_DB.prepare(`DELETE FROM passkey_challenges WHERE id = ? AND purpose = ? AND expires_at > ?
    RETURNING challenge, wrap_challenge, purpose, user_id, prf_salt, device_unlock_session_id, device_unlock_days`)
    .bind(await digest(cookie), purpose, Date.now()).first<ChallengeRow>()
  return row ?? null
}

function userIdBytes(userId: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(new TextEncoder().encode(userId))
}

function transportList(value: unknown): string {
  if (!Array.isArray(value)) return '[]'
  const allowed = value.filter((item): item is string => typeof item === 'string' && ['ble', 'hybrid', 'internal', 'nfc', 'usb'].includes(item))
  return JSON.stringify([...new Set(allowed)])
}

function credentialId(response: AuthenticationResponseJSON | RegistrationResponseJSON): string {
  return response.id
}

function publicKeyBytes(value: Uint8Array): ArrayBuffer {
  return Uint8Array.from(value).buffer
}

async function authenticatedUser(request: Request, env: PasskeyEnv): Promise<string | null> {
  const sessionId = parseSessionId(request)
  return sessionId ? getPasskeySessionUserId(sessionId, env) : null
}

async function validateUnlockedProfile(request: Request, env: PasskeyEnv, userId: string): Promise<boolean> {
  const key = request.headers.get('X-Linger-Vault-Key')
  if (request.headers.get('X-Linger-Vault-User') !== userId || !validVaultKey(key)) return false
  const row = await env.AUTH_DB.prepare('SELECT account_envelope FROM passkey_users WHERE id = ?').bind(userId).first<{ account_envelope: string | null }>()
  if (!row?.account_envelope) return false
  try {
    await openVaultValue<unknown>(key, userId, 'account-metadata', row.account_envelope)
    return true
  } catch { return false }
}

async function verifyTurnstile(request: Request, env: Env, action: 'login' | 'register', providedToken?: unknown): Promise<boolean> {
  const token = action === 'login' ? providedToken : (await readJson(request.clone() as unknown as Request))?.['cf-turnstile-response']
  if (!env.TURNSTILE_SECRET || typeof token !== 'string' || !token.length || token.length > 2048) return false
  try {
    const hostname = new URL(verificationOrigin(env.VITE_TURNSTILE_FRAME_ORIGIN) ?? env.SESSION_DOMAIN).hostname
    const payload = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token })
    const ip = request.headers.get('CF-Connecting-IP')
    if (ip) payload.set('remoteip', ip)
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body: payload, signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return false
    const result = await response.json() as { success?: boolean; action?: string; hostname?: string }
    return result.success === true && result.action === action && result.hostname === hostname
  } catch { return false }
}

export async function registrationOptions(request: Request, env: Env): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!await verifyTurnstile(request, env, 'register')) return jsonResponse({ error: 'Verification failed' }, 403)
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)
  try {
    const { rpID } = relyingParty(request, env)
    const userId = crypto.randomUUID()
    const accountLabel = passkeyAccountLabel(userId)
    const prfSalt = base64(crypto.getRandomValues(new Uint8Array(32)))
    const options = await generateRegistrationOptions({
      rpName: 'Linger', rpID, userID: userIdBytes(userId),
      ...accountLabel,
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      extensions: { prf: { eval: { first: fromBase64url(PASSKEY_PRF_INPUT) } } },
    })
    const wrapOptions = await generateAuthenticationOptions({
      rpID, userVerification: 'required', allowCredentials: [],
      extensions: { prf: { eval: { first: fromBase64url(PASSKEY_PRF_INPUT) } } },
    })
    const cookie = await beginChallenge(env, 'register', userId, prfSalt, options.challenge, wrapOptions.challenge)
    return withChallengeCookie(jsonResponse({ options, wrapOptions, userId, prfInput: PASSKEY_PRF_INPUT, prfSalt }), cookie, env)
  } catch { return jsonResponse({ error: 'Passkey setup failed' }, 500) }
}

export async function registrationVerify(request: Request, env: Env): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)
  const body = await readJson(request)
  if (!body || !validWebAuthnResponse(body.response) || !validWebAuthnResponse(body.assertion) ||
    !validWrappedKey(body.wrappedMasterKey) || !validHkdfSalt(body.prfSalt)) {
    return withClearedChallengeCookie(jsonResponse({ error: 'Invalid passkey response' }, 400), env)
  }
  const challenge = await consumeChallenge(request, env, 'register')
  if (!challenge?.user_id || !challenge.prf_salt || challenge.prf_salt !== body.prfSalt) return withClearedChallengeCookie(jsonResponse({ error: 'Challenge expired' }, 400), env)
  const vaultKey = request.headers.get('X-Linger-Vault-Key')
  if (request.headers.get('X-Linger-Vault-User') !== challenge.user_id || !validVaultKey(vaultKey)) {
    return withClearedChallengeCookie(jsonResponse({ error: 'Invalid passkey setup' }, 400), env)
  }
  try {
    const { origin, rpID } = relyingParty(request, env)
    const verification = await verifyRegistrationResponse({
      response: body.response as RegistrationResponseJSON,
      expectedChallenge: challenge.challenge, expectedOrigin: origin, expectedRPID: rpID,
      requireUserVerification: true,
    })
    if (!verification.verified || !verification.registrationInfo) throw new Error('Not verified')
    const credential = verification.registrationInfo.credential
    const credentialIdValue = credential.id
    const credentialPublicKey = publicKeyBytes(credential.publicKey)
    const assertion = body.assertion as AuthenticationResponseJSON
    if (assertion.id !== credentialIdValue || (assertion.response.userHandle != null && assertion.response.userHandle !== base64url(new TextEncoder().encode(challenge.user_id)))) throw new Error('New credential assertion mismatch')
    const assertionVerification = await verifyAuthenticationResponse({
      response: assertion, expectedChallenge: challenge.wrap_challenge,
      expectedOrigin: origin, expectedRPID: rpID,
      credential: { id: credentialIdValue, publicKey: credential.publicKey, counter: credential.counter,
        transports: credential.transports },
      requireUserVerification: true,
    })
    if (!assertionVerification.verified) throw new Error('PRF assertion failed')
    const count = assertionVerification.authenticationInfo.newCounter
    const transports = transportList((body.response as RegistrationResponseJSON).response.transports)
    const now = Date.now()
    const initialProfile = await sealVaultValue(vaultKey, challenge.user_id, 'account-metadata', {})
    // Only a client that explicitly asserts the domain-separated protocol
    // may be recorded as v2; a pre-upgrade client omits the field and its
    // (raw-key-sealed) profile must stay v1 so it migrates on next login.
    const keyDomainVersion = body.keyDomainVersion === 2 ? 2 : 1
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare('INSERT INTO passkey_users (id, account_envelope, revision, key_domain_version, created_at) VALUES (?, ?, 0, ?, ?)').bind(challenge.user_id, initialProfile, keyDomainVersion, now),
      env.AUTH_DB.prepare('INSERT INTO passkey_credentials (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(credentialIdValue, challenge.user_id, credentialPublicKey, count, transports, challenge.prf_salt, body.wrappedMasterKey, now),
    ])
    const sessionId = randomToken(32)
    await createPasskeySession(sessionId, challenge.user_id, env, credentialIdValue,
      isDeviceUnlockDuration(body.rememberDays) ? body.rememberDays : undefined)
    const secure = secureCookie(env)
    const extraCookies: string[] = []
    const setupPending = parseSetupPendingRefreshCookie(request, secure)
    if (setupPending) {
      extraCookies.push(clearSetupPendingRefreshCookie(secure))
      const opened = await openSetupPendingRefreshToken(setupPending, env)
      if (opened) {
        const rebound = await sealPendingRefreshToken(opened.token, opened.sub, env, challenge.user_id)
        extraCookies.push(makePendingRefreshCookie(rebound, secure))
      }
    }
    return withClearedChallengeCookie(jsonResponse({ userId: challenge.user_id, wrappedMasterKey: body.wrappedMasterKey, prfSalt: challenge.prf_salt }), env,
      makeSessionCookie(sessionId, SESSION_TTL, secure), extraCookies)
  } catch {
    return withClearedChallengeCookie(jsonResponse({ error: 'Passkey setup failed' }, 400), env)
  }
}

export async function loginOptions(request: Request, env: Env): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)
  const body = await readJson(request)
  const userId = await authenticatedUser(request, env)
  if (!userId) {
    const rate = await checkAuthRateLimit(request, env, 'passkey-login-options', 20, 5 * 60_000)
    if (!rate.allowed) return jsonResponse({ error: 'Too many requests' }, 429, { 'Retry-After': String(rate.retryAfter) })
  }
  try {
    const { rpID } = relyingParty(request, env)
    if (body?.deviceUnlockDays !== undefined) {
      const days = body.deviceUnlockDays
      const sessionId = parseSessionId(request)
      if (!isDeviceUnlockDuration(days)) return jsonResponse({ error: 'Invalid unlock duration' }, 400)
      if (!sessionId || !userId || !await validateUnlockedProfile(request, env, userId)) {
        return jsonResponse({ error: 'Vault unlock required' }, 401)
      }
      const { results } = await env.AUTH_DB.prepare('SELECT credential_id FROM passkey_credentials WHERE user_id = ?').bind(userId).all<{ credential_id: string }>()
      if (!results?.length) return jsonResponse({ error: 'No passkeys registered' }, 401)
      const options = await generateAuthenticationOptions({
        rpID, userVerification: 'required', allowCredentials: results.map(row => ({ id: row.credential_id })),
      })
      const binding = { sessionId: await sessionStorageId(sessionId), days }
      const cookie = await beginChallenge(env, 'login', userId, null, options.challenge, options.challenge, binding)
      return withChallengeCookie(jsonResponse({ options }), cookie, env)
    }
    const options = await generateAuthenticationOptions({
      rpID, userVerification: 'required', allowCredentials: [],
      extensions: { prf: { eval: { first: fromBase64url(PASSKEY_PRF_INPUT) } } },
    })
    const cookie = await beginChallenge(env, 'login', null, null, options.challenge, options.challenge)
    return withChallengeCookie(jsonResponse({ options, prfInput: PASSKEY_PRF_INPUT }), cookie, env)
  } catch { return jsonResponse({ error: 'Passkey login failed' }, 500) }
}

export async function loginVerify(request: Request, env: Env): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)
  const body = await readJson(request)
  const managementAction = body?.managementAction === 'add' || body?.managementAction === 'delete' || body?.managementAction === 'revoke_sessions'
  const confirmingDeviceUnlock = body?.deviceUnlock === true
  if (!body || (managementAction && confirmingDeviceUnlock) || !validWebAuthnResponse(body.response, !managementAction && !confirmingDeviceUnlock)) {
    return withClearedChallengeCookie(jsonResponse({ error: 'Invalid passkey response' }, 400), env)
  }
  let authenticatedUserId: string | null = null
  if (managementAction || confirmingDeviceUnlock) {
    const currentId = parseSessionId(request)
    const headerUserId = request.headers.get('X-Linger-Vault-User')
    const current = currentId ? await getPasskeySessionInfo(currentId, env) : null
    if (!current || !headerUserId || current.userId !== headerUserId || !await validateUnlockedProfile(request, env, current.userId)) {
      return withClearedChallengeCookie(jsonResponse({ error: 'Passkey verification failed' }, 401), env)
    }
    authenticatedUserId = current.userId
  } else if (!await verifyTurnstile(request, env, 'login', body['cf-turnstile-response'])) {
    return withClearedChallengeCookie(jsonResponse({ error: 'Verification failed' }, 403), env)
  }
  const challenge = await consumeChallenge(request, env, 'login')
  if (!challenge) return withClearedChallengeCookie(jsonResponse({ error: 'Challenge expired' }, 400), env)
  const response = body.response as AuthenticationResponseJSON
  try {
    const browserSession = confirmingDeviceUnlock ? parseSessionId(request) : null
    const browserSessionId = browserSession ? await sessionStorageId(browserSession) : null
    if (confirmingDeviceUnlock !== Boolean(challenge.device_unlock_session_id) ||
        (confirmingDeviceUnlock && (managementAction || browserSessionId !== challenge.device_unlock_session_id ||
          challenge.user_id !== authenticatedUserId))) throw new Error('Account mismatch')
    const row = await env.AUTH_DB.prepare('SELECT credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key FROM passkey_credentials WHERE credential_id = ?')
      .bind(credentialId(response)).first<CredentialRow>()
    if (!row || (authenticatedUserId && row.user_id !== authenticatedUserId)) throw new Error('Unknown credential')
    const expectedUserHandle = base64url(new TextEncoder().encode(row.user_id))
    const userHandle = response.response.userHandle
    if (userHandle !== expectedUserHandle && !(confirmingDeviceUnlock && userHandle == null)) throw new Error('Credential user handle mismatch')
    const { origin, rpID } = relyingParty(request, env)
    const result = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge.challenge, expectedOrigin: origin, expectedRPID: rpID,
      credential: { id: row.credential_id, publicKey: new Uint8Array(row.public_key), counter: row.counter,
        transports: JSON.parse(row.transports) as AuthenticatorTransport[] },
      requireUserVerification: true,
    })
    if (!result.verified) throw new Error('Not verified')
    const nextCounter = result.authenticationInfo.newCounter
    if (row.counter > 0 && nextCounter <= row.counter) throw new Error('Authenticator counter did not advance')
    const update = await env.AUTH_DB.prepare('UPDATE passkey_credentials SET counter = ?, last_used_at = ? WHERE credential_id = ? AND counter = ?')
      .bind(nextCounter, Date.now(), row.credential_id, row.counter).run()
    if (!update.success || update.meta.changes !== 1) throw new Error('Credential changed concurrently')
    if (confirmingDeviceUnlock) {
      const now = Date.now()
      const confirmation = await env.AUTH_DB.prepare(`UPDATE auth_sessions
        SET device_unlock_confirmed_days = ?, device_unlock_confirmed_until = ?
        WHERE id = ? AND user_id = ? AND revoked = 0 AND expires_at > ?
          AND EXISTS (SELECT 1 FROM passkey_credentials c WHERE c.credential_id = auth_sessions.credential_id AND c.user_id = auth_sessions.user_id)
          AND EXISTS (SELECT 1 FROM passkey_credentials c WHERE c.credential_id = ? AND c.user_id = auth_sessions.user_id)`)
        .bind(challenge.device_unlock_days, now + DEVICE_UNLOCK_CONFIRMATION_MS, browserSessionId, row.user_id, now, row.credential_id).run()
      if (!confirmation.success || confirmation.meta.changes !== 1) throw new Error('Session changed')
      return withClearedChallengeCookie(jsonResponse({ ok: true }), env)
    }
    if (body.managementAction === 'add' || body.managementAction === 'delete' || body.managementAction === 'revoke_sessions') {
      const currentId = parseSessionId(request)
      const current = currentId ? await getPasskeySessionInfo(currentId, env) : null
      if (!current || current.userId !== row.user_id || request.headers.get('X-Linger-Vault-User') !== row.user_id ||
          !await validateUnlockedProfile(request, env, row.user_id)) throw new Error('Account mismatch')
      await env.AUTH_DB.prepare('DELETE FROM passkey_management_grants WHERE session_id IN (SELECT session_id FROM passkey_management_grants WHERE expires_at <= ? LIMIT 100)').bind(Date.now()).run()
      await env.AUTH_DB.prepare('INSERT INTO passkey_management_grants (session_id, action, expires_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET action = excluded.action, expires_at = excluded.expires_at')
        .bind(await sessionStorageId(currentId!), body.managementAction, Date.now() + 60_000).run()
      return withClearedChallengeCookie(jsonResponse({ ok: true }), env)
    }
    const sessionId = randomToken(32)
    await createPasskeySession(sessionId, row.user_id, env, row.credential_id,
      isDeviceUnlockDuration(body.rememberDays) ? body.rememberDays : undefined)
    const userRow = await env.AUTH_DB.prepare('SELECT key_domain_version FROM passkey_users WHERE id = ?')
      .bind(row.user_id).first<{ key_domain_version: number }>()
    return withClearedChallengeCookie(jsonResponse({
      userId: row.user_id,
      credentialId: row.credential_id,
      wrapper: { wrappedMasterKey: row.wrapped_master_key, prfSalt: row.prf_salt },
      vaultKeyDomain: userRow?.key_domain_version ?? 1,
    }), env, makeSessionCookie(sessionId, SESSION_TTL, secureCookie(env)))
  } catch { return withClearedChallengeCookie(jsonResponse({ error: 'Passkey verification failed' }, 401), env) }
}

export async function addOptions(request: Request, env: Env): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)
  const userId = await authenticatedUser(request, env)
  if (!userId) return jsonResponse({ error: 'Unauthorized' }, 401)
  const sessionId = parseSessionId(request)
  const grant = sessionId && await env.AUTH_DB.prepare("DELETE FROM passkey_management_grants WHERE session_id = ? AND action = 'add' AND expires_at > ? RETURNING session_id")
    .bind(await sessionStorageId(sessionId), Date.now()).first()
  if (!grant) return jsonResponse({ error: 'Passkey verification required' }, 401)
  try {
    if (!await validateUnlockedProfile(request, env, userId)) return jsonResponse({ error: 'Vault unlock required' }, 401)
    const { rpID } = relyingParty(request, env)
    const accountLabel = passkeyAccountLabel(userId)
    const prfSalt = base64(crypto.getRandomValues(new Uint8Array(32)))
    const existing = await env.AUTH_DB.prepare('SELECT credential_id FROM passkey_credentials WHERE user_id = ?').bind(userId).all<{ credential_id: string }>()
    const options = await generateRegistrationOptions({
      rpName: 'Linger', rpID, userID: userIdBytes(userId), ...accountLabel,
      attestationType: 'none', excludeCredentials: (existing.results ?? []).map(item => ({ id: item.credential_id })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      extensions: { prf: { eval: { first: fromBase64url(PASSKEY_PRF_INPUT) } } },
    })
    const wrapOptions = await generateAuthenticationOptions({
      rpID, userVerification: 'required', allowCredentials: [],
      extensions: { prf: { eval: { first: fromBase64url(PASSKEY_PRF_INPUT) } } },
    })
    const cookie = await beginChallenge(env, 'add', userId, prfSalt, options.challenge, wrapOptions.challenge,
      { sessionId: await sessionStorageId(sessionId!), days: 1 })
    return withChallengeCookie(jsonResponse({ options, wrapOptions, userId, prfInput: PASSKEY_PRF_INPUT, prfSalt }), cookie, env)
  } catch { return jsonResponse({ error: 'Passkey setup failed' }, 500) }
}

export async function addVerify(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)
  const browserSessionId = parseSessionId(request)
  const browserSession = browserSessionId ? await getPasskeySessionInfo(browserSessionId, env) : null
  const userId = browserSession?.userId
  if (!userId) return withClearedChallengeCookie(jsonResponse({ error: 'Unauthorized' }, 401), env)
  if (!await validateUnlockedProfile(request, env, userId)) return withClearedChallengeCookie(jsonResponse({ error: 'Vault unlock required' }, 401), env)
  const body = await readJson(request)
  if (!body || !validWebAuthnResponse(body.response) || !validWebAuthnResponse(body.assertion) ||
    !validWrappedKey(body.wrappedMasterKey) || !validHkdfSalt(body.prfSalt)) return withClearedChallengeCookie(jsonResponse({ error: 'Invalid passkey response' }, 400), env)
  const challenge = await consumeChallenge(request, env, 'add')
  const sessionHandle = await sessionStorageId(browserSessionId!)
  if (!challenge?.user_id || challenge.user_id !== userId || !challenge.prf_salt || challenge.prf_salt !== body.prfSalt ||
    challenge.device_unlock_session_id !== sessionHandle) {
    return withClearedChallengeCookie(jsonResponse({ error: 'Challenge expired' }, 400), env)
  }
  try {
    const { origin, rpID } = relyingParty(request, env)
    const result = await verifyRegistrationResponse({
      response: body.response as RegistrationResponseJSON,
      expectedChallenge: challenge.challenge, expectedOrigin: origin, expectedRPID: rpID,
      requireUserVerification: true,
    })
    if (!result.verified || !result.registrationInfo) throw new Error('Not verified')
    const credential = result.registrationInfo.credential
    const assertion = body.assertion as AuthenticationResponseJSON
    if (assertion.id !== credential.id || (assertion.response.userHandle != null && assertion.response.userHandle !== base64url(new TextEncoder().encode(userId)))) throw new Error('New credential assertion mismatch')
    const assertionVerification = await verifyAuthenticationResponse({
      response: assertion, expectedChallenge: challenge.wrap_challenge,
      expectedOrigin: origin, expectedRPID: rpID,
      credential: { id: credential.id, publicKey: credential.publicKey, counter: credential.counter,
        transports: credential.transports },
      requireUserVerification: true,
    })
    if (!assertionVerification.verified) throw new Error('PRF assertion failed')
    const inserted = await env.AUTH_DB.prepare(`INSERT INTO passkey_credentials
      (credential_id, user_id, public_key, counter, transports, prf_salt, wrapped_master_key, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM auth_sessions s WHERE s.id = ? AND s.user_id = ? AND s.revoked = 0 AND s.expires_at > ?
          AND (s.credential_id IS NULL OR EXISTS (
            SELECT 1 FROM passkey_credentials c WHERE c.credential_id = s.credential_id AND c.user_id = s.user_id
          ))
      )`)
      .bind(credential.id, userId, publicKeyBytes(credential.publicKey), assertionVerification.authenticationInfo.newCounter,
        transportList((body.response as RegistrationResponseJSON).response.transports), challenge.prf_salt, body.wrappedMasterKey, Date.now(),
        await sessionStorageId(browserSessionId!), userId, Date.now()).run()
    if (!inserted.success || inserted.meta.changes !== 1) throw new Error('Passkey session ended')
    if (env.DIARY_WRITER) {
      const handle = await sessionStorageId(browserSessionId!)
      const notify = env.DIARY_WRITER.getByName(userId)
        .notifySyncEvent({ type: 'PASSKEYS_UPDATED', action: 'added' }, handle)
        .catch(() => { console.warn('Diary socket passkey add notification failed') })
      if (waitUntil) waitUntil(notify)
      else await notify
    }
    return withClearedChallengeCookie(jsonResponse({ ok: true, userId }), env)
  } catch { return withClearedChallengeCookie(jsonResponse({ error: 'Passkey setup failed' }, 400), env) }
}

export async function listCredentials(request: Request, env: Env): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)
  const sessionId = parseSessionId(request)
  const session = sessionId ? await getPasskeySessionInfo(sessionId, env) : null
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)
  if (request.headers.get('X-Linger-Vault-User') !== session.userId || !await validateUnlockedProfile(request, env, session.userId)) {
    return jsonResponse({ error: 'Vault unlock required' }, 401)
  }
  const result = await env.AUTH_DB.prepare('SELECT credential_id, created_at, name_envelope, last_used_at FROM passkey_credentials WHERE user_id = ? ORDER BY created_at, credential_id')
    .bind(session.userId).all<{ credential_id: string; created_at: number; name_envelope: string | null; last_used_at: number | null }>()
  const credentials = await Promise.all((result.results ?? []).map(async row => {
    let name: string | undefined
    let nameEnvelope: string | undefined
    if (row.name_envelope) {
      try {
        const metadata = await openVaultValue<{ name: string }>(request.headers.get('X-Linger-Vault-Key')!, session.userId, `passkey-name:${row.credential_id}`, row.name_envelope)
        if (typeof metadata.name === 'string') name = metadata.name
      } catch {
        // Client-encrypted labels use a browser-only HKDF subkey the server
        // does not possess; return the envelope for local decryption.
        nameEnvelope = row.name_envelope
      }
    }
    return {
      credentialId: row.credential_id,
      createdAt: row.created_at,
      ...(name ? { name } : {}),
      ...(nameEnvelope ? { nameEnvelope } : {}),
      ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
    }
  }))
  return jsonResponse({
    credentials,
    currentCredentialId: session.credentialId,
  })
}

function isValidClientNameEnvelope(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('v1.') || value.length < 40 || value.length > 4096) return false
  const parts = value.split('.')
  return parts.length === 3 && /^[A-Za-z0-9_-]+$/.test(parts[1]) && /^[A-Za-z0-9_-]+$/.test(parts[2])
}

export async function renameCredential(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)
  const sessionId = parseSessionId(request)
  const session = sessionId ? await getPasskeySessionInfo(sessionId, env) : null
  if (!session || !await validateUnlockedProfile(request, env, session.userId)) return jsonResponse({ error: 'Vault unlock required' }, 401)
  const body = await readJson(request)
  if (!body || typeof body.credentialId !== 'string' || !body.credentialId || body.credentialId.length > 1024) {
    return jsonResponse({ error: 'Invalid passkey name' }, 400)
  }
  let envelope: string
  if (body.nameEnvelope !== undefined) {
    if (body.name !== undefined || !isValidClientNameEnvelope(body.nameEnvelope)) {
      return jsonResponse({ error: 'Invalid passkey name' }, 400)
    }
    envelope = body.nameEnvelope
  } else {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 80 || hasControlCharacters(body.name)) {
      return jsonResponse({ error: 'Invalid passkey name' }, 400)
    }
    envelope = await sealVaultValue(request.headers.get('X-Linger-Vault-Key')!, session.userId, `passkey-name:${body.credentialId}`, { name: body.name.trim() })
  }
  // Rename changes display metadata only, and still requires a live unlocked
  // session at commit time. It cannot modify keys or authorize another account.
  const handle = await sessionStorageId(sessionId!)
  const updated = await env.AUTH_DB.prepare(`UPDATE passkey_credentials SET name_envelope = ?
    WHERE credential_id = ? AND user_id = ? AND EXISTS (
      SELECT 1 FROM auth_sessions s WHERE s.id = ? AND s.user_id = ? AND s.revoked = 0 AND s.expires_at > ?
        AND (s.credential_id IS NULL OR EXISTS (
          SELECT 1 FROM passkey_credentials c WHERE c.credential_id = s.credential_id AND c.user_id = s.user_id
        ))
    ) RETURNING credential_id`)
    .bind(envelope, body.credentialId, session.userId, handle, session.userId, Date.now()).first()
  if (!updated) return jsonResponse({ error: 'Credential or session unavailable' }, 409)
  if (env.DIARY_WRITER) {
    const notify = env.DIARY_WRITER.getByName(session.userId)
      .notifySyncEvent({ type: 'PASSKEYS_UPDATED', action: 'renamed' }, handle)
      .catch(() => { console.warn('Diary socket passkey rename notification failed') })
    if (waitUntil) waitUntil(notify)
    else await notify
  }
  return jsonResponse({ ok: true })
}

export async function deleteCredential(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)
  const sessionId = parseSessionId(request)
  const session = sessionId ? await getPasskeySessionInfo(sessionId, env) : null
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)
  if (request.headers.get('X-Linger-Vault-User') !== session.userId || !await validateUnlockedProfile(request, env, session.userId)) {
    return jsonResponse({ error: 'Vault unlock required' }, 401)
  }
  const body = await readJson(request)
  if (!body || typeof body.credentialId !== 'string' || !body.credentialId || body.credentialId.length > 1024) {
    return jsonResponse({ error: 'Invalid credential' }, 400)
  }
  if (body.credentialId === session.credentialId) return jsonResponse({ error: 'Current credential cannot be deleted' }, 409)
  const grant = await env.AUTH_DB.prepare("DELETE FROM passkey_management_grants WHERE session_id = ? AND action = 'delete' AND expires_at > ? RETURNING session_id")
    .bind(await sessionStorageId(sessionId!), Date.now()).first()
  if (!grant) return jsonResponse({ error: 'Passkey verification required' }, 401)
  // D1 batch executes these statements as one transaction. The guarded DELETE
  // makes the final-credential check atomic with removal, including concurrent deletes.
  const deletion = env.AUTH_DB.prepare(`DELETE FROM passkey_credentials
    WHERE credential_id = ? AND user_id = ? AND (SELECT COUNT(*) FROM passkey_credentials WHERE user_id = ?) > 1
      AND EXISTS (
        SELECT 1 FROM auth_sessions s WHERE s.id = ? AND s.user_id = ? AND s.revoked = 0 AND s.expires_at > ?
          AND (s.credential_id IS NULL OR EXISTS (
            SELECT 1 FROM passkey_credentials current_c WHERE current_c.credential_id = s.credential_id AND current_c.user_id = s.user_id
          ))
      ) RETURNING credential_id`).bind(body.credentialId, session.userId, session.userId,
        await sessionStorageId(sessionId!), session.userId, Date.now())
  const revocation = env.AUTH_DB.prepare(`UPDATE auth_sessions
    SET user_id = NULL, credential_id = NULL, revoked = 1, data = NULL,
        device_unlock_id = NULL, device_unlock_digest = NULL, device_unlock_expires_at = NULL,
        device_unlock_confirmed_days = NULL, device_unlock_confirmed_until = NULL
    WHERE credential_id = ? AND user_id = ? AND NOT EXISTS (
      SELECT 1 FROM passkey_credentials c WHERE c.credential_id = ? AND c.user_id = ?
    ) RETURNING id`)
    .bind(body.credentialId, session.userId, body.credentialId, session.userId)
  const [deleted, revokedSessions] = await env.AUTH_DB.batch([deletion, revocation]) as unknown as [
    { results?: Array<{ credential_id: string }> },
    { results?: Array<{ id?: unknown }> },
  ]
  if (!deleted?.results?.length) {
    if (!await getPasskeySessionInfo(sessionId!, env)) return jsonResponse({ error: 'Unauthorized' }, 401)
    const existing = await env.AUTH_DB.prepare('SELECT credential_id FROM passkey_credentials WHERE credential_id = ? AND user_id = ?')
      .bind(body.credentialId, session.userId).first<{ credential_id: string }>()
    return existing ? jsonResponse({ error: 'Last credential cannot be deleted' }, 409) : jsonResponse({ error: 'Credential not found' }, 404)
  }
  if (env.DIARY_WRITER) {
    const handles = (revokedSessions?.results ?? [])
      .map(row => row.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
    const writer = env.DIARY_WRITER.getByName(session.userId)
    const sourceHandle = await sessionStorageId(sessionId!)
    const notify = Promise.allSettled([
      ...handles.map(handle => writer.revokeSocketSession(handle)),
      writer.notifySyncEvent({ type: 'PASSKEYS_UPDATED', action: 'deleted' }, sourceHandle),
    ]).catch(() => { console.warn('Diary socket credential deletion notification failed') })
    if (waitUntil) waitUntil(notify)
    else await notify
  }
  return jsonResponse({ ok: true })
}

export async function revokeOtherSessions(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)
  const sessionId = parseSessionId(request)
  const session = sessionId ? await getPasskeySessionInfo(sessionId, env) : null
  if (!session) return jsonResponse({ error: 'Unauthorized' }, 401)
  if (request.headers.get('X-Linger-Vault-User') !== session.userId || !await validateUnlockedProfile(request, env, session.userId)) {
    return jsonResponse({ error: 'Vault unlock required' }, 401)
  }
  const currentHandle = await sessionStorageId(sessionId!)
  const grant = await env.AUTH_DB.prepare("DELETE FROM passkey_management_grants WHERE session_id = ? AND action = 'revoke_sessions' AND expires_at > ? RETURNING session_id")
    .bind(currentHandle, Date.now()).first()
  if (!grant) return jsonResponse({ error: 'Passkey verification required' }, 401)
  const result = await env.AUTH_DB.prepare(
    `UPDATE auth_sessions
    SET user_id = NULL, credential_id = NULL, revoked = 1, data = NULL,
        device_unlock_id = NULL, device_unlock_digest = NULL, device_unlock_expires_at = NULL,
        device_unlock_confirmed_days = NULL, device_unlock_confirmed_until = NULL
    WHERE user_id = ? AND id != ? AND revoked = 0 AND EXISTS (
      SELECT 1 FROM auth_sessions s WHERE s.id = ? AND s.user_id = ? AND s.revoked = 0 AND s.expires_at > ?
        AND (s.credential_id IS NULL OR EXISTS (
          SELECT 1 FROM passkey_credentials c WHERE c.credential_id = s.credential_id AND c.user_id = s.user_id
        ))
    ) RETURNING id`,
  ).bind(session.userId, currentHandle, currentHandle, session.userId, Date.now()).all<{ id: string }>()
  const handles = result.results.map(row => row.id)
  if (!handles.length && !await getPasskeySessionInfo(sessionId!, env)) {
    return jsonResponse({ error: 'Unauthorized' }, 401)
  }
  if (handles.length && env.DIARY_WRITER) {
    const notify = env.DIARY_WRITER.getByName(session.userId)
      .revokeSocketSessions(handles)
      .catch(() => { console.warn('Diary socket revoke-others notification failed') })
    if (waitUntil) waitUntil(notify)
    else await notify
  }
  return jsonResponse({ ok: true, revoked: handles.length })
}

async function resetDiaryWriterVaultMetadata(env: Env, userId: string): Promise<void> {
  try {
    // Optional call: a not-yet-redeployed Worker may not implement it yet.
    // The writer also drops undecryptable caches on read, so a failed
    // reset here is recoverable rather than fatal.
    await env.DIARY_WRITER?.getByName(userId).resetVaultMetadata?.(userId)
  } catch {
    console.warn('DiaryWriter vault metadata reset failed')
  }
}

export async function migrateVaultKeyDomain(request: Request, env: Env): Promise<Response> {
  const rejected = sameOrigin(request, env)
  if (rejected) return rejected
  if (!hasAuthDb(env)) return jsonResponse({ error: 'Passkeys unavailable' }, 503)

  const rate = await checkAuthRateLimit(request, env, 'passkey-migrate-key', 20, 5 * 60_000)
  if (!rate.allowed) return jsonResponse({ error: 'Too many requests' }, 429, { 'Retry-After': String(rate.retryAfter) })

  const sessionId = parseSessionId(request)
  const headerUserId = request.headers.get('X-Linger-Vault-User')
  const serverKey = request.headers.get('X-Linger-Vault-Key')
  const session = sessionId ? await getPasskeySessionInfo(sessionId, env) : null
  if (!session || !headerUserId || session.userId !== headerUserId || !validVaultKey(serverKey)) {
    return jsonResponse({ error: 'Unauthorized' }, 401)
  }

  const body = await readJson(request)
  const legacyVaultKey = typeof body?.legacyVaultKey === 'string' ? body.legacyVaultKey : null
  if (!validVaultKey(legacyVaultKey) || legacyVaultKey === serverKey) {
    return jsonResponse({ error: 'Invalid migration request' }, 400)
  }

  const userRow = await env.AUTH_DB.prepare(
    'SELECT account_envelope, revision, key_domain_version FROM passkey_users WHERE id = ?',
  ).bind(session.userId).first<{ account_envelope: string | null; revision: number; key_domain_version: number }>()
  if (!userRow?.account_envelope) return jsonResponse({ error: 'Unauthorized' }, 401)

  // The profile envelope proves which key currently seals it: the legacy
  // master key (v1, or a v2 row misflagged by a client that predates domain
  // separation) or the domain-separated server key (already migrated).
  let profile: unknown
  let profileSealedWithLegacy = false
  try {
    profile = await openVaultValue<unknown>(legacyVaultKey, session.userId, 'account-metadata', userRow.account_envelope)
    profileSealedWithLegacy = true
  } catch {
    try {
      profile = await openVaultValue<unknown>(serverKey, session.userId, 'account-metadata', userRow.account_envelope)
    } catch {
      return jsonResponse({ error: 'Unauthorized' }, 401)
    }
  }

  // Verify the submitted domain-separated server subkey actually derives from
  // the supplied legacy master key so a client mismatch cannot re-seal data
  // under an unrecoverable key.
  const expectedServerKey = await deriveServerVaultKey(legacyVaultKey)
  if (!constantTimeEqual(expectedServerKey, serverKey)) {
    return jsonResponse({ error: 'Invalid migration request' }, 400)
  }

  if (!profileSealedWithLegacy && userRow.key_domain_version >= 2) {
    // Already current. Retry the cache reset so a reset that failed during
    // the original migration is not lost behind the version flag.
    await resetDiaryWriterVaultMetadata(env, session.userId)
    return jsonResponse({ ok: true, migrated: false })
  }

  const sessionHandle = await sessionStorageId(sessionId!)
  const now = Date.now()
  const sessionGuard = `EXISTS (SELECT 1 FROM auth_sessions s WHERE s.id = ? AND s.user_id = ? AND ${ACTIVE_SESSION})`
  const userVersionGuard = 'EXISTS (SELECT 1 FROM passkey_users u WHERE u.id = ? AND u.revision = ? AND u.key_domain_version = ?)'
  const guardArgs = [sessionHandle, session.userId, now, session.userId, userRow.revision, userRow.key_domain_version]

  const statements: D1PreparedStatement[] = []
  const newAccountEnvelope = profileSealedWithLegacy
    ? await sealVaultValue(serverKey, session.userId, 'account-metadata', profile)
    : userRow.account_envelope

  const refreshRow = await env.AUTH_DB.prepare(
    'SELECT envelope FROM google_refresh_vault WHERE user_id = ?',
  ).bind(session.userId).first<{ envelope: string | null }>()
  if (refreshRow?.envelope) {
    try {
      const refreshValue = await openVaultValue<unknown>(legacyVaultKey, session.userId, 'google-refresh-token', refreshRow.envelope)
      const newRefreshEnvelope = await sealVaultValue(serverKey, session.userId, 'google-refresh-token', refreshValue)
      // Guarded by envelope, passkey_users revision/version, and live session
      // so neither a rotated token nor a conflicting/revoked migration commits.
      statements.push(
        env.AUTH_DB.prepare(`UPDATE google_refresh_vault SET envelope = ? WHERE user_id = ? AND envelope = ? AND ${sessionGuard} AND ${userVersionGuard}`)
          .bind(newRefreshEnvelope, session.userId, refreshRow.envelope, ...guardArgs),
      )
    } catch {
      try {
        await openVaultValue<unknown>(serverKey, session.userId, 'google-refresh-token', refreshRow.envelope)
        // Already sealed with the server key (partial earlier migration).
      } catch {
        // Unreadable under either key: drop the row so re-consent can
        // replace it instead of blocking migration (and login) forever.
        statements.push(
          env.AUTH_DB.prepare(`DELETE FROM google_refresh_vault WHERE user_id = ? AND envelope = ? AND ${sessionGuard} AND ${userVersionGuard}`)
            .bind(session.userId, refreshRow.envelope, ...guardArgs),
        )
      }
    }
  }

  const credRows = await env.AUTH_DB.prepare(
    'SELECT credential_id, name_envelope FROM passkey_credentials WHERE user_id = ? AND name_envelope IS NOT NULL',
  ).bind(session.userId).all<{ credential_id: string; name_envelope: string }>()
  for (const cred of credRows.results) {
    const purpose = `passkey-name:${cred.credential_id}`
    try {
      const nameValue = await openVaultValue<unknown>(legacyVaultKey, session.userId, purpose, cred.name_envelope)
      const newNameEnvelope = await sealVaultValue(serverKey, session.userId, purpose, nameValue)
      statements.push(
        env.AUTH_DB.prepare(`UPDATE passkey_credentials SET name_envelope = ? WHERE credential_id = ? AND user_id = ? AND name_envelope = ? AND ${sessionGuard} AND ${userVersionGuard}`)
          .bind(newNameEnvelope, cred.credential_id, session.userId, cred.name_envelope, ...guardArgs),
      )
    } catch {
      try {
        await openVaultValue<unknown>(serverKey, session.userId, purpose, cred.name_envelope)
        // Already sealed with the server key.
      } catch {
        // A damaged label must not block migration; credential listing
        // already tolerates a missing name.
        statements.push(
          env.AUTH_DB.prepare(`UPDATE passkey_credentials SET name_envelope = NULL WHERE credential_id = ? AND user_id = ? AND name_envelope = ? AND ${sessionGuard} AND ${userVersionGuard}`)
            .bind(cred.credential_id, session.userId, cred.name_envelope, ...guardArgs),
        )
      }
    }
  }

  // Commit passkey_users last so all secondary statements observe the pre-migration
  // revision/key_domain_version inside the single D1 transaction.
  statements.push(
    env.AUTH_DB.prepare(
      `UPDATE passkey_users SET account_envelope = ?, revision = revision + 1, key_domain_version = 2 WHERE id = ? AND revision = ? AND key_domain_version = ? AND ${sessionGuard}`,
    ).bind(newAccountEnvelope, session.userId, userRow.revision, userRow.key_domain_version, sessionHandle, session.userId, now),
  )

  const results = await env.AUTH_DB.batch(statements)
  const userResult = results.at(-1)
  if (!userResult?.success || userResult.meta.changes !== 1) {
    if (!await getPasskeySessionInfo(sessionId!, env)) {
      return jsonResponse({ error: 'Unauthorized' }, 401)
    }
    // A concurrent login may have completed the migration first; if the
    // server key now opens the profile, this attempt is already satisfied.
    const current = await env.AUTH_DB.prepare(
      'SELECT account_envelope, key_domain_version FROM passkey_users WHERE id = ?',
    ).bind(session.userId).first<{ account_envelope: string | null; key_domain_version: number }>()
    if (current?.account_envelope && current.key_domain_version >= 2) {
      try {
        await openVaultValue<unknown>(serverKey, session.userId, 'account-metadata', current.account_envelope)
        await resetDiaryWriterVaultMetadata(env, session.userId)
        return jsonResponse({ ok: true, migrated: false })
      } catch { /* fall through to the conflict response */ }
    }
    return jsonResponse({ error: 'Vault migration conflicted; please retry' }, 409)
  }

  await resetDiaryWriterVaultMetadata(env, session.userId)

  return jsonResponse({ ok: true, migrated: true })
}

function fromBase64url(input: string): Uint8Array {
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - input.length % 4) % 4)
  const binary = atob(base64)
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}
