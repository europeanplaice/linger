import type { ChangesResult, DriveChange, DriveFileMeta, LoadedDiaryEntry } from '../types'
import { accountRequest } from '../lib/accountSession'
import { getAccessToken } from '../lib/oauthCredentials'
import { getEntryFileIdHint } from './diaryWrites'
import {
  apiFetch, DIARY_SUMMARY_FIELDS, DRIVE_FILES_URL, driveFetch, DriveHttpError, driveJson, GOOGLE_DRIVE, readDriveBytes, TokenExpiredError,
} from './driveClient'
import {
  clearCachedFolderId, escapeDriveQueryValue, findEntryMetaDirect, getDiaryFileMetaDirect, readVerifiedEntry, resolveCurrentFolderId,
} from './driveFiles'

export { saveEntry, deleteEntry } from './diaryWrites'
export {
  apiFetch, checkedUploadUrl, driveFetch, DriveHttpError, readDriveEntry, requiresGoogleToken,
  SaveConflictError, TokenExpiredError, type DriveFetchOptions, type SaveEntryOptions,
} from './driveClient'
export {
  clearCachedFolderId, escapeDriveQueryValue, findEntryMetaDirect, getDiaryFileMetaDirect, getStoredFolderId, resolveCurrentFolderId,
} from './driveFiles'

const DRIVE_CHANGES_URL = `${GOOGLE_DRIVE}/drive/v3/changes`
const MAX_DRIVE_SEARCH_TERMS = 10
const FILES_PAGE_SIZE = 1000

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
    const fields = encodeURIComponent(`nextPageToken,files(${DIARY_SUMMARY_FIELDS})`)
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

export async function searchEntries(query: string, signal?: AbortSignal): Promise<DriveFileMeta[]> {
  const trimmed = query.trim()
  if (!trimmed || query.length > 500) return []
  const terms = Array.from(new Set(trimmed.split(/\s+/).filter(Boolean))).slice(0, MAX_DRIVE_SEARCH_TERMS)
  if (terms.length === 0) return []

  const account = accountRequest({ signal })
  const fullTextClauses = terms
    .map(term => `fullText contains '${escapeDriveQueryValue(term)}'`)
    .join(' and ')
  const fields = encodeURIComponent(`nextPageToken,files(${DIARY_SUMMARY_FIELDS})`)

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

  const fields = encodeURIComponent(`newStartPageToken,nextPageToken,changes(fileId,removed,file(${DIARY_SUMMARY_FIELDS},mimeType,parents,trashed))`)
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

const DRIVE_FILE_ID_RE = /^[a-zA-Z0-9_-]{10,200}$/

async function resolveEntryMetaDirect(
  date: string,
  fileId?: string,
  current = false,
  signal?: AbortSignal,
  priority?: RequestPriority,
): Promise<DriveFileMeta | null> {
  const trustedFileId = fileId && DRIVE_FILE_ID_RE.test(fileId) ? fileId : null
  if (current) {
    const hintId = await getEntryFileIdHint(date, signal)
    const candidates = hintId && trustedFileId && hintId !== trustedFileId
      ? [hintId, trustedFileId]
      : hintId
        ? [hintId]
        : trustedFileId
          ? [trustedFileId]
          : []
    for (const candidateId of candidates) {
      try {
        return await getDiaryFileMetaDirect(candidateId, date, signal, priority)
      } catch (e) {
        if (!(e instanceof DriveHttpError && e.status === 404)) throw e
      }
    }
    return findEntryMetaDirect(date, signal, priority)
  }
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
  const controller = new AbortController()
  const contentSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const metadata = resolveEntryMetaDirect(date, fileId, false, signal, priority)
  const speculative = fileId && initialToken
    ? readDriveBytes(fileId, { accessToken: initialToken }, contentSignal, undefined, priority)
    : null
  speculative?.catch(() => {})
  try {
    const meta = await metadata
    account.assertCurrent()
    if (!meta) return null
    if (cachedVersion && meta.version === cachedVersion) return 'not-modified'

    const parallel = speculative && meta.sha256Checksum && meta.id === fileId && initialToken === getAccessToken()
    if (!parallel) controller.abort()
    return await readVerifiedEntry(meta, date, signal, priority, parallel ? { speculative } : undefined)
  } finally {
    controller.abort()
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
