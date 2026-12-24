import { ENTRY_BYTES, ERROR_BYTES, readLimitedBytes, readLimitedText } from './limitedResponse'
import { setVaultKeyHeader } from '../lib/passkeyVault'
import { accountRequest, invalidateAccount } from '../lib/accountSession'
import { getAccessToken } from '../lib/oauthCredentials'
import type { DiaryEntry, LoadedDiaryEntry } from '../types'
import { parseDriveEntry } from '../utils/parseDriveEntry'

export const GOOGLE_DRIVE = 'https://www.googleapis.com'
export const DRIVE_FILES_URL = `${GOOGLE_DRIVE}/drive/v3/files`
// Use the same exposure indicators on list, change, read and upload responses.
// No collaborator identities or permission lists are needed.
export const DIARY_SUMMARY_FIELDS = 'id,name,modifiedTime,version,shared,ownedByMe,driveId'

interface DriveReadAuthorization {
  accessToken?: string | null
  verifyRefreshedToken?: () => Promise<string | null>
}

export function requiresGoogleToken(url: string): boolean {
  const pathname = new URL(url, window.location.origin).pathname
  return pathname.startsWith('/api/s3/')
}

export interface DriveFetchOptions {
  auth?: DriveReadAuthorization
  signal?: AbortSignal
  priority?: RequestPriority
  retry?: boolean
  timeoutMs?: number
  acceptStatuses?: number[]
  errorMessage?: string
}

export async function driveFetch(url: string, init: RequestInit = {}, options: DriveFetchOptions = {}): Promise<Response> {
  const target = new URL(url)
  if (target.origin !== GOOGLE_DRIVE || target.protocol !== 'https:' || target.username || target.password || target.hash ||
      !/^\/(?:drive\/v3\/(?:files|changes)|upload\/drive\/v3\/files)(?:\/|$)/.test(target.pathname)) {
    throw new TypeError('Invalid Google Drive API destination')
  }
  const { signal, priority, acceptStatuses = [], errorMessage = 'Could not access Google Drive' } = options
  const account = accountRequest({ signal })
  let token = options.auth?.accessToken ?? getAccessToken()
  let retriedCredentials = false

  for (let attempt = 0; ; attempt++) {
    account.assertCurrent()
    if (!token) throw new TokenExpiredError()
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000)
    const res = await fetch(target.href, {
      ...init,
      headers,
      credentials: 'omit',
      // Allow preflight reuse only for direct media updates. Reads must stay fresh.
      cache: init.method === 'PATCH' && target.pathname.startsWith('/upload/drive/v3/files/')
        && target.searchParams.get('uploadType') === 'media' ? 'default' : 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      ...(priority ? { priority } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    account.assertCurrent()
    if (res.ok || acceptStatuses.includes(res.status)) return res
    await res.body?.cancel()
    if (res.status === 401) {
      const freshToken = getAccessToken()
      if (!retriedCredentials && freshToken && freshToken !== token) {
        retriedCredentials = true
        token = options.auth?.verifyRefreshedToken ? await options.auth.verifyRefreshedToken() : freshToken
        continue
      }
      throw new TokenExpiredError()
    }
    if (options.retry !== false && shouldRetry(res.status) && attempt < MAX_RETRIES) {
      await waitForRetry(res, attempt, signal)
      continue
    }
    throw new DriveHttpError(res.status, errorMessage)
  }
}

export async function driveJson<T>(url: string, init?: RequestInit, options?: DriveFetchOptions): Promise<T> {
  const account = accountRequest({ signal: options?.signal })
  const res = await driveFetch(url, init, options)
  const data = await res.json() as T
  account.assertCurrent()
  return data
}

export class TokenExpiredError extends Error {
  constructor() {
    super('Session expired')
    this.name = 'TokenExpiredError'
  }
}

export class DriveHttpError extends Error {
  status: number
  constructor(status: number, body: string, readonly busy = false) {
    super(`API ${status}: ${body}`)
    this.name = 'DriveHttpError'
    this.status = status
  }
}

export class SaveConflictError extends Error {
  remote: LoadedDiaryEntry | null

  readonly replay: boolean

  constructor(remote: LoadedDiaryEntry | null, replay = false) {
    super('Entry was changed on another device')
    this.name = 'SaveConflictError'
    this.remote = remote
    this.replay = replay
  }
}

export interface SaveEntryOptions {
  operationId?: string
  fileId?: string
  baseVersion?: string | null
  baseContent?: string | null
  force?: boolean
  signal?: AbortSignal
  keepalive?: boolean
  controlKeepalive?: boolean
  asyncFinish?: boolean
  beforeAcquire?: () => Promise<void>
}

function shouldRetry(status: number): boolean {
  return status === 429 || status >= 500
}

function retryDelay(attempt: number): number {
  switch (attempt) {
    case 0:
      return 250
    case 1:
      return 500
    default:
      return 1000
  }
}

const MAX_RETRIES = 3

function assertAuthenticatedApiUrl(url: string): void {
  const target = new URL(url, window.location.origin)
  if (target.origin !== window.location.origin || !target.pathname.startsWith('/api/')) {
    throw new TypeError('Authenticated API requests must use this site’s /api/ routes')
  }
}

function waitForRetry(res: Response, attempt: number, signal?: AbortSignal | null): Promise<void> {
  const seconds = Number.parseFloat(res.headers.get('Retry-After') ?? '')
  const delay = Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1000
    : retryDelay(attempt) * (0.8 + 0.4 * Math.random())
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reject(new DOMException('Request cancelled', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, delay)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

// A response can arrive after a concurrent credential refresh. Do not let a
// 401 for the old credentials expire the newly restored session.
function replaceStaleCredentials(headers: Headers): boolean {
  const accessToken = getAccessToken()
  if (!accessToken || headers.get('Authorization') === `Bearer ${accessToken}`) return false
  headers.set('Authorization', `Bearer ${accessToken}`)
  return true
}

export async function apiFetch<T>(url: string, init?: RequestInit, acceptedStatuses: number[] = []): Promise<{ data: T; status: number; accessToken: string | null }> {
  assertAuthenticatedApiUrl(url)
  const needsGoogleAuth = requiresGoogleToken(url)
  const account = accountRequest(init)
  const headers = new Headers(account.init.headers)
  // Only the optional S3 API needs a Google token.
  headers.delete('X-Linger-Google-ID-Token')
  const token = needsGoogleAuth ? getAccessToken() : null
  if (token) headers.set('Authorization', `Bearer ${token}`)
  else headers.delete('Authorization')
  setVaultKeyHeader(headers)
  const requestInit = { ...account.init, headers, redirect: 'error' as RequestRedirect }
  let retriedCredentials = false
  for (let attempt = 0; ; attempt++) {
    account.assertCurrent()
    if (init?.signal?.aborted) throw new DOMException('Request cancelled', 'AbortError')
    const res = await fetch(url, { ...requestInit, credentials: 'include', cache: 'no-store' })
    account.assertCurrent()
    if (res.headers.get('X-Linger-Account-Changed') === '1' || res.headers.get('X-Linger-Session-Revoked') === '1') {
      invalidateAccount()
      // This account was replaced, so do not open the expired-session modal or
      // retain a pending save that could be retried after signing another user in.
      throw new DOMException('Account changed', 'AbortError')
    }

    if (res.ok || acceptedStatuses.includes(res.status)) {
      const data = await res.json() as T
      account.assertCurrent()
      return { data, status: res.status, accessToken: needsGoogleAuth ? (headers.get('Authorization')?.slice('Bearer '.length) ?? null) : null }
    }
    if (res.status === 304) return { data: null as T, status: 304, accessToken: needsGoogleAuth ? (headers.get('Authorization')?.slice('Bearer '.length) ?? null) : null }
    if (res.status === 401) {
      if (needsGoogleAuth && !retriedCredentials && replaceStaleCredentials(headers)) { retriedCredentials = true; continue }
      throw new TokenExpiredError()
    }
    if (res.status === 404) return { data: null as T, status: 404, accessToken: null }

    // Older S3 endpoints report contention using a message. Retain only
    // the classification, never the response text or arbitrary provider data.
    const busy = needsGoogleAuth && res.status === 409
      ? await readLimitedText(res, ERROR_BYTES).then(text =>
        /Another browser is syncing|backfill is already running|active backup run/.test(text),
      ).catch(() => false)
      : false
    if (!res.bodyUsed) await res.body?.cancel()
    if (shouldRetry(res.status) && attempt < MAX_RETRIES) {
      await waitForRetry(res, attempt, init?.signal)
      continue
    }
    throw new DriveHttpError(res.status, 'Request failed', busy)
  }
}

export async function readDriveEntry(fileId: string, date: string, auth: DriveReadAuthorization = {}, signal?: AbortSignal, revisionId?: string, priority?: RequestPriority): Promise<DiaryEntry | null> {
  const bytes = await readDriveBytes(fileId, auth, signal, revisionId, priority)
  return bytes && parseDriveEntry(new TextDecoder().decode(bytes), date)
}

export async function readDriveBytes(fileId: string, auth: DriveReadAuthorization, signal?: AbortSignal, revisionId?: string, priority?: RequestPriority): Promise<ArrayBuffer | null> {
  const account = accountRequest({ signal })
  const file = `/drive/v3/files/${encodeURIComponent(fileId)}`
  const revision = revisionId === undefined ? '' : `/revisions/${encodeURIComponent(revisionId)}`
  const url = `${GOOGLE_DRIVE}${file}${revision}?alt=media`
  const res = await driveFetch(url, {}, {
    signal, priority, auth, acceptStatuses: [404], errorMessage: 'Could not read from Google Drive',
  })
  if (res.status === 404) {
    await res.body?.cancel()
    return null
  }
  const bytes = await readLimitedBytes(res, ENTRY_BYTES)
  account.assertCurrent()
  signal?.throwIfAborted()
  return bytes
}

export function checkedUploadUrl(value: string): string {
  const url = new URL(value)
  const path = url.pathname.replace(/^\/resumable\//, '/')
  const base = '/upload/drive/v3/files'
  const validPath = path === base || (path.startsWith(`${base}/`) && /^[\w-]{1,200}$/.test(path.slice(base.length + 1)))
  if (url.origin !== GOOGLE_DRIVE || !validPath
    || !url.searchParams.get('upload_id') || url.username || url.password || url.hash) {
    throw new DriveHttpError(502, 'Invalid Google Drive upload session')
  }
  return url.href
}
