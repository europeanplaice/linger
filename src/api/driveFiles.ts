import { accountRequest, getAccountSnapshot } from '../lib/accountSession'
import { getVaultRevision } from '../lib/passkeyVault'
import { folderNameForOrigin } from '../utils/folderName'
import { parseDriveEntry } from '../utils/parseDriveEntry'
import type { DriveFileMeta, LoadedDiaryEntry } from '../types'
import { apiFetch, DIARY_SUMMARY_FIELDS, DRIVE_FILES_URL, driveFetch, driveJson, DriveHttpError, readDriveBytes } from './driveClient'

const BASE = '/api/drive'
const DIARY_FILE_FIELDS = DIARY_SUMMARY_FIELDS + ',mimeType,parents,trashed,sha256Checksum,appProperties'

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

export function getCachedFolderId(): string | null {
  const key = folderCacheKey()
  return cachedFolder && cachedFolder.key === key ? cachedFolder.folderId : null
}

function setCachedFolderId(folderId: string | null | undefined): void {
  if (typeof folderId === 'string' && folderId) {
    cachedFolder = { key: folderCacheKey(), folderId }
  }
}

export function syncCachedFolderId(folderId: string): void {
  const key = folderCacheKey()
  if (cachedFolder && cachedFolder.key === key && cachedFolder.folderId === folderId) return
  folderCacheGeneration++
  cachedFolder = { key, folderId }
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
export function rejectOnCallerAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

export async function verifyFolder(folderId: string, signal?: AbortSignal): Promise<boolean> {
  const res = await driveFetch(
    `${DRIVE_FILES_URL}/${encodeURIComponent(folderId)}?fields=${encodeURIComponent('id,name,mimeType,trashed')}`,
    { method: 'GET' },
    { signal, acceptStatuses: [404], errorMessage: 'Could not verify diary folder in Google Drive' },
  )
  if (res.status === 404) {
    await res.body?.cancel()
    return false
  }
  const meta = await res.json() as DriveFileMeta
  return meta.id === folderId && meta.mimeType === 'application/vnd.google-apps.folder' && !meta.trashed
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

  const selection = apiFetch<{ folderId?: string | null }>(`${BASE}/folders?current=1`, { signal })
  // Only use the speculative check if the server confirms the same folder.
  // A stale folder's error must not trigger recovery for the new selection.
  const check = existingCached && (refresh || forceVerify)
    ? Promise.allSettled([verifyFolder(existingCached, signal)])
    : undefined
  const { data } = await selection
  let folderId = typeof data?.folderId === 'string' && data.folderId ? data.folderId : null

  if (folderId && (refresh || forceVerify)) {
    const result = check && existingCached === folderId ? (await check)[0] : undefined
    if (result?.status === 'rejected') throw result.reason
    const valid = result?.value ?? await verifyFolder(folderId, signal)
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

export function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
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
  verifiedFolder?: Promise<string>,
): Promise<DriveFileMeta> {
  if (!/^[a-zA-Z0-9_-]{10,200}$/.test(fileId)) {
    throw new DriveHttpError(404, 'not_found')
  }
  const usedCachedFolder = !verifiedFolder && Boolean(getCachedFolderId())
  const [folderId, res] = await Promise.all([
    verifiedFolder ?? resolveCurrentFolderId(signal),
    driveFetch(
      `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(DIARY_FILE_FIELDS)}`,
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

export async function findEntryMetaDirect(
  date: string,
  signal?: AbortSignal,
  priority?: RequestPriority,
  verifiedFolderId?: string,
): Promise<DriveFileMeta | null> {
  const run = async (refresh: boolean): Promise<DriveFileMeta | null> => {
    const folderId = verifiedFolderId ?? await resolveCurrentFolderId(signal, refresh, refresh)
    const q = encodeURIComponent(`'${escapeDriveQueryValue(folderId)}' in parents and trashed=false and (name='diary-${date}.md' or name='diary-${date}.txt')`)
    const fields = encodeURIComponent(`nextPageToken,files(${DIARY_FILE_FIELDS})`)
    const res = await driveFetch(
      `${DRIVE_FILES_URL}?q=${q}&fields=${fields}&pageSize=2`,
      { method: 'GET' },
      { signal, priority, acceptStatuses: (refresh || verifiedFolderId) ? [] : [404], errorMessage: 'Could not find diary entry in Google Drive' },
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

// Match the original bytes to the metadata before parsing legacy frontmatter.
// Conflict handling and ordinary loads must agree on the version of the text.
export async function readVerifiedEntry(
  initial: DriveFileMeta, date: string, signal?: AbortSignal, priority?: RequestPriority,
  source?: { speculative?: Promise<ArrayBuffer | null>; baseContent?: string | null; onLocalChecksumMatch?: () => void },
): Promise<LoadedDiaryEntry | null> {
  const account = accountRequest({ signal })
  const matches = async (bytes: ArrayBuffer, checksum: string) => {
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    account.assertCurrent()
    signal?.throwIfAborted()
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') === checksum.toLowerCase()
  }
  const verified = (meta: DriveFileMeta, bytes: ArrayBuffer) => {
    const copy = { ...meta }
    delete copy.sha256Checksum
    return { entry: parseDriveEntry(new TextDecoder().decode(bytes), date), meta: copy }
  }
  // A metadata-only version change can leave the original bytes intact.
  // A local miss (including legacy frontmatter) still gets the full remote read.
  const { speculative, baseContent, onLocalChecksumMatch } = source ?? {}
  if (initial.sha256Checksum && baseContent != null) {
    const bytes = new TextEncoder().encode(baseContent).buffer
    if (await matches(bytes, initial.sha256Checksum)) {
      onLocalChecksumMatch?.()
      return verified(initial, bytes)
    }
  }
  let meta = initial
  for (let attempt = 0; attempt < 2; attempt++) {
    const checksum = meta.sha256Checksum
    const rawBody = attempt === 0 && speculative && checksum
      ? await speculative : await readDriveBytes(meta.id, {}, signal, undefined, priority)
    account.assertCurrent()
    if (!rawBody) return null
    if (checksum && await matches(rawBody, checksum)) return verified(meta, rawBody)
    // Without a checksum, bracket a non-speculative read with metadata
    // checks. A changed version always requires another body download.
    const after = await getDiaryFileMetaDirect(meta.id, date, signal, priority).catch(error => {
      if (error instanceof DriveHttpError && error.status === 404) return null
      throw error
    })
    account.assertCurrent()
    if (!after) return null
    if (!checksum && meta.version && after.id === meta.id && after.version === meta.version) return verified(meta, rawBody)
    meta = after
  }
  throw new DriveHttpError(409, 'Diary changed while loading. Please retry.')
}
