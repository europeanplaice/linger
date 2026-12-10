import { getVaultRevision, setVaultKeyHeader } from '../lib/passkeyVault'
import type { ChangesResult, DiaryEntry, DriveChange, DriveFileMeta, LoadedDiaryEntry } from '../types'
import { accountRequest, getAccountSnapshot, invalidateAccount } from '../lib/accountSession'
import { getAccessToken, getIdToken } from '../lib/oauthCredentials'
import { parseDriveEntry } from '../utils/parseDriveEntry'

const BASE = '/api/drive'
const GOOGLE_DRIVE = 'https://www.googleapis.com'
const DRIVE_FILES_URL = `${GOOGLE_DRIVE}/drive/v3/files`
const MAX_DRIVE_SEARCH_TERMS = 10
const FILES_PAGE_SIZE = 1000

let cachedFolder: { key: string; folderId: string; accessToken: string | null } | null = null

function folderCacheKey(): string {
  return `${getAccountSnapshot().account ?? ''}:${getVaultRevision()}`
}

function setCachedFolderId(folderId: string | null | undefined, accessToken: string | null): void {
  if (typeof folderId === 'string' && folderId && accessToken) {
    cachedFolder = { key: folderCacheKey(), folderId, accessToken }
  }
}

export function clearCachedFolderId(): void {
  cachedFolder = null
}

async function resolveCurrentFolderId(
  signal?: AbortSignal,
  refresh = false,
  forceVerify = false,
): Promise<{ folderId: string; accessToken: string | null }> {
  const key = folderCacheKey()
  if (!refresh && !forceVerify && cachedFolder && cachedFolder.key === key && cachedFolder.accessToken) {
    return { folderId: cachedFolder.folderId, accessToken: cachedFolder.accessToken }
  }
  const url = `${BASE}/folders?current=1${refresh ? '&refresh=1' : ''}`
  const { data, accessToken } = await apiFetch<{ folderId?: string }>(url, { signal })
  if (!data?.folderId) {
    throw new DriveHttpError(500, 'Could not resolve diary folder')
  }
  cachedFolder = { key: folderCacheKey(), folderId: data.folderId, accessToken }
  return { folderId: data.folderId, accessToken }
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
  const account = accountRequest(init)
  const headers = new Headers(account.init.headers)
  const accessToken = getAccessToken()
  const idToken = getIdToken()
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)
  if (idToken) headers.set('X-Linger-Google-ID-Token', idToken)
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
      return { data, status: res.status, accessToken: headers.get('Authorization')?.slice('Bearer '.length) ?? null }
    }
    if (res.status === 304) return { data: null as T, status: 304, accessToken: headers.get('Authorization')?.slice('Bearer '.length) ?? null }
    if (res.status === 401) {
      if (!retriedCredentials && replaceStaleCredentials(headers)) { retriedCredentials = true; continue }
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

interface DeleteConflictResult {
  conflict: DriveFileMeta | null
  accessToken: string | null
}

async function apiFetchNoContent(url: string, init?: RequestInit): Promise<DeleteConflictResult | null> {
  assertAuthenticatedApiUrl(url)
  const account = accountRequest(init)
  const headers = new Headers(account.init.headers)
  const accessToken = getAccessToken()
  const idToken = getIdToken()
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)
  if (idToken) headers.set('X-Linger-Google-ID-Token', idToken)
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

    if (res.ok || res.status === 204) return null
    if (res.status === 401) {
      if (!retriedCredentials && replaceStaleCredentials(headers)) { retriedCredentials = true; continue }
      throw new TokenExpiredError()
    }
    if (res.status === 409) {
      const result = await res.json() as { conflict?: DriveFileMeta | null }
      account.assertCurrent()
      return {
        conflict: result.conflict ?? null,
        accessToken: headers.get('Authorization')?.slice('Bearer '.length) ?? null,
      }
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

export async function listEntries(
  signal?: AbortSignal,
  trackChanges = true,
  currentFolder = false,
  onStartPageToken?: (token: string) => void,
): Promise<DriveFileMeta[]> {
  const headers = new Headers()
  if (!trackChanges) headers.set('X-Linger-Changes-Baseline', 'skip')
  if (currentFolder) headers.set('X-Linger-Current-Folder', '1')
  const { data, accessToken } = await apiFetch<{ files: DriveFileMeta[]; folderId?: string | null; startPageToken?: string }>(`${BASE}/entries`, { signal, headers })
  setCachedFolderId(data?.folderId, accessToken)
  if (typeof data?.startPageToken === 'string' && data.startPageToken) {
    onStartPageToken?.(data.startPageToken)
  }
  return data?.files ?? []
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
    const resolved = await resolveCurrentFolderId(signal, refreshFolder)
    const folderId = resolved.folderId
    account.assertCurrent()
    const q = encodeURIComponent(`'${escapeDriveQueryValue(folderId)}' in parents and trashed=false and mimeType='text/plain' and ${fullTextClauses}`)

    const files: DriveFileMeta[] = []
    let pageToken: string | undefined
    let folderNotFound = false
    let token = resolved.accessToken

    do {
      const pageParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
      const url = `${DRIVE_FILES_URL}?q=${q}&fields=${fields}&pageSize=${FILES_PAGE_SIZE}${pageParam}`
      let retriedCredentials = false
      let pageData: { files?: DriveFileMeta[]; nextPageToken?: string } | null = null

      for (let attempt = 0; ; attempt++) {
        account.assertCurrent()
        if (!token) throw new TokenExpiredError()
        const timeout = AbortSignal.timeout(20_000)
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        })
        account.assertCurrent()
        if (res.ok) {
          pageData = await res.json() as { files?: DriveFileMeta[]; nextPageToken?: string }
          account.assertCurrent()
          break
        }
        await res.body?.cancel()
        if (res.status === 404 && folderAttempt === 0) {
          clearCachedFolderId()
          refreshFolder = true
          folderNotFound = true
          break
        }
        if (res.status === 401) {
          const freshToken = getAccessToken()
          if (!retriedCredentials && freshToken && freshToken !== token) {
            retriedCredentials = true
            const verified = await resolveCurrentFolderId(signal, false, true)
            account.assertCurrent()
            if (verified.folderId !== folderId) {
              refreshFolder = false
              folderNotFound = true
              break
            }
            token = verified.accessToken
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
        throw new DriveHttpError(res.status, 'Could not search Google Drive')
      }

      if (folderNotFound) break
      if (pageData?.files) files.push(...pageData.files)
      pageToken = pageData?.nextPageToken
    } while (pageToken)

    if (!folderNotFound) return files
  }

  return []
}

export async function getChanges(signal?: AbortSignal, pageToken?: string | null): Promise<ChangesResult> {
  const query = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : ''
  const { data } = await apiFetch<ChangesResult>(`${BASE}/changes${query}`, { signal })
  return {
    changes: data?.changes ?? [],
    newStartPageToken: data?.newStartPageToken ?? '',
    ...(data?.reset ? { reset: true } : {}),
  }
}

export type { DriveChange }

interface DriveReadAuthorization {
  accessToken: string | null
  verifyRefreshedToken: () => Promise<string | null>
}

export async function readDriveEntry(fileId: string, date: string, auth: DriveReadAuthorization, signal?: AbortSignal, revisionId?: string, priority?: RequestPriority): Promise<DiaryEntry | null> {
  const account = accountRequest({ signal })
  const file = `/drive/v3/files/${encodeURIComponent(fileId)}`
  const revision = revisionId === undefined ? '' : `/revisions/${encodeURIComponent(revisionId)}`
  const url = `${GOOGLE_DRIVE}${file}${revision}?alt=media`
  // Use the bearer that passed Linger's account check for this read. A popup
  // can replace the in-memory token before the app publishes the new account.
  let token = auth.accessToken
  let retriedCredentials = false
  for (let attempt = 0; ; attempt++) {
    account.assertCurrent()
    if (!token) throw new TokenExpiredError()
    const timeout = AbortSignal.timeout(20_000)
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      credentials: 'omit', cache: 'no-store', redirect: 'error',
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
        token = await auth.verifyRefreshedToken()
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

export async function checkEntryMetadata(date: string, cachedVersion?: string, fileId?: string, signal?: AbortSignal, current = false): Promise<DriveFileMeta | null | 'not-modified'> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(cachedVersion ? { 'If-None-Match': cachedVersion } : {}),
  }
  const { data, status } = await apiFetch<{ meta: DriveFileMeta }>(
    `${BASE}/entry`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'metadata', date, ...(current ? { current: true } : {}), ...(fileId ? { fileId } : {}) }),
      signal,
    },
  )
  if (status === 304) return 'not-modified'
  if (status === 404 || !data) return null
  return data.meta
}

export async function getEntryByDate(date: string, cachedVersion?: string, fileId?: string, signal?: AbortSignal, priority?: RequestPriority): Promise<LoadedDiaryEntry | null | 'not-modified'> {
  const account = accountRequest({ signal })
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(cachedVersion ? { 'If-None-Match': cachedVersion } : {}),
  }
  const authorize = () => apiFetch<{ meta: DriveFileMeta }>(
    `${BASE}/entry`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'metadata', date, ...(fileId ? { fileId } : {}) }),
      signal,
      ...(priority ? { priority } : {}),
    },
  )

  const initialToken = fileId && !cachedVersion ? getAccessToken() : null
  if (fileId && !cachedVersion && initialToken) {
    const contentController = new AbortController()
    const contentSignal = signal ? AbortSignal.any([signal, contentController.signal]) : contentController.signal
    const authPromise = authorize()
    // Start downloading content in parallel with Linger's folder/account authorization.
    // The downloaded content is only returned after authorize() succeeds for the same fileId.
    const contentPromise = readDriveEntry(fileId, date, {
      accessToken: initialToken,
      verifyRefreshedToken: async () => (await authorize()).accessToken,
    }, contentSignal, undefined, priority)
    // Prevent unhandled rejection if authorize() fails or returns 404/304 first.
    contentPromise.catch(() => {})

    let authResult: { data: { meta: DriveFileMeta }; status: number; accessToken: string | null }
    try {
      authResult = await authPromise
    } catch (error) {
      contentController.abort()
      throw error
    }
    account.assertCurrent()
    const { data, status, accessToken } = authResult
    if (status === 304) { contentController.abort(); return 'not-modified' }
    if (status === 404 || !data) { contentController.abort(); return null }
    if (data.meta.id === fileId && accessToken === initialToken) {
      const entry = await contentPromise
      return entry && { entry, meta: data.meta }
    }
    contentController.abort()
    const entry = await readDriveEntry(data.meta.id, date, {
      accessToken,
      verifyRefreshedToken: async () => (await authorize()).accessToken,
    }, signal, undefined, priority)
    return entry && { entry, meta: data.meta }
  }

  const { data, status, accessToken } = await authorize()
  account.assertCurrent()
  if (status === 304) return 'not-modified'
  if (status === 404 || !data) return null
  const entry = await readDriveEntry(data.meta.id, date, {
    accessToken,
    verifyRefreshedToken: async () => (await authorize()).accessToken,
  }, signal, undefined, priority)
  return entry && { entry, meta: data.meta }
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
      verifyRefreshedToken: async () => (await apiFetch(
        `${BASE}/entry`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'metadata', date, fileId: conflict.id }),
          signal,
        },
      )).accessToken,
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
  const conflictResult = await apiFetchNoContent(`${BASE}/entry`, {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'delete', date, ...(target ? { fileId: target.fileId, baseVersion: target.baseVersion } : {}) }),
  })
  if (conflictResult) {
    const conflict = conflictResult.conflict
    const remote = conflict && await readDriveEntry(conflict.id, date, {
      accessToken: conflictResult.accessToken,
      verifyRefreshedToken: async () => (await apiFetch(
        `${BASE}/entry`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'metadata', date, fileId: conflict.id }),
          signal,
        },
      )).accessToken,
    }, signal)
    account.assertCurrent()
    throw new SaveConflictError(remote && conflict ? { entry: remote, meta: conflict } : null)
  }
}

export interface MigrateExtensionsResult {
  migrated: number
  // True when the server kicked off a chunked S3 re-mirror of the migrated dates
  // (their prior mirror, if any, is now stamped with a stale pre-rename Drive
  // version) — the caller should start backfill-progress polling so it runs to
  // completion instead of stopping after the first chunk.
  s3Resyncing: boolean
}

export async function migrateExtensions(): Promise<MigrateExtensionsResult> {
  const { data } = await apiFetch<{ migrated: number; s3Resyncing?: boolean }>(`${BASE}/migrate`, { method: 'POST' })
  return { migrated: data?.migrated ?? 0, s3Resyncing: data?.s3Resyncing ?? false }
}
