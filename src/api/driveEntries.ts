import { getVaultRevision, setVaultKeyHeader } from '../lib/passkeyVault'
import type { ChangesResult, DiaryEntry, DriveChange, DriveFileMeta, LoadedDiaryEntry } from '../types'
import { accountRequest, getAccountSnapshot, invalidateAccount } from '../lib/accountSession'
import { getAccessToken, getIdToken } from '../lib/oauthCredentials'
import { parseDriveEntry } from '../utils/parseDriveEntry'
import { folderNameForOrigin } from '../utils/folderName'

const BASE = '/api/drive'
const GOOGLE_DRIVE = 'https://www.googleapis.com'
const DRIVE_FILES_URL = `${GOOGLE_DRIVE}/drive/v3/files`
const DRIVE_CHANGES_URL = `${GOOGLE_DRIVE}/drive/v3/changes`
const MAX_DRIVE_SEARCH_TERMS = 10
const FILES_PAGE_SIZE = 1000
const DIARY_FILE_FIELDS = encodeURIComponent('id,name,modifiedTime,version,mimeType,parents,trashed')

let cachedFolder: { key: string; folderId: string } | null = null
// Bumped on every explicit clear; an in-flight resolution that started
// before the clear must not repopulate the cache when it settles.
let folderCacheGeneration = 0

function folderCacheKey(): string {
  return `${getAccountSnapshot().account ?? ''}:${getVaultRevision()}`
}

export function clearCachedFolderId(): void {
  cachedFolder = null
  folderCacheGeneration++
}

function getCachedFolderId(): string | null {
  const key = folderCacheKey()
  return cachedFolder && cachedFolder.key === key ? cachedFolder.folderId : null
}

function setCachedFolderId(folderId: string | null | undefined): void {
  if (typeof folderId === 'string' && folderId) {
    cachedFolder = { key: folderCacheKey(), folderId }
  }
}

export function requiresGoogleToken(url: string): boolean {
  const pathname = new URL(url, window.location.origin).pathname
  return pathname === '/api/drive/upload' || pathname.startsWith('/api/s3/')
}

export interface DriveFetchOptions {
  signal?: AbortSignal
  priority?: RequestPriority
  acceptStatuses?: number[]
  errorMessage?: string
}

export async function driveFetch(url: string, init: RequestInit = {}, options: DriveFetchOptions = {}): Promise<Response> {
  const { signal, priority, acceptStatuses = [], errorMessage = 'Could not access Google Drive' } = options
  const account = accountRequest({ signal })
  let token = getAccessToken()
  let retriedCredentials = false

  for (let attempt = 0; ; attempt++) {
    account.assertCurrent()
    if (!token) throw new TokenExpiredError()
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)
    const timeout = AbortSignal.timeout(20_000)
    const res = await fetch(url, {
      ...init,
      headers,
      credentials: 'omit',
      cache: 'no-store',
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
        token = freshToken
        continue
      }
      throw new TokenExpiredError()
    }
    if (shouldRetry(res.status) && attempt < MAX_RETRIES) {
      let delay = retryDelay(attempt)
      const ra = res.headers.get('Retry-After')
      if (ra) { const s = parseFloat(ra); if (!isNaN(s)) delay = s * 1000 }
      await waitForRetry(delay * (1 + 0.2 * (Math.random() * 2 - 1)), signal)
      continue
    }
    throw new DriveHttpError(res.status, errorMessage)
  }
}

async function driveJson<T>(url: string, init?: RequestInit, options?: DriveFetchOptions): Promise<T> {
  const account = accountRequest({ signal: options?.signal })
  const res = await driveFetch(url, init, options)
  const data = await res.json() as T
  account.assertCurrent()
  return data
}

export async function getStoredFolderId(signal?: AbortSignal): Promise<string | null> {
  const cached = getCachedFolderId()
  if (cached) return cached
  const { data } = await apiFetch<{ folderId?: string | null }>(`${BASE}/folders?current=1`, { signal })
  const folderId = typeof data?.folderId === 'string' && data.folderId ? data.folderId : null
  if (folderId) setCachedFolderId(folderId)
  return folderId
}

interface PendingFolderResolution {
  promise: Promise<string>
  controller: AbortController
  waiters: number
}

const pendingFolderResolutions = new Map<string, PendingFolderResolution>()

// A caller's own signal governs only its waiting: aborting rejects that
// caller promptly without cancelling the shared resolution for the other
// waiters. The underlying work is cancelled only once every waiter has
// aborted (reference-counted controller), so a lone caller's abort still
// stops its retries from being resent under a changed session.
function rejectOnCallerAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Request cancelled', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

export async function resolveCurrentFolderId(
  signal?: AbortSignal,
  refresh = false,
  forceVerify = false,
): Promise<string> {
  signal?.throwIfAborted()
  const existingCached = getCachedFolderId()
  if (!refresh && !forceVerify && existingCached) {
    return existingCached
  }

  // Concurrent callers (e.g. the initial entry list and milestone load on a
  // fresh account) must share one search/create/claim sequence per
  // account+refresh key. Without this, each caller can create its own
  // diary folder before any of them claims one, leaving duplicate folders
  // behind if the loser's cleanup trash fails.
  const key = `${folderCacheKey()}:${refresh ? 'r' : ''}${forceVerify ? 'v' : ''}`
  let pending = pendingFolderResolutions.get(key)
  if (!pending) {
    const controller = new AbortController()
    const promise = resolveCurrentFolderIdUncached(controller.signal, refresh, forceVerify)
    pending = { promise, controller, waiters: 0 }
    pendingFolderResolutions.set(key, pending)
    const cleanup = () => {
      if (pendingFolderResolutions.get(key) === pending) pendingFolderResolutions.delete(key)
    }
    promise.then(cleanup, cleanup)
  }
  pending.waiters++
  let released = false
  const release = (abortUnderlying: boolean) => {
    if (released) return
    released = true
    pending!.waiters--
    if (abortUnderlying && pending!.waiters <= 0) pending!.controller.abort()
  }
  try {
    const folderId = await rejectOnCallerAbort(pending.promise, signal)
    release(false)
    return folderId
  } catch (error) {
    release(signal?.aborted === true)
    throw error
  }
}

async function resolveCurrentFolderIdUncached(
  signal?: AbortSignal,
  refresh = false,
  forceVerify = false,
): Promise<string> {
  const existingCached = getCachedFolderId()
  if (!refresh && !forceVerify && existingCached) {
    return existingCached
  }

  // The shared resolution runs on its own reference-counted signal;
  // capture the account/cache identity up front so a mid-flight account
  // switch or an external cache clear cannot let this result pollute the
  // new cache.
  const resolutionCacheKey = folderCacheKey()
  let resolutionGeneration = folderCacheGeneration
  const account = accountRequest()
  account.assertCurrent()

  const { data } = await apiFetch<{ folderId?: string | null }>(`${BASE}/folders?current=1`, { signal })
  let folderId = typeof data?.folderId === 'string' && data.folderId ? data.folderId : null

  if (folderId && (refresh || forceVerify)) {
    const checkRes = await driveFetch(
      `${DRIVE_FILES_URL}/${encodeURIComponent(folderId)}?fields=${encodeURIComponent('id,name,mimeType,trashed')}`,
      { method: 'GET' },
      { signal, acceptStatuses: [404], errorMessage: 'Could not verify diary folder in Google Drive' },
    )
    let valid = false
    if (checkRes.status !== 404) {
      const meta = await checkRes.json() as DriveFileMeta
      valid = meta.id === folderId && meta.mimeType === 'application/vnd.google-apps.folder' && !meta.trashed
    } else {
      await checkRes.body?.cancel()
    }
    if (!valid) {
      await apiFetch(`${BASE}/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'invalidate', folderId }),
        signal,
      })
      clearCachedFolderId()
      // Our own invalidation re-bases the generation guard; external
      // clears after this point still suppress the final cache write.
      resolutionGeneration = folderCacheGeneration
      folderId = null
    }
  }

  if (!folderId) {
    const folderName = folderNameForOrigin(typeof window !== 'undefined' ? window.location?.origin : undefined)
    const q = encodeURIComponent(`mimeType='application/vnd.google-apps.folder' and name='${escapeDriveQueryValue(folderName)}' and trashed=false`)
    const found: { id: string }[] = []
    let pageToken: string | undefined
    do {
      const pageUrl = `${DRIVE_FILES_URL}?q=${q}&fields=${encodeURIComponent('nextPageToken,files(id,name)')}&pageSize=2${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
      const page = await driveJson<{ files?: { id: string }[]; nextPageToken?: string }>(pageUrl, undefined, { signal })
      if (page.files) found.push(...page.files)
      if (found.length > 1) {
        throw new DriveHttpError(409, `Multiple Drive folders named "${folderName}" need to be resolved`)
      }
      pageToken = page.nextPageToken
    } while (pageToken)

    let createdId: string | null = null
    if (found.length > 0) {
      folderId = found[0].id
    } else {
      const created = await driveJson<{ id: string }>(
        DRIVE_FILES_URL,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: folderName, mimeType: 'application/vnd.google-apps.folder' }),
        },
        { signal },
      )
      folderId = created.id
      createdId = created.id
    }

    account.assertCurrent()
    const { data: claimed } = await apiFetch<{ folderId?: string }>(`${BASE}/folders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'claim', folderId }),
      signal,
    })
    const finalFolderId = typeof claimed?.folderId === 'string' && claimed.folderId ? claimed.folderId : folderId
    if (createdId && finalFolderId !== createdId) {
      void driveFetch(
        `${DRIVE_FILES_URL}/${encodeURIComponent(createdId)}`,
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) },
        { signal },
      ).then(r => r.body?.cancel()).catch(() => {})
    }
    folderId = finalFolderId
  }

  account.assertCurrent()
  if (folderCacheGeneration === resolutionGeneration && folderCacheKey() === resolutionCacheKey) {
    setCachedFolderId(folderId)
  }
  return folderId
}

export class TokenExpiredError extends Error {
  constructor() {
    super('Session expired')
    this.name = 'TokenExpiredError'
  }
}

export class DriveHttpError extends Error {
  status: number
  constructor(status: number, body: string) {
    super(`API ${status}: ${body}`)
    this.name = 'DriveHttpError'
    this.status = status
  }
}

export class SaveConflictError extends Error {
  remote: LoadedDiaryEntry | null

  constructor(remote: LoadedDiaryEntry | null) {
    super('Entry was changed on another device')
    this.name = 'SaveConflictError'
    this.remote = remote
  }
}

interface SaveEntryOptions {
  fileId?: string
  baseVersion?: string | null
  baseContent?: string | null
  force?: boolean
  signal?: AbortSignal
  keepalive?: boolean
}

// Browsers cap fetch({ keepalive: true }) bodies at 64 KiB; leave headroom for
// headers and concurrent keepalive requests.
const KEEPALIVE_MAX_BYTES = 60_000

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

function waitForRetry(delay: number, signal?: AbortSignal | null): Promise<void> {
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
  const idToken = getIdToken()
  if (!accessToken || !idToken) return false
  if (headers.get('Authorization') === `Bearer ${accessToken}` && headers.get('X-Linger-Google-ID-Token') === idToken) return false
  headers.set('Authorization', `Bearer ${accessToken}`)
  headers.set('X-Linger-Google-ID-Token', idToken)
  return true
}

export async function apiFetch<T>(url: string, init?: RequestInit, acceptedStatuses: number[] = []): Promise<{ data: T; status: number; accessToken: string | null }> {
  assertAuthenticatedApiUrl(url)
  const needsGoogleAuth = requiresGoogleToken(url)
  const account = accountRequest(init)
  const headers = new Headers(account.init.headers)
  if (needsGoogleAuth) {
    const accessToken = getAccessToken()
    const idToken = getIdToken()
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)
    if (idToken) headers.set('X-Linger-Google-ID-Token', idToken)
  } else {
    headers.delete('Authorization')
    headers.delete('X-Linger-Google-ID-Token')
  }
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

    const body = await res.text()
    if (shouldRetry(res.status) && attempt < MAX_RETRIES) {
      let delay = retryDelay(attempt)
      const ra = res.headers.get('Retry-After')
      if (ra) { const s = parseFloat(ra); if (!isNaN(s)) delay = s * 1000 }
      await waitForRetry(delay * (1 + 0.2 * (Math.random() * 2 - 1)), init?.signal)
      continue
    }
    throw new DriveHttpError(res.status, body)
  }
}

async function apiFetchNoContent(url: string, init?: RequestInit): Promise<void> {
  assertAuthenticatedApiUrl(url)
  const needsGoogleAuth = requiresGoogleToken(url)
  const account = accountRequest(init)
  const headers = new Headers(account.init.headers)
  if (needsGoogleAuth) {
    const accessToken = getAccessToken()
    const idToken = getIdToken()
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)
    if (idToken) headers.set('X-Linger-Google-ID-Token', idToken)
  } else {
    headers.delete('Authorization')
    headers.delete('X-Linger-Google-ID-Token')
  }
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
      throw new DOMException('Account changed', 'AbortError')
    }

    if (res.ok || res.status === 204) return
    if (res.status === 401) {
      if (needsGoogleAuth && !retriedCredentials && replaceStaleCredentials(headers)) { retriedCredentials = true; continue }
      throw new TokenExpiredError()
    }

    const body = await res.text()
    if (shouldRetry(res.status) && attempt < MAX_RETRIES) {
      let delay = retryDelay(attempt)
      const ra = res.headers.get('Retry-After')
      if (ra) { const s = parseFloat(ra); if (!isNaN(s)) delay = s * 1000 }
      await waitForRetry(delay * (1 + 0.2 * (Math.random() * 2 - 1)), init?.signal)
      continue
    }
    throw new DriveHttpError(res.status, body)
  }
}

async function getStartPageTokenDirect(signal?: AbortSignal): Promise<string> {
  const data = await driveJson<{ startPageToken?: string }>(
    `${DRIVE_CHANGES_URL}/startPageToken?supportsAllDrives=false`,
    undefined,
    { signal, errorMessage: 'Could not read Drive changes baseline' },
  )
  return data.startPageToken ?? ''
}

export async function listEntries(
  signal?: AbortSignal,
  trackChanges = true,
  currentFolder = false,
  onStartPageToken?: (token: string) => void,
): Promise<DriveFileMeta[]> {
  const listForFolder = async (refresh: boolean): Promise<DriveFileMeta[]> => {
    const folderId = await resolveCurrentFolderId(signal, refresh, refresh)
    const q = encodeURIComponent(`'${escapeDriveQueryValue(folderId)}' in parents and trashed=false and mimeType='text/plain'`)
    const fields = encodeURIComponent('nextPageToken,files(id,name,modifiedTime,version)')
    const files: DriveFileMeta[] = []
    let pageToken: string | undefined
    do {
      const url = `${DRIVE_FILES_URL}?q=${q}&fields=${fields}&orderBy=name&pageSize=${FILES_PAGE_SIZE}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
      const res = await driveFetch(url, { method: 'GET' }, { signal, acceptStatuses: refresh ? [] : [404], errorMessage: 'Could not list diary entries in Google Drive' })
      if (res.status === 404) {
        await res.body?.cancel()
        clearCachedFolderId()
        return listForFolder(true)
      }
      const page = await res.json() as { files?: DriveFileMeta[]; nextPageToken?: string }
      if (page.files) files.push(...page.files)
      pageToken = page.nextPageToken
    } while (pageToken)
    return files
  }

  if (!trackChanges) {
    return listForFolder(currentFolder)
  }

  const [files, startPageToken] = await Promise.all([
    listForFolder(currentFolder),
    getStartPageTokenDirect(signal).catch(() => null),
  ])
  if (typeof startPageToken === 'string' && startPageToken) {
    onStartPageToken?.(startPageToken)
  }
  return files
}

function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

export async function searchEntries(query: string, signal?: AbortSignal): Promise<DriveFileMeta[]> {
  const trimmed = query.trim()
  if (!trimmed || query.length > 500) return []
  const terms = Array.from(new Set(trimmed.split(/\s+/).filter(Boolean))).slice(0, MAX_DRIVE_SEARCH_TERMS)
  if (terms.length === 0) return []

  const account = accountRequest({ signal })
  const fullTextClauses = terms
    .map(term => `fullText contains '${escapeDriveQueryValue(term)}'`)
    .join(' and ')
  const fields = encodeURIComponent('nextPageToken,files(id,name,modifiedTime,version)')

  let refreshFolder = false
  for (let folderAttempt = 0; folderAttempt < 2; folderAttempt++) {
    const folderId = await resolveCurrentFolderId(signal, refreshFolder, refreshFolder)
    account.assertCurrent()
    const q = encodeURIComponent(`'${escapeDriveQueryValue(folderId)}' in parents and trashed=false and mimeType='text/plain' and ${fullTextClauses}`)

    const files: DriveFileMeta[] = []
    let pageToken: string | undefined
    let folderNotFound = false

    do {
      const pageParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
      const url = `${DRIVE_FILES_URL}?q=${q}&fields=${fields}&pageSize=${FILES_PAGE_SIZE}${pageParam}`
      const res = await driveFetch(
        url,
        { method: 'GET' },
        { signal, acceptStatuses: folderAttempt === 0 ? [404] : [], errorMessage: 'Could not search Google Drive' },
      )
      if (res.status === 404 && folderAttempt === 0) {
        await res.body?.cancel()
        clearCachedFolderId()
        refreshFolder = true
        folderNotFound = true
        break
      }
      const pageData = await res.json() as { files?: DriveFileMeta[]; nextPageToken?: string }
      account.assertCurrent()
      if (pageData?.files) files.push(...pageData.files)
      pageToken = pageData?.nextPageToken
    } while (pageToken)

    if (!folderNotFound) return files
  }

  return []
}

export async function getChanges(signal?: AbortSignal, pageToken?: string | null): Promise<ChangesResult> {
  const folderId = await resolveCurrentFolderId(signal)
  if (!pageToken) {
    const newStartPageToken = await getStartPageTokenDirect(signal)
    return { changes: [], newStartPageToken }
  }

  const fields = encodeURIComponent('newStartPageToken,nextPageToken,changes(fileId,removed,file(id,name,modifiedTime,version,mimeType,parents,trashed))')
  const rawChanges: DriveChange[] = []
  let cursor = pageToken
  let newStartPageToken = pageToken

  for (;;) {
    const url = `${DRIVE_CHANGES_URL}?pageToken=${encodeURIComponent(cursor)}&spaces=drive&restrictToMyDrive=true&includeRemoved=true&includeItemsFromAllDrives=false&pageSize=${FILES_PAGE_SIZE}&fields=${fields}`
    const res = await driveFetch(url, { method: 'GET' }, { signal, acceptStatuses: [400, 404], errorMessage: 'Could not check Google Drive changes' })
    if (res.status === 400 || res.status === 404) {
      await res.body?.cancel()
      const freshToken = await getStartPageTokenDirect(signal)
      return { changes: [], newStartPageToken: freshToken, reset: true }
    }
    const page = await res.json() as { changes?: Array<DriveChange & { removed?: boolean }>; nextPageToken?: string; newStartPageToken?: string }
    for (const c of page.changes ?? []) {
      rawChanges.push({ fileId: c.fileId, removed: c.removed === true, file: c.file })
    }
    if (page.nextPageToken) {
      cursor = page.nextPageToken
      continue
    }
    if (page.newStartPageToken) newStartPageToken = page.newStartPageToken
    break
  }

  const changes = rawChanges.map(change =>
    change.removed || change.file?.trashed || !change.file?.parents?.includes(folderId)
      ? { fileId: change.fileId, removed: true }
      : change,
  )
  return { changes, newStartPageToken }
}

export type { DriveChange }

interface DriveReadAuthorization {
  accessToken?: string | null
  verifyRefreshedToken?: () => Promise<string | null>
}

export async function readDriveEntry(fileId: string, date: string, auth: DriveReadAuthorization = {}, signal?: AbortSignal, revisionId?: string, priority?: RequestPriority): Promise<DiaryEntry | null> {
  const account = accountRequest({ signal })
  const file = `/drive/v3/files/${encodeURIComponent(fileId)}`
  const revision = revisionId === undefined ? '' : `/revisions/${encodeURIComponent(revisionId)}`
  const url = `${GOOGLE_DRIVE}${file}${revision}?alt=media`
  let token = auth.accessToken ?? getAccessToken()
  let retriedCredentials = false
  for (let attempt = 0; ; attempt++) {
    account.assertCurrent()
    if (!token) throw new TokenExpiredError()
    const timeout = AbortSignal.timeout(20_000)
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      credentials: 'omit', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer',
      ...(priority ? { priority } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    account.assertCurrent()
    if (res.ok) {
      const text = await res.text()
      account.assertCurrent()
      signal?.throwIfAborted()
      return parseDriveEntry(text, date)
    }
    await res.body?.cancel()
    if (res.status === 404) return null
    if (res.status === 401) {
      const freshToken = getAccessToken()
      if (!retriedCredentials && freshToken && freshToken !== token) {
        retriedCredentials = true
        token = auth.verifyRefreshedToken ? await auth.verifyRefreshedToken() : freshToken
        continue
      }
      throw new TokenExpiredError()
    }
    if (shouldRetry(res.status) && attempt < MAX_RETRIES) {
      await waitForRetry(retryDelay(attempt), signal)
      continue
    }
    throw new DriveHttpError(res.status, 'Could not read from Google Drive')
  }
}

function isExpectedDiaryFile(meta: DriveFileMeta, folderId: string, date?: string): boolean {
  const nameMatches = date
    ? meta.name === `diary-${date}.txt` || meta.name === `diary-${date}.md`
    : /^diary-\d{4}-\d{2}-\d{2}\.(md|txt)$/.test(meta.name)
  return nameMatches
    && meta.mimeType === 'text/plain'
    && meta.trashed !== true
    && Array.isArray(meta.parents)
    && meta.parents.includes(folderId)
}

export async function getDiaryFileMetaDirect(
  fileId: string,
  date?: string,
  signal?: AbortSignal,
  priority?: RequestPriority,
): Promise<DriveFileMeta> {
  if (!/^[a-zA-Z0-9_-]{10,200}$/.test(fileId)) {
    throw new DriveHttpError(404, 'not_found')
  }
  const usedCachedFolder = Boolean(getCachedFolderId())
  const [folderId, res] = await Promise.all([
    resolveCurrentFolderId(signal),
    driveFetch(
      `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?fields=${DIARY_FILE_FIELDS}`,
      { method: 'GET' },
      { signal, priority, acceptStatuses: [404], errorMessage: 'Could not read entry metadata from Google Drive' },
    ),
  ])
  if (res.status === 404) {
    await res.body?.cancel()
    throw new DriveHttpError(404, 'not_found')
  }
  const meta = await res.json() as DriveFileMeta
  if (!isExpectedDiaryFile(meta, folderId, date)) {
    if (usedCachedFolder) {
      const freshFolderId = await resolveCurrentFolderId(signal, true, true)
      if (isExpectedDiaryFile(meta, freshFolderId, date)) return meta
    }
    throw new DriveHttpError(404, 'not_found')
  }
  return meta
}

async function findEntryMetaDirect(
  date: string,
  signal?: AbortSignal,
  priority?: RequestPriority,
): Promise<DriveFileMeta | null> {
  const run = async (refresh: boolean): Promise<DriveFileMeta | null> => {
    const folderId = await resolveCurrentFolderId(signal, refresh, refresh)
    const q = encodeURIComponent(`'${escapeDriveQueryValue(folderId)}' in parents and trashed=false and (name='diary-${date}.md' or name='diary-${date}.txt')`)
    const fields = encodeURIComponent('nextPageToken,files(id,name,modifiedTime,version,mimeType,parents,trashed)')
    const res = await driveFetch(
      `${DRIVE_FILES_URL}?q=${q}&fields=${fields}&pageSize=2`,
      { method: 'GET' },
      { signal, priority, acceptStatuses: refresh ? [] : [404], errorMessage: 'Could not find diary entry in Google Drive' },
    )
    if (res.status === 404) {
      await res.body?.cancel()
      clearCachedFolderId()
      return run(true)
    }
    const page = await res.json() as { files?: DriveFileMeta[]; nextPageToken?: string }
    const files = page.files ?? []
    if (files.length > 1 || page.nextPageToken) {
      throw new DriveHttpError(409, 'Multiple diary files exist for this date')
    }
    const meta = files[0]
    if (meta && !isExpectedDiaryFile(meta, folderId, date)) {
      throw new DriveHttpError(409, 'Diary file metadata does not match the requested date and folder')
    }
    return meta ?? null
  }
  return run(false)
}

async function getEntryFileIdHint(date: string, signal?: AbortSignal, priority?: RequestPriority): Promise<string | null> {
  try {
    const { data } = await apiFetch<{ fileId?: string | null }>(
      `${BASE}/entry`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'file-hint', date }),
        signal,
        ...(priority ? { priority } : {}),
      },
      [404],
    )
    return typeof data?.fileId === 'string' && data.fileId ? data.fileId : null
  } catch (error) {
    if (error instanceof TokenExpiredError || (error instanceof DOMException && error.name === 'AbortError')) throw error
    return null
  }
}

async function resolveEntryMetaDirect(
  date: string,
  fileId?: string,
  current = false,
  signal?: AbortSignal,
  priority?: RequestPriority,
): Promise<DriveFileMeta | null> {
  if (current) {
    const hintId = await getEntryFileIdHint(date, signal, priority)
    if (hintId) {
      try {
        return await getDiaryFileMetaDirect(hintId, date, signal, priority)
      } catch (e) {
        if (!(e instanceof DriveHttpError && e.status === 404)) throw e
      }
    }
    return findEntryMetaDirect(date, signal, priority)
  }
  const trustedFileId = fileId && /^[a-zA-Z0-9_-]{10,200}$/.test(fileId) ? fileId : null
  if (trustedFileId) {
    try {
      return await getDiaryFileMetaDirect(trustedFileId, date, signal, priority)
    } catch (e) {
      if (e instanceof DriveHttpError && e.status === 404) return null
      throw e
    }
  }
  return findEntryMetaDirect(date, signal, priority)
}

export async function checkEntryMetadata(date: string, cachedVersion?: string, fileId?: string, signal?: AbortSignal, current = false): Promise<DriveFileMeta | null | 'not-modified'> {
  const meta = await resolveEntryMetaDirect(date, fileId, current, signal)
  if (!meta) return null
  if (cachedVersion && meta.version && cachedVersion === meta.version) return 'not-modified'
  return meta
}

export async function getEntryByDate(date: string, cachedVersion?: string, fileId?: string, signal?: AbortSignal, priority?: RequestPriority): Promise<LoadedDiaryEntry | null | 'not-modified'> {
  const account = accountRequest({ signal })
  const initialToken = fileId && !cachedVersion ? getAccessToken() : null
  if (fileId && !cachedVersion && initialToken) {
    const contentController = new AbortController()
    const contentSignal = signal ? AbortSignal.any([signal, contentController.signal]) : contentController.signal
    const metaPromise = resolveEntryMetaDirect(date, fileId, false, signal, priority)
    const contentPromise = readDriveEntry(fileId, date, { accessToken: initialToken }, contentSignal, undefined, priority)
    contentPromise.catch(() => {})

    let meta: DriveFileMeta | null
    try {
      meta = await metaPromise
    } catch (error) {
      contentController.abort()
      throw error
    }
    account.assertCurrent()
    if (!meta) { contentController.abort(); return null }
    if (cachedVersion && meta.version && cachedVersion === meta.version) {
      contentController.abort()
      return 'not-modified'
    }
    const currentToken = getAccessToken()
    if (meta.id === fileId && currentToken === initialToken) {
      const entry = await contentPromise
      return entry && { entry, meta }
    }
    contentController.abort()
    const entry = await readDriveEntry(meta.id, date, {}, signal, undefined, priority)
    return entry && { entry, meta }
  }

  const meta = await resolveEntryMetaDirect(date, fileId, false, signal, priority)
  account.assertCurrent()
  if (!meta) return null
  if (cachedVersion && meta.version && cachedVersion === meta.version) return 'not-modified'
  const entry = await readDriveEntry(meta.id, date, {}, signal, undefined, priority)
  return entry && { entry, meta }
}

interface UploadResponse {
  meta?: DriveFileMeta
  uploadUrl?: string
  conflict?: DriveFileMeta | null
  canRebase?: boolean
}

function checkedUploadUrl(value: string): string {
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

export async function saveEntry(date: string, entry: DiaryEntry, optionsOrFileId: SaveEntryOptions | string = {}): Promise<DriveFileMeta> {
  const options = typeof optionsOrFileId === 'string' ? { fileId: optionsOrFileId } : optionsOrFileId
  const { signal } = options
  const account = accountRequest({ signal })
  const bytes = new TextEncoder().encode(entry.content).byteLength
  if (entry.content.length > 500_000 || bytes > 1_000_000) throw new DriveHttpError(413, 'Entry is too large')
  const operationId = crypto.randomUUID()
  const endpoint = `${BASE}/upload`
  function requestUpload(body: object, keepalive: boolean) {
    account.assertCurrent()
    return apiFetch<UploadResponse>(endpoint, {
      method: 'POST', signal, keepalive,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, date, operationId }),
    }, [409])
  }
  function prepare(fileId?: string, baseVersion?: string | null) {
    return requestUpload({ action: 'prepare', bytes, fileId, baseVersion, force: options.force }, options.keepalive ?? false)
  }

  let prepared = await prepare(options.fileId, options.baseVersion)
  for (let attempt = 0; prepared.status === 409; attempt++) {
    account.assertCurrent()
    const { conflict, canRebase } = prepared.data
    if (conflict === undefined) throw new DriveHttpError(409, 'Could not prepare Drive upload')
    const remote = conflict && await readDriveEntry(conflict.id, date, {
      accessToken: prepared.accessToken,
    }, signal)
    account.assertCurrent()
    if (remote && conflict && canRebase) {
      // Covers a lost save acknowledgement and a metadata-only version bump.
      if (remote.content === entry.content) return conflict
      if (attempt === 0 && options.baseContent != null && remote.content === options.baseContent) {
        prepared = await prepare(conflict.id, conflict.version)
        continue
      }
    }
    throw new SaveConflictError(remote && conflict ? { entry: remote, meta: conflict } : null)
  }
  account.assertCurrent()
  if (prepared.data?.meta) return prepared.data.meta
  if (!prepared.data?.uploadUrl) throw new DriveHttpError(502, 'Missing Google Drive upload session')
  const url = checkedUploadUrl(prepared.data.uploadUrl)
  let uploadError: unknown
  try {
    const upload = await fetch(url, {
      method: 'PUT', body: entry.content,
      headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
      credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      keepalive: Boolean(options.keepalive && bytes <= KEEPALIVE_MAX_BYTES),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
    })
    await upload.body?.cancel()
    if (!upload.ok) uploadError = new DriveHttpError(upload.status, 'Could not upload to Google Drive')
  } catch (error) {
    uploadError = error
  }
  // Even a lost HTTP response can mean Drive accepted the upload.
  account.assertCurrent()
  signal?.throwIfAborted()
  try {
    const { data } = await requestUpload({ action: 'complete' }, true)
    if (data?.meta) return data.meta
  } catch (error) {
    if (error instanceof TokenExpiredError || signal?.aborted) throw error
    throw uploadError ?? error
  }
  throw uploadError ?? new DriveHttpError(409, 'Could not confirm Google Drive upload')
}

export async function deleteEntry(date: string, signal?: AbortSignal, target?: { fileId: string; baseVersion: string }): Promise<void> {
  const account = accountRequest({ signal })
  const meta = await findEntryMetaDirect(date, signal)
  account.assertCurrent()
  if (meta) {
    if (!target?.fileId || !target?.baseVersion) {
      throw new DriveHttpError(428, 'Reload the entry before deleting it')
    }
    if (meta.id !== target.fileId || meta.version !== target.baseVersion) {
      const remote = await readDriveEntry(meta.id, date, {}, signal)
      account.assertCurrent()
      throw new SaveConflictError(remote ? { entry: remote, meta } : null)
    }
    const res = await driveFetch(
      `${DRIVE_FILES_URL}/${encodeURIComponent(meta.id)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashed: true }),
      },
      { signal, acceptStatuses: [404], errorMessage: 'Could not delete entry from Google Drive' },
    )
    await res.body?.cancel()
  }
  await apiFetchNoContent(`${BASE}/entry`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'deleted', date }),
  })
}

export interface MigrateExtensionsResult {
  migrated: number
  // True when the server kicked off a chunked S3 re-mirror of the migrated dates
  // (their prior mirror, if any, is now stamped with a stale pre-rename Drive
  // version) — the caller should start backfill-progress polling so it runs to
  // completion instead of stopping after the first chunk.
  s3Resyncing: boolean
}

export interface MigrateExtensionsOptions {
  onBulkState?: (state: 'started' | 'finished', operationId: string, count?: number) => void
}

const MIGRATION_REFRESH_MS = 5 * 60_000

export async function migrateExtensions(options?: MigrateExtensionsOptions): Promise<MigrateExtensionsResult> {
  const files = await listEntries(undefined, false)
  const legacy = files
    .map(file => ({ file, date: file.name.match(/^diary-(\d{4}-\d{2}-\d{2})\.md$/)?.[1] }))
    .filter((item): item is { file: DriveFileMeta; date: string } => Boolean(item.date))
  if (legacy.length === 0) return { migrated: 0, s3Resyncing: false }

  const operationId = crypto.randomUUID()
  options?.onBulkState?.('started', operationId)
  let refreshAt = Date.now() + MIGRATION_REFRESH_MS
  const migratedDates: string[] = []
  let renameError: unknown
  try {
    const fields = encodeURIComponent('id')
    for (const { file, date } of legacy) {
      const res = await driveFetch(
        `${DRIVE_FILES_URL}/${encodeURIComponent(file.id)}?fields=${fields}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: `diary-${date}.txt` }),
        },
        { errorMessage: 'Could not migrate diary file extension' },
      )
      await res.body?.cancel()
      migratedDates.push(date)
      const now = Date.now()
      if (now >= refreshAt) {
        refreshAt = now + MIGRATION_REFRESH_MS
        options?.onBulkState?.('started', operationId)
      }
    }
  } catch (error) {
    renameError = error
  } finally {
    options?.onBulkState?.('finished', operationId, migratedDates.length)
  }

  // Always let the server decide: it re-reads the S3 config authoritatively
  // and rejects when backup is disabled. Gating on this client's possibly
  // still-loading enabled flag would silently skip the re-mirror. Dates
  // renamed before a partial failure are resynced too, so they are not
  // stranded on a stale pre-rename S3 version; the rename error is then
  // rethrown to signal the remaining files still need migration.
  let s3Resyncing = false
  let resyncError: unknown
  if (migratedDates.length > 0) {
    try {
      await apiFetch('/api/s3/resync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Request-ID': crypto.randomUUID() },
        body: JSON.stringify({ dates: migratedDates }),
      })
      s3Resyncing = true
    } catch (error) {
      resyncError = error
    }
  }
  // An expired Google token is not a best-effort failure: surface it so the
  // caller does not mark the migration complete or lose the re-auth prompt.
  // Other resync failures stay best-effort (the lazy per-entry reconcile on
  // open recovers them).
  if (resyncError instanceof TokenExpiredError) throw resyncError
  if (renameError) throw renameError
  return { migrated: migratedDates.length, s3Resyncing }
}
