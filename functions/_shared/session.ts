import type { S3BackupRequest, S3WorkflowService } from './s3Workflow'
import type { PublicChange, WriteCommand, WriteReply } from '../../src/lib/diaryProtocol'
import { createD1Session, isD1SessionRevoked, readD1Session, readD1SessionByStorageId, revokeD1Session, saveD1Session } from './authStore'

export const SESSION_TTL = 60 * 60 * 24 * 30 // 30 days

const COOKIE_NAME = 'linger_session'
const HOST_COOKIE_NAME = '__Host-linger_session'
const OAUTH_STATE_COOKIE_NAME = 'linger_oauth_state'
const HOST_OAUTH_STATE_COOKIE_NAME = '__Host-linger_oauth_state'
const OAUTH_PKCE_COOKIE_NAME = 'linger_oauth_pkce'
const SECURE_OAUTH_PKCE_COOKIE_NAME = '__Secure-linger_oauth_pkce'
const PENDING_REFRESH_COOKIE_NAME = 'linger_oauth_refresh'
const SECURE_PENDING_REFRESH_COOKIE_NAME = '__Secure-linger_oauth_refresh'
const SETUP_PENDING_REFRESH_COOKIE_NAME = 'linger_oauth_setup_refresh'
const SECURE_SETUP_PENDING_REFRESH_COOKIE_NAME = '__Secure-linger_oauth_setup_refresh'
export const OAUTH_STATE_TTL = 300
export const PENDING_REFRESH_TTL = 300

export interface Env {
  AUTH_DB?: D1Database
  GOOGLE_CLIENT_ID: string
  GOOGLE_CLIENT_SECRET: string
  SESSION_DOMAIN: string
  TURNSTILE_SECRET?: string
  VITE_TURNSTILE_FRAME_ORIGIN?: string
  RISC_INDEX_PEPPER?: string
  CF_PAGES_COMMIT_SHA?: string
  S3_WORKFLOW_SERVICE?: S3WorkflowService
  S3_SYNC_INDEX?: { getByName(name: string): { backup(input: S3BackupRequest): Promise<Response> } }
  DIARY_WRITER?: {
    getByName(name: string): {
      pointers(): Promise<{ folder?: string; preferences?: string }>
      coordinate(command: WriteCommand, handle: string): Promise<WriteReply>
      fetch(request: Request): Promise<Response>
      notifySyncEvent(event: PublicChange, sourceHandle?: string): Promise<void>
      revokeSocketSession(sessionHandle: string): Promise<void>
      revokeSocketSessions(sessionHandles: string[]): Promise<void>
      revokeAllSockets(): Promise<void>
      resetVaultMetadata(accountKey: string): Promise<void>
    }
  }
}

export interface SessionData {
  user_id?: string // random passkey principal, never a Google identifier
  vault_key?: string // request memory only; never serialize
  vault_snapshot?: SessionData // request-local baseline for merging encrypted metadata
  access_token?: string
  expires_at?: number // ms since epoch; only in the current request
  folder_id?: string
  renewed_at?: number // ms since epoch — throttles sliding session renewal
  email?: string
  changes_start_page_token?: string // Drive Changes API page token for incremental sync
  client_id?: string // OAuth client ID associated with the verified account session
  id_token?: string // Google-signed JWT (openid scope) — handed to AWS STS AssumeRoleWithWebIdentity for self-hosted S3
  id_token_verified?: boolean // true only after local Google signature/claims validation
  google_sub?: string // stable per-user Google account ID, decoded once from id_token; not re-derived on refresh since it never changes
  s3_settings_negative_cache_at?: number // ms since epoch — last time a save/delete confirmed no s3_settings.json exists, so Drive-only users don't pay a files.list lookup on every save
  s3_settings_file_id?: string // Drive fileId of s3_settings.json, cached like folder_id so every mirror/poll doesn't pay a files.list lookup just to find the settings file — never the settings *content* itself (see s3Settings.ts's loadS3SettingsRecord), since a stale bucket/roleArn/enabled value could mirror content to a bucket the user just disabled or changed
  s3_status_file_id?: string // Drive fileId of s3_sync_status.json (see s3Settings.ts) — split out of s3_settings.json so background sync-status writes never share a file (and thus a last-write-wins overwrite) with the user's own config saves. Cached the same way and for the same reason as s3_settings_file_id
  s3_status_negative_cache_at?: number // ms since epoch — mirrors s3_settings_negative_cache_at, but for "no s3_sync_status.json exists yet". Without this, every mirror on an account that syncs cleanly (recordMirrorSuccess is a no-op when there's no error to clear, so the status file may never even get created) would pay a files.list lookup on every single save, forever
  milestones_file_id?: string // Drive fileId of milestones.json, cached per folder so GET/PUT avoid files.list round trips
}

// These Drive file ids and negative lookups are scoped to folder_id. Clear them
// whenever account-level folder reconciliation moves a session to another folder.
export function invalidateFolderScopedS3Cache(session: SessionData): void {
  session.s3_settings_file_id = undefined
  session.s3_status_file_id = undefined
  session.s3_settings_negative_cache_at = undefined
  session.s3_status_negative_cache_at = undefined
  session.milestones_file_id = undefined
}

export interface Data extends Record<string, unknown> {
  sessionId: string
  accessToken: string
  idToken?: string
  session: SessionData
}

export function validateRequestAccount(request: Request, session: SessionData): Response | null {
  const expected = session.google_sub ? `sub:${session.google_sub}`
    : session.email ? `email:${encodeURIComponent(session.email.trim().toLowerCase())}` : null
  if (expected && request.headers.get('X-Linger-Account') === expected) return null
  // Do not clear the cookie: it may belong to the new account in another tab.
  return jsonResponse({ error: 'Account changed', code: 'account_changed' }, 401, { 'X-Linger-Account-Changed': '1' })
}

function findCookieValue(header: string, names: string[]): string | null {
  for (const target of names) {
    for (const part of header.split(';')) {
      const trimmed = part.trim()
      const eq = trimmed.indexOf('=')
      if (eq === -1 || trimmed.slice(0, eq) !== target) continue
      const value = trimmed.slice(eq + 1)
      if (!value) continue
      try { return decodeURIComponent(value) || null } catch { return null }
    }
  }
  return null
}

export function parseSessionId(request: Request): string | null {
  const header = request.headers.get('Cookie') ?? ''
  return findCookieValue(header, [HOST_COOKIE_NAME, COOKIE_NAME])
}

export async function getSession(sessionId: string, env: Env, vaultKey?: string): Promise<SessionData | null> {
  if (!env.AUTH_DB) return null
  return readD1Session(sessionId, { ...env, AUTH_DB: env.AUTH_DB }, vaultKey)
}

// Only trusted service RPC may supply an internal storage handle.
export async function getSessionByStorageId(storageId: string, env: Env, vaultKey?: string): Promise<SessionData | null> {
  if (!env.AUTH_DB) return null
  return readD1SessionByStorageId(storageId, { ...env, AUTH_DB: env.AUTH_DB }, vaultKey)
}

export async function saveSession(sessionId: string, session: SessionData, env: Env): Promise<void> {
  if (!env.AUTH_DB) throw new SessionRevokedError('Passkey storage unavailable')
  return saveD1Session(sessionId, session, { ...env, AUTH_DB: env.AUTH_DB })
}

export async function createSession(sessionId: string, session: SessionData, env: Env): Promise<void> {
  if (!env.AUTH_DB) throw new SessionRevokedError('Passkey storage unavailable')
  return createD1Session(sessionId, session, { ...env, AUTH_DB: env.AUTH_DB })
}

export async function isSessionRevoked(sessionId: string, env: Env): Promise<boolean> {
  if (!env.AUTH_DB) return false
  return isD1SessionRevoked(sessionId, { ...env, AUTH_DB: env.AUTH_DB })
}

export class RefreshTokenInvalidError extends Error {}
export class SessionRevokedError extends RefreshTokenInvalidError {}

export async function getValidSession(_sessionId: string, session: SessionData, _env: Env, opts: { forceRefresh?: boolean } = {}): Promise<SessionData> {
  if (!opts.forceRefresh && session.access_token && session.expires_at && session.expires_at > Date.now() + 60_000) return session
  throw new Error("Google credentials are request-scoped; sign in again")
}

export async function getValidAccessToken(sessionId: string, session: SessionData, env: Env): Promise<string> {
  const validSession = await getValidSession(sessionId, session, env)
  if (!validSession.access_token) throw new Error("Google access token is not available in this request")
  return validSession.access_token
}

export async function getValidIdToken(sessionId: string, session: SessionData, env: Env): Promise<string | null> {
  const validSession = await getValidSession(sessionId, session, env)
  return validSession.id_token_verified && validSession.id_token ? validSession.id_token : null
}

export function makeSessionCookie(sessionId: string, maxAge: number, secure = true): string {
  const secureFlag = secure ? '; Secure' : ''
  const name = secure ? HOST_COOKIE_NAME : COOKIE_NAME
  return `${name}=${encodeURIComponent(sessionId)}; HttpOnly${secureFlag}; SameSite=Strict; Path=/; Max-Age=${maxAge}`
}

export function clearSessionCookie(secure = true): string {
  const secureFlag = secure ? '; Secure' : ''
  const name = secure ? HOST_COOKIE_NAME : COOKIE_NAME
  return `${name}=; HttpOnly${secureFlag}; SameSite=Strict; Path=/; Max-Age=0`
}

export function clearLegacySessionCookie(secure = true): string {
  const secureFlag = secure ? '; Secure' : ''
  return `${COOKIE_NAME}=; HttpOnly${secureFlag}; SameSite=Strict; Path=/; Max-Age=0`
}

function oauthCookieName(base: string, state?: string): string {
  if (state === undefined) return base
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(state)) throw new Error('Invalid OAuth state')
  return `${base}_${state}`
}

export function makeOAuthStateCookie(state: string, secure = true): string {
  const secureFlag = secure ? '; Secure' : ''
  const base = secure ? HOST_OAUTH_STATE_COOKIE_NAME : OAUTH_STATE_COOKIE_NAME
  return `${oauthCookieName(base, state)}=${encodeURIComponent(state)}; HttpOnly${secureFlag}; SameSite=Lax; Path=/; Max-Age=${OAUTH_STATE_TTL}`
}

export function clearOAuthStateCookie(secure = true, state?: string): string {
  const secureFlag = secure ? '; Secure' : ''
  const base = secure ? HOST_OAUTH_STATE_COOKIE_NAME : OAUTH_STATE_COOKIE_NAME
  return `${oauthCookieName(base, state)}=; HttpOnly${secureFlag}; SameSite=Lax; Path=/; Max-Age=0`
}

export function makeOAuthPkceCookie(verifier: string, secure = true, state?: string): string {
  const secureFlag = secure ? '; Secure' : ''
  const base = secure ? SECURE_OAUTH_PKCE_COOKIE_NAME : OAUTH_PKCE_COOKIE_NAME
  return `${oauthCookieName(base, state)}=${encodeURIComponent(verifier)}; HttpOnly${secureFlag}; SameSite=Lax; Path=/auth/callback; Max-Age=${OAUTH_STATE_TTL}`
}

export function clearOAuthPkceCookie(secure = true, state?: string): string {
  const secureFlag = secure ? '; Secure' : ''
  const base = secure ? SECURE_OAUTH_PKCE_COOKIE_NAME : OAUTH_PKCE_COOKIE_NAME
  return `${oauthCookieName(base, state)}=; HttpOnly${secureFlag}; SameSite=Lax; Path=/auth/callback; Max-Age=0`
}

export function parseOAuthPkceCookie(request: Request, state?: string): string | null {
  const header = request.headers.get('Cookie') ?? ''
  return findCookieValue(header, [
    oauthCookieName(SECURE_OAUTH_PKCE_COOKIE_NAME, state),
    oauthCookieName(OAUTH_PKCE_COOKIE_NAME, state),
  ])
}

export function parseOAuthStateCookie(request: Request, state?: string): string | null {
  const header = request.headers.get('Cookie') ?? ''
  return findCookieValue(header, [
    oauthCookieName(HOST_OAUTH_STATE_COOKIE_NAME, state),
    oauthCookieName(OAUTH_STATE_COOKIE_NAME, state),
  ])
}

const pendingRefreshEncoder = new TextEncoder()
const pendingRefreshSalt = pendingRefreshEncoder.encode('linger/pending-oauth-refresh/salt/v1')
const pendingRefreshInfo = pendingRefreshEncoder.encode('linger/pending-oauth-refresh/aes-gcm/v1')

function encodeBase64UrlBytes(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeBase64UrlBytes(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid encoding')
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4))
  return Uint8Array.from(binary, c => c.charCodeAt(0))
}

async function derivePendingRefreshKey(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', pendingRefreshEncoder.encode(secret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: pendingRefreshSalt, info: pendingRefreshInfo },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export async function sealPendingRefreshToken(refreshToken: string, googleSub: string, env: Env, userId?: string): Promise<string> {
  if (!refreshToken || !googleSub || !env.GOOGLE_CLIENT_SECRET) {
    throw new Error('Pending refresh token context required')
  }
  const key = await derivePendingRefreshKey(env.GOOGLE_CLIENT_SECRET)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const version = userId ? 2 : 1
  const aad = pendingRefreshEncoder.encode(JSON.stringify(
    userId ? ['linger-pending-refresh', 2, googleSub, userId] : ['linger-pending-refresh', 1, googleSub],
  ))
  const plaintext = pendingRefreshEncoder.encode(JSON.stringify({ token: refreshToken, exp: Date.now() + PENDING_REFRESH_TTL * 1000 }))
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plaintext))
  return `v${version}.${encodeBase64UrlBytes(iv)}.${encodeBase64UrlBytes(ciphertext)}`
}

export async function openPendingRefreshToken(value: string, expectedSub: string, env: Env, expectedUserId?: string): Promise<string | null> {
  if (!value || !expectedSub || !expectedUserId || !env.GOOGLE_CLIENT_SECRET || value.length > 8192) return null
  const parts = value.split('.')
  if (parts.length !== 3 || parts[0] !== 'v2') return null
  try {
    const iv = decodeBase64UrlBytes(parts[1])
    const ciphertext = decodeBase64UrlBytes(parts[2])
    if (iv.length !== 12 || ciphertext.length < 16) return null
    const key = await derivePendingRefreshKey(env.GOOGLE_CLIENT_SECRET)
    const aad = pendingRefreshEncoder.encode(JSON.stringify(['linger-pending-refresh', 2, expectedSub, expectedUserId]))
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ciphertext)
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(plaintext)) as { token?: unknown; exp?: unknown }
    if (typeof parsed?.token !== 'string' || !parsed.token) return null
    if (typeof parsed?.exp !== 'number' || !Number.isFinite(parsed.exp) || Date.now() >= parsed.exp) return null
    return parsed.token
  } catch {
    return null
  }
}

export async function sealSetupPendingRefreshToken(refreshToken: string, googleSub: string, env: Env): Promise<string> {
  if (!refreshToken || !googleSub || !env.GOOGLE_CLIENT_SECRET) {
    throw new Error('Pending refresh token context required')
  }
  const key = await derivePendingRefreshKey(env.GOOGLE_CLIENT_SECRET)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const aad = pendingRefreshEncoder.encode(JSON.stringify(['linger-pending-refresh-setup', 1]))
  const plaintext = pendingRefreshEncoder.encode(JSON.stringify({ token: refreshToken, sub: googleSub, exp: Date.now() + PENDING_REFRESH_TTL * 1000 }))
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plaintext))
  return `s1.${encodeBase64UrlBytes(iv)}.${encodeBase64UrlBytes(ciphertext)}`
}

export async function openSetupPendingRefreshToken(value: string, env: Env): Promise<{ token: string; sub: string } | null> {
  if (!value || !env.GOOGLE_CLIENT_SECRET || value.length > 8192) return null
  const parts = value.split('.')
  if (parts.length !== 3 || parts[0] !== 's1') return null
  try {
    const iv = decodeBase64UrlBytes(parts[1])
    const ciphertext = decodeBase64UrlBytes(parts[2])
    if (iv.length !== 12 || ciphertext.length < 16) return null
    const key = await derivePendingRefreshKey(env.GOOGLE_CLIENT_SECRET)
    const aad = pendingRefreshEncoder.encode(JSON.stringify(['linger-pending-refresh-setup', 1]))
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ciphertext)
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(plaintext)) as { token?: unknown; sub?: unknown; exp?: unknown }
    if (typeof parsed?.token !== 'string' || !parsed.token || typeof parsed?.sub !== 'string' || !parsed.sub) return null
    if (typeof parsed?.exp !== 'number' || !Number.isFinite(parsed.exp) || Date.now() >= parsed.exp) return null
    return { token: parsed.token, sub: parsed.sub }
  } catch {
    return null
  }
}

export function makePendingRefreshCookie(sealed: string, secure = true): string {
  const secureFlag = secure ? '; Secure' : ''
  const name = secure ? SECURE_PENDING_REFRESH_COOKIE_NAME : PENDING_REFRESH_COOKIE_NAME
  return `${name}=${encodeURIComponent(sealed)}; HttpOnly${secureFlag}; SameSite=Strict; Path=/auth/refresh; Max-Age=${PENDING_REFRESH_TTL}`
}

export function clearPendingRefreshCookie(secure = true): string {
  const secureFlag = secure ? '; Secure' : ''
  const name = secure ? SECURE_PENDING_REFRESH_COOKIE_NAME : PENDING_REFRESH_COOKIE_NAME
  return `${name}=; HttpOnly${secureFlag}; SameSite=Strict; Path=/auth/refresh; Max-Age=0`
}

export function parsePendingRefreshCookie(request: Request, secure = true): string | null {
  const header = request.headers.get('Cookie') ?? ''
  return findCookieValue(header, [secure ? SECURE_PENDING_REFRESH_COOKIE_NAME : PENDING_REFRESH_COOKIE_NAME])
}

export function makeSetupPendingRefreshCookie(sealed: string, secure = true): string {
  const secureFlag = secure ? '; Secure' : ''
  const name = secure ? SECURE_SETUP_PENDING_REFRESH_COOKIE_NAME : SETUP_PENDING_REFRESH_COOKIE_NAME
  return `${name}=${encodeURIComponent(sealed)}; HttpOnly${secureFlag}; SameSite=Strict; Path=/auth/passkey/register/verify; Max-Age=${PENDING_REFRESH_TTL}`
}

export function clearSetupPendingRefreshCookie(secure = true): string {
  const secureFlag = secure ? '; Secure' : ''
  const name = secure ? SECURE_SETUP_PENDING_REFRESH_COOKIE_NAME : SETUP_PENDING_REFRESH_COOKIE_NAME
  return `${name}=; HttpOnly${secureFlag}; SameSite=Strict; Path=/auth/passkey/register/verify; Max-Age=0`
}

export function parseSetupPendingRefreshCookie(request: Request, secure = true): string | null {
  const header = request.headers.get('Cookie') ?? ''
  return findCookieValue(header, [secure ? SECURE_SETUP_PENDING_REFRESH_COOKIE_NAME : SETUP_PENDING_REFRESH_COOKIE_NAME])
}

export async function removeEmailSessionIndex(email: string, sessionId: string, env: Env): Promise<void> {
  void email
  void sessionId
  void env
}

export async function addSubSessionIndex(sub: string, sessionId: string, env: Env): Promise<void> {
  // Google identifiers must never be used as persistent index keys.
  void sub
  void sessionId
  void env
}

export async function removeSubSessionIndex(sub: string, sessionId: string, env: Env): Promise<void> {
  void sub
  void sessionId
  void env
}

export async function invalidateSession(sessionId: string, _email: string | undefined, env: Env, _googleSub?: string): Promise<void> {
  if (!env.AUTH_DB) throw new SessionRevokedError('Passkey storage unavailable')
  await revokeD1Session(sessionId, { ...env, AUTH_DB: env.AUTH_DB })
}

export function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  })
}

function originOf(value: string): string | null {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

export function isLocalDevOrigin(origin: string | null | undefined): boolean {
  if (!origin) return false
  try {
    const parsed = new URL(origin)
    return parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  } catch {
    return false
  }
}

function allowedOrigins(env: Env): { origins: Set<string>; isLocalDev: boolean } {
  const origins = new Set<string>()
  const sessionOrigin = originOf(env.SESSION_DOMAIN)
  if (sessionOrigin) origins.add(sessionOrigin)

  // Local development commonly proxies Vite (5173) to Pages Functions (8788).
  const isLocalDev = isLocalDevOrigin(sessionOrigin)
  if (isLocalDev) {
    origins.add('http://localhost:5173')
    origins.add('http://127.0.0.1:5173')
  }

  return { origins, isLocalDev }
}

export function validateMutationOrigin(request: Request, env: Env): Response | null {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method.toUpperCase())) return null
  return validateSameOrigin(request, env)
}

export function validateWebSocketOrigin(request: Request, env: Env): Response | null {
  return validateSameOrigin(request, env)
}

function validateSameOrigin(request: Request, env: Env): Response | null {
  const { origins, isLocalDev } = allowedOrigins(env)
  const origin = request.headers.get('Origin')
  if (!origin || !origins.has(origin)) {
    return jsonResponse({ error: 'Forbidden' }, 403)
  }

  const fetchSite = request.headers.get('Sec-Fetch-Site')
  const allowedFetchSites = isLocalDev ? ['same-origin', 'same-site'] : ['same-origin']
  if (fetchSite && !allowedFetchSites.includes(fetchSite)) {
    return jsonResponse({ error: 'Forbidden' }, 403)
  }

  return null
}
