import type { Env, SessionData } from './session'
import { invalidateFolderScopedS3Cache, saveSession, SESSION_TTL } from './session'
import { folderNameForOrigin } from '../../src/utils/folderName'
import { parseDriveEntry } from '../../src/utils/parseDriveEntry'
import type { DiaryFolderSharing } from '../../src/types'
const BASE = 'https://www.googleapis.com/drive/v3'
const UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3'
const ENTRY_WRITE_FIELDS = encodeURIComponent('id,name,modifiedTime,version')

export interface DriveFileMeta {
  id: string
  name: string
  modifiedTime?: string
  version?: string
  mimeType?: string
  parents?: string[]
  trashed?: boolean
  capabilities?: { canAddChildren?: boolean }
}

export interface DiaryEntry {
  date: string
  content: string
}

export interface DriveRevisionMeta {
  id: string
  modifiedTime: string
  size?: string
}

export interface DriveFolderCandidate {
  id: string
  name: string
  modifiedTime?: string
}

export interface DriveFolderInspection extends DriveFolderCandidate {
  canAddChildren: boolean
  sharing: DiaryFolderSharing
  entryCount: number
  firstEntryDate: string | null
  lastEntryDate: string | null
}

async function getDriveFolderMeta(token: string, folderId: string) {
  const fields = encodeURIComponent('id,name,modifiedTime,mimeType,trashed,capabilities(canAddChildren),shared,ownedByMe,driveId,permissions(role,deleted)')
  const meta = await driveWithRetry(
    () => fetch(`${BASE}/files/${encodeURIComponent(folderId)}?fields=${fields}&supportsAllDrives=true`,
      { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
    r => r.json() as Promise<DriveFileMeta & {
      shared?: boolean; ownedByMe?: boolean; driveId?: string; permissions?: { role: string; deleted?: boolean }[]
    }>,
  )
  if (meta.id !== folderId || meta.mimeType !== 'application/vnd.google-apps.folder' || meta.trashed) {
    throw new DriveError(400, 'FOLDER_UNAVAILABLE')
  }
  return meta
}

function folderSharing(meta: Awaited<ReturnType<typeof getDriveFolderMeta>>): DiaryFolderSharing {
  if (meta.driveId || meta.shared === true || meta.ownedByMe === false ||
      meta.permissions?.some(permission => !permission.deleted && permission.role !== 'owner')) return 'shared'
  return meta.ownedByMe === true && meta.shared === false ? 'private' : 'unknown'
}

export async function getDriveFolderSharing(token: string, folderId: string): Promise<DiaryFolderSharing> {
  try {
    return folderSharing(await getDriveFolderMeta(token, folderId))
  } catch (error) {
    if (error instanceof DriveError && [400, 403, 404].includes(error.status)) return 'unknown'
    throw error
  }
}

/** Read metadata only; inspecting a candidate never creates or changes files. */
export async function inspectDriveFolder(token: string, folderId: string): Promise<DriveFolderInspection> {
  const meta = await getDriveFolderMeta(token, folderId)
  const escapedId = folderId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const q = encodeURIComponent(`'${escapedId}' in parents and trashed=false and mimeType='text/plain'`)
  const files = await listAllFiles(token, `${BASE}/files?q=${q}&fields=nextPageToken,files(id,name)&pageSize=${FILES_PAGE_SIZE}`)
  const dates = files.flatMap(file => {
    const match = /^diary-(\d{4}-\d{2}-\d{2})\.(md|txt)$/.exec(file.name)
    return match ? [match[1]] : []
  }).sort()
  return {
    id: meta.id, name: meta.name, modifiedTime: meta.modifiedTime,
    canAddChildren: meta.capabilities?.canAddChildren === true,
    sharing: folderSharing(meta),
    entryCount: dates.length, firstEntryDate: dates[0] ?? null, lastEntryDate: dates.at(-1) ?? null,
  }
}

export class DriveError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message)
    this.name = 'DriveError'
  }
}

export function describeDriveError(error: DriveError): string {
  switch (error.status) {
    case 400: return 'Invalid Google Drive request'
    case 401: return 'Google authorization expired or invalid'
    case 403: return 'Google Drive access denied'
    case 404: return 'not_found'
    case 409: return 'Google Drive conflict'
    case 429: return 'Too many Google Drive requests'
    default:
      if (error.status >= 500 && error.status < 600) return 'Google Drive temporarily unavailable'
      return 'Google Drive request failed'
  }
}

export class DriveConflictError extends Error {
  constructor() {
    super('Version conflict')
    this.name = 'DriveConflictError'
  }
}

function driveHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Cache-Control': 'no-cache',
    'Accept-Encoding': 'gzip',
    'User-Agent': 'linger_diary (gzip)',
    ...extra,
  }
}

// Bounds every outbound Drive request (headers *and* body — an AbortSignal cancels
// the whole exchange, unlike racing a wrapper promise around just the fetch() call)
// so a stalled connection can't block a Workers invocation indefinitely (e.g. a
// backfill chunk stuck reading one entry's body, silently killed by the platform's
// CPU/wall-clock limit with no error ever recorded) — instead it fails after this
// long, which the caller can catch and skip past like any other error. Every fetch()
// call site below passes this as `signal`; a fresh one is created per call so each
// retry attempt gets its own full budget.
const DRIVE_FETCH_TIMEOUT_MS = 20_000

async function driveWithRetry<T>(
  fetcher: () => Promise<Response>,
  parse: (r: Response) => Promise<T>,
): Promise<T> {
  const delays = [250, 500, 1000]
  for (let attempt = 0; ; attempt++) {
    const res = await fetcher()
    if (res.ok) return parse(res)

    if (res.status === 412) throw new DriveConflictError()
    if ((res.status === 429 || res.status >= 500) && attempt < delays.length) {
      await res.body?.cancel?.().catch(() => {})
      let delay = delays[attempt]
      const ra = res.headers.get('Retry-After')
      if (ra) { const s = parseFloat(ra); if (!isNaN(s)) delay = s * 1000 }
      await new Promise(r => setTimeout(r, delay * (1 + 0.2 * (Math.random() * 2 - 1))))
      continue
    }
    await res.body?.cancel?.().catch(() => {})
    throw new DriveError(res.status, `Google Drive HTTP ${res.status}`)
  }
}

export function getFolderName(sessionDomain?: string): string {
  return folderNameForOrigin(sessionDomain)
}

export interface EnsureFolderOptions {
  // Set only by the account-scoped Durable Object after it has serialized this
  // request. Workflow code must otherwise resolve through the Pages service.
  withinCoordinator?: boolean
  // On first assignment, check Drive even when this session has a cached ID so
  // pre-coordinator sessions cannot silently establish a split account root.
  discoverByName?: boolean
  // Read-only callers can reuse session.folder_id directly and fall back to the
  // coordinator only when Drive reports 404 or a folder mismatch.
  allowCached?: boolean
}

export async function ensureFolder(
  token: string,
  sessionId: string,
  session: SessionData,
  env: Env,
  options: EnsureFolderOptions = {},
): Promise<string> {
  if (!options.withinCoordinator) {
    if (options.allowCached && session.folder_id && !options.discoverByName) {
      return session.folder_id
    }
    if (!session.user_id) throw new DriveError(401, 'Google account identity missing; sign in again')

    // Route even a cached session through the account-level pointer. A cached
    // ID is a hint from this login session, not the account-wide source of truth.
    let folderId: string
    if (env.S3_WORKFLOW_SERVICE) {
      folderId = await env.S3_WORKFLOW_SERVICE.ensureDiaryFolder({
        sessionId,
        accountKey: session.user_id,
        vaultKey: session.vault_key,
        accessToken: token,
        expiresAt: session.expires_at ?? 0,
        idToken: session.id_token,
      })
    } else if (env.DIARY_WRITER) {
      folderId = await env.DIARY_WRITER.getByName(session.user_id).ensureFolder({
        sessionId,
        accountKey: session.user_id,
        vaultKey: session.vault_key,
        accessToken: token,
        expiresAt: session.expires_at ?? 0,
        idToken: session.id_token,
      })
    } else {
      throw new DriveError(503, 'Account folder coordinator unavailable')
    }
    if (session.folder_id !== folderId) invalidateFolderScopedS3Cache(session)
    session.folder_id = folderId
    return folderId
  }

  if (session.folder_id && !options.discoverByName) return session.folder_id

  const folderName = getFolderName(env.SESSION_DOMAIN)
  const q = encodeURIComponent(`mimeType='application/vnd.google-apps.folder' and name='${folderName}' and trashed=false`)
  const folders: { id: string }[] = []
  let pageToken: string | undefined
  do {
    const pageUrl = `${BASE}/files?q=${q}&fields=nextPageToken,files(id,name)&pageSize=2${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
    const page = await driveWithRetry(
      () => fetch(pageUrl, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
      r => r.json() as Promise<{ files: { id: string }[]; nextPageToken?: string }>,
    )
    folders.push(...page.files)
    if (folders.length > 1) {
      throw new DriveError(409, `Multiple Drive folders named "${folderName}" need to be resolved`)
    }
    // Drive can return a short or empty page before the end of the listing.
    // A continuation token alone does not prove that another folder exists.
    pageToken = page.nextPageToken
  } while (pageToken)

  let folderId: string
  if (folders.length > 0) {
    folderId = folders[0].id
    if (session.folder_id && session.folder_id !== folderId) {
      throw new DriveError(409, 'This session points to a different diary folder; resolve the folders before syncing')
    }
  } else if (session.folder_id) {
    // The user may have renamed or moved the cached folder. Keep using the
    // validated account pointer rather than create a second diary folder.
    folderId = session.folder_id
  } else {
    const created = await driveWithRetry(
      () => fetch(`${BASE}/files`, {
        method: 'POST',
        headers: driveHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: folderName, mimeType: 'application/vnd.google-apps.folder' }),
        signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
      }),
      r => r.json() as Promise<{ id: string }>,
    )
    folderId = created.id
  }

  if (session.folder_id !== folderId) invalidateFolderScopedS3Cache(session)
  const updated = { ...session, folder_id: folderId }
  await saveSession(sessionId, updated, env)
  session.folder_id = folderId
  return folderId
}

/** List folders this app can currently see for the authenticated Google account. */
export async function listDriveFolders(token: string): Promise<DriveFolderCandidate[]> {
  const q = encodeURIComponent("mimeType='application/vnd.google-apps.folder' and trashed=false")
  const folders: DriveFolderCandidate[] = []
  let pageToken: string | undefined
  do {
    const pageUrl = `${BASE}/files?q=${q}&fields=nextPageToken,files(id,name,mimeType,modifiedTime,trashed)&pageSize=${FILES_PAGE_SIZE}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
    const page = await driveWithRetry(
      () => fetch(pageUrl, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
      r => r.json() as Promise<{ files: DriveFileMeta[]; nextPageToken?: string }>,
    )
    for (const file of page.files) {
      if (file.id && typeof file.name === 'string' && file.mimeType === 'application/vnd.google-apps.folder' && !file.trashed) {
        folders.push({ id: file.id, name: file.name, ...(file.modifiedTime ? { modifiedTime: file.modifiedTime } : {}) })
      }
    }
    pageToken = page.nextPageToken
  } while (pageToken)
  return folders.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

async function withFolderFallback<T>(
  token: string,
  sessionId: string,
  session: SessionData,
  env: Env,
  op: (folderId: string) => Promise<T>,
  folderOptions?: EnsureFolderOptions,
): Promise<T> {
  const folderId = await ensureFolder(token, sessionId, session, env, { ...folderOptions, allowCached: folderOptions?.allowCached ?? true })
  try {
    return await op(folderId)
  } catch (e) {
    if (e instanceof DriveError && e.status === 404) {
      session.folder_id = undefined
      const freshId = await ensureFolder(token, sessionId, session, env, { ...folderOptions, allowCached: false })
      return op(freshId)
    }
    console.error('drive.ts: withFolderFallback failed')
    throw e
  }
}

// Drive API v3 files.list supports pageSize up to 1000.
// We still page through nextPageToken to collect every matching file.
const FILES_PAGE_SIZE = 1000

async function listAllFiles(token: string, baseUrl: string): Promise<DriveFileMeta[]> {
  const files: DriveFileMeta[] = []
  let pageToken: string | undefined
  do {
    const url = pageToken ? `${baseUrl}&pageToken=${encodeURIComponent(pageToken)}` : baseUrl
    const res = await driveWithRetry(
      () => fetch(url, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
      r => r.json() as Promise<{ files: DriveFileMeta[]; nextPageToken?: string }>,
    )
    if (res.files) files.push(...res.files)
    pageToken = res.nextPageToken
  } while (pageToken)
  return files
}

export async function listEntries(token: string, sessionId: string, session: SessionData, env: Env, folderOptions?: EnsureFolderOptions): Promise<DriveFileMeta[]> {
  return withFolderFallback(token, sessionId, session, env, async folderId => {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false and mimeType='text/plain'`)
    const fields = encodeURIComponent('nextPageToken,files(id,name,modifiedTime,version)')
    return listAllFiles(token, `${BASE}/files?q=${q}&fields=${fields}&orderBy=name&pageSize=${FILES_PAGE_SIZE}`)
  }, folderOptions)
}

// Workflow backfills use this page-sized variant so no complete Drive listing is
// persisted in a Workflow step result. The normal Pages API continues to use
// listEntries(), which intentionally returns the full list for its existing callers.
export async function listEntryPage(
  token: string,
  sessionId: string,
  session: SessionData,
  env: Env,
  pageToken?: string,
  folderOptions?: EnsureFolderOptions,
): Promise<{ files: DriveFileMeta[]; nextPageToken?: string }> {
  return withFolderFallback(token, sessionId, session, env, async folderId => {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false and mimeType='text/plain'`)
    const fields = encodeURIComponent('nextPageToken,files(id,name,modifiedTime,version)')
    const cursor = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
    return driveWithRetry(
      () => fetch(`${BASE}/files?q=${q}&fields=${fields}&orderBy=name&pageSize=${FILES_PAGE_SIZE}${cursor}`, {
        headers: driveHeaders(token),
        signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
      }),
      r => r.json() as Promise<{ files: DriveFileMeta[]; nextPageToken?: string }>,
    )
  }, folderOptions)
}

const MAX_DRIVE_SEARCH_TERMS = 10

export async function searchEntries(token: string, sessionId: string, session: SessionData, env: Env, query: string, folderOptions?: EnsureFolderOptions): Promise<DriveFileMeta[]> {
  const terms = Array.from(new Set(query.trim().split(/\s+/).filter(Boolean))).slice(0, MAX_DRIVE_SEARCH_TERMS)
  if (terms.length === 0) return []
  const fullTextClauses = terms
    .map(term => {
      const escaped = term.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
      return `fullText contains '${escaped}'`
    })
    .join(' and ')
  return withFolderFallback(token, sessionId, session, env, async folderId => {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false and mimeType='text/plain' and ${fullTextClauses}`)
    const fields = encodeURIComponent('nextPageToken,files(id,name,modifiedTime,version)')
    return listAllFiles(token, `${BASE}/files?q=${q}&fields=${fields}&pageSize=${FILES_PAGE_SIZE}`)
  }, folderOptions)
}

export interface DriveChange {
  fileId: string
  removed: boolean
  file?: DriveFileMeta
}

export interface ChangesResult {
  changes: DriveChange[]
  newStartPageToken: string
}

// Gets the initial start page token (used after a full listEntries call).
export async function getStartPageToken(token: string): Promise<string> {
  const res = await driveWithRetry(
    () => fetch(`${BASE}/changes/startPageToken?supportsAllDrives=false`, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
    r => r.json() as Promise<{ startPageToken: string }>,
  )
  return res.startPageToken
}

interface RawChange {
  fileId: string
  removed?: boolean
  file?: DriveFileMeta
}

// Gets changes since the stored page token; handles nextPageToken pagination.
export async function getChanges(token: string, pageToken: string): Promise<ChangesResult> {
  const fields = encodeURIComponent('newStartPageToken,nextPageToken,changes(fileId,removed,file(id,name,modifiedTime,version,mimeType,parents,trashed))')
  const changes: DriveChange[] = []
  let cursor = pageToken
  let newStartPageToken = pageToken
  for (;;) {
    const url = `${BASE}/changes?pageToken=${encodeURIComponent(cursor)}&spaces=drive&restrictToMyDrive=true&includeRemoved=true&includeItemsFromAllDrives=false&pageSize=${FILES_PAGE_SIZE}&fields=${fields}`
    const res = await driveWithRetry(
      () => fetch(url, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
      r => r.json() as Promise<{ changes?: RawChange[]; nextPageToken?: string; newStartPageToken?: string }>,
    )
    for (const c of res.changes ?? []) {
      changes.push({ fileId: c.fileId, removed: c.removed === true, file: c.file })
    }
    if (res.nextPageToken) {
      cursor = res.nextPageToken
      continue
    }
    if (res.newStartPageToken) newStartPageToken = res.newStartPageToken
    break
  }
  return { changes, newStartPageToken }
}

// The writer's direct-ID mapping includes first saves before Drive's filename
// listing catches up, and is validated live before being trusted.
export async function findCurrentEntryMeta(token: string, sessionId: string, session: SessionData, env: Env, date: string): Promise<DriveFileMeta | null> {
  if (!session.user_id) throw new DriveError(401, 'Account identity missing')
  const input = { accessToken: token, sessionId, accountKey: session.user_id, vaultKey: session.vault_key, expiresAt: session.expires_at ?? 0, idToken: session.id_token, date }
  if (env.S3_WORKFLOW_SERVICE) return env.S3_WORKFLOW_SERVICE.getDiaryEntryMeta(input)
  if (env.DIARY_WRITER) return env.DIARY_WRITER.getByName(session.user_id).getEntryMeta(input)
  throw new DriveError(503, 'Diary writer unavailable')
}

export async function findEntryMeta(token: string, sessionId: string, session: SessionData, env: Env, date: string, folderOptions?: EnsureFolderOptions): Promise<DriveFileMeta | null> {
  // `date` is validated as YYYY-MM-DD by the calling endpoint, so it is safe to
  // interpolate directly. Accept both the legacy `.md` and current `.txt` names.
  return withFolderFallback(token, sessionId, session, env, async folderId => {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false and (name='diary-${date}.md' or name='diary-${date}.txt')`)
    const fields = encodeURIComponent('nextPageToken,files(id,name,modifiedTime,version,mimeType,parents,trashed)')
    const res = await driveWithRetry(
      () => fetch(`${BASE}/files?q=${q}&fields=${fields}&pageSize=2`, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
      r => r.json() as Promise<{ files: DriveFileMeta[]; nextPageToken?: string }>,
    )
    // A legacy .md and a .txt (or two same-named files) must never be resolved
    // by arbitrary list order. Leave both untouched until the user resolves it.
    if (res.files.length > 1 || res.nextPageToken) throw new DriveError(409, 'Multiple diary files exist for this date')
    const meta = res.files[0]
    if (meta && !isExpectedDiaryFile(meta, folderId, date)) throw new DriveError(409, 'Diary file metadata does not match the requested date and folder')
    return meta ?? null
  }, folderOptions)
}

export async function getEntryMeta(token: string, fileId: string): Promise<DriveFileMeta> {
  const fields = encodeURIComponent('id,name,modifiedTime,version,mimeType,parents,trashed,capabilities(canAddChildren)')
  return driveWithRetry(
    () => fetch(`${BASE}/files/${encodeURIComponent(fileId)}?fields=${fields}`, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
    r => r.json() as Promise<DriveFileMeta>,
  )
}

// Both the legacy `.md` and current `.txt` extensions are accepted on read.
// `date` is always a validated YYYY-MM-DD string when provided.
function matchesExpectedDiaryName(name: string, date?: string): boolean {
  return date
    ? name === `diary-${date}.txt` || name === `diary-${date}.md`
    : /^diary-\d{4}-\d{2}-\d{2}\.(md|txt)$/.test(name)
}

function isExpectedDiaryFile(meta: DriveFileMeta, folderId: string, date?: string): boolean {
  const nameMatches = matchesExpectedDiaryName(meta.name, date)

  return nameMatches
    && meta.mimeType === 'text/plain'
    && meta.trashed !== true
    && Array.isArray(meta.parents)
    && meta.parents.includes(folderId)
}

export async function getDiaryFileMeta(
  token: string,
  sessionId: string,
  session: SessionData,
  env: Env,
  fileId: string,
  date?: string,
  folderOptions?: EnsureFolderOptions,
): Promise<DriveFileMeta> {
  const usedCachedFolder = Boolean(session.folder_id && !folderOptions?.discoverByName && !folderOptions?.withinCoordinator)
  const [folderId, meta] = await Promise.all([
    ensureFolder(token, sessionId, session, env, { ...folderOptions, allowCached: true }),
    getEntryMeta(token, fileId),
  ])

  if (!isExpectedDiaryFile(meta, folderId, date)) {
    if (usedCachedFolder) {
      const freshFolderId = await ensureFolder(token, sessionId, session, env, { ...folderOptions, allowCached: false })
      if (isExpectedDiaryFile(meta, freshFolderId, date)) {
        return meta
      }
    }
    throw new DriveError(404, 'not_found')
  }

  return meta
}

function isExpectedJsonFile(meta: DriveFileMeta, folderId: string, expectedName: string): boolean {
  return meta.name === expectedName
    && meta.mimeType === 'application/json'
    && meta.trashed !== true
    && Array.isArray(meta.parents)
    && meta.parents.includes(folderId)
}

export async function getJsonFileMeta(
  token: string,
  sessionId: string,
  session: SessionData,
  env: Env,
  fileId: string,
  expectedName: string,
  folderOptions?: EnsureFolderOptions,
): Promise<DriveFileMeta> {
  const usedCachedFolder = Boolean(session.folder_id && !folderOptions?.discoverByName && !folderOptions?.withinCoordinator)
  const [folderId, meta] = await Promise.all([
    ensureFolder(token, sessionId, session, env, { ...folderOptions, allowCached: true }),
    getEntryMeta(token, fileId),
  ])

  if (!isExpectedJsonFile(meta, folderId, expectedName)) {
    if (usedCachedFolder) {
      const freshFolderId = await ensureFolder(token, sessionId, session, env, { ...folderOptions, allowCached: false })
      if (isExpectedJsonFile(meta, freshFolderId, expectedName)) {
        return meta
      }
    }
    throw new DriveError(404, 'not_found')
  }

  return meta
}

function serializeEntry(entry: DiaryEntry): string {
  return entry.content
}

export async function getEntryContent(token: string, fileId: string, date: string): Promise<DiaryEntry> {
  return driveWithRetry(
    () => fetch(`${BASE}/files/${fileId}?alt=media`, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
    async r => parseDriveEntry(await r.text(), date),
  )
}

function buildMultipart(meta: object, body: string, bodyMimeType = 'text/plain; charset=UTF-8'): { contentType: string; data: string } {
  const metaJson = JSON.stringify(meta)
  let boundary: string
  do {
    boundary = `linger_boundary_${crypto.randomUUID().replace(/-/g, '')}`
  } while (metaJson.includes(boundary) || body.includes(boundary))
  const parts = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    metaJson,
    `--${boundary}`,
    `Content-Type: ${bodyMimeType}`,
    '',
    body,
    `--${boundary}--`,
  ].join('\r\n')
  return { contentType: `multipart/related; boundary=${boundary}`, data: parts }
}

export async function saveEntry(
  token: string,
  entry: DiaryEntry,
  folderId: string | null,
  fileId?: string,
  ifMatch?: string | null,
  createFileId?: string,
): Promise<DriveFileMeta> {
  const body = serializeEntry(entry)
  const fields = ENTRY_WRITE_FIELDS

  if (fileId) {
    const extra: Record<string, string> = { 'Content-Type': 'text/plain; charset=UTF-8' }
    if (ifMatch != null) extra['If-Match'] = ifMatch
    return driveWithRetry(
      () => fetch(`${UPLOAD_BASE}/files/${fileId}?uploadType=media&fields=${fields}`, {
        method: 'PATCH',
        headers: driveHeaders(token, extra),
        body,
        signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
      }),
      r => r.json() as Promise<DriveFileMeta>,
    )
  }

  const filename = `diary-${entry.date}.txt`
  if (!folderId) throw new Error('folderId is required when creating a new entry')
  const { contentType, data } = buildMultipart({ name: filename, mimeType: 'text/plain', parents: [folderId], ...(createFileId ? { id: createFileId } : {}) }, body)
  return driveWithRetry(
    () => fetch(`${UPLOAD_BASE}/files?uploadType=multipart&fields=${fields}`, {
      method: 'POST',
      headers: driveHeaders(token, { 'Content-Type': contentType }),
      body: data,
      signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
    }),
    r => r.json() as Promise<DriveFileMeta>,
  )
}

export async function beginEntryUpload(
  token: string, origin: string, date: string, folderId: string, fileId: string, create: boolean, bytes: number,
): Promise<string> {
  const path = create ? '/files' : `/files/${encodeURIComponent(fileId)}`
  const url = `${UPLOAD_BASE}${path}?uploadType=resumable&fields=${ENTRY_WRITE_FIELDS}`
  return driveWithRetry(
    () => fetch(url, {
      method: create ? 'POST' : 'PATCH',
      headers: driveHeaders(token, {
        Origin: origin,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'text/plain; charset=UTF-8',
        'X-Upload-Content-Length': String(bytes),
      }),
      body: JSON.stringify(create ? { id: fileId, name: `diary-${date}.txt`, mimeType: 'text/plain', parents: [folderId] } : {}),
      // Workers supports manual redirects. The retry helper rejects 3xx responses.
      redirect: 'manual',
      signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
    }),
    async response => {
      const location = response.headers.get('Location')
      if (!location) throw new DriveError(502, 'Drive did not return an upload session')
      const sessionUrl = new URL(location)
      if (sessionUrl.origin !== 'https://www.googleapis.com'
        || ![`/upload/drive/v3${path}`, `/resumable/upload/drive/v3${path}`].includes(sessionUrl.pathname)
        || !sessionUrl.searchParams.get('upload_id') || sessionUrl.username || sessionUrl.password || sessionUrl.hash) {
        throw new DriveError(502, 'Drive returned an invalid upload session')
      }
      return sessionUrl.href
    },
  )
}

export async function entryUploadStatus(url: string, bytes: number): Promise<DriveFileMeta | 'incomplete' | 'expired'> {
  const response = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Range': `bytes */${bytes}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
  })
  if (response.ok) return response.json() as Promise<DriveFileMeta>
  await response.body?.cancel()
  if (response.status === 308) return 'incomplete'
  if ([404, 410, 499].includes(response.status)) return 'expired'
  throw new DriveError(502, 'Drive upload status is temporarily unavailable')
}

export async function cancelEntryUpload(url: string): Promise<void> {
  const response = await fetch(url, { method: 'DELETE', redirect: 'manual', signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) })
  await response.body?.cancel()
  if (!response.ok && ![404, 410, 499].includes(response.status)) {
    throw new DriveError(502, 'Drive upload could not be cancelled')
  }
}

// One-time migration: rename legacy `diary-YYYY-MM-DD.md` files to `.txt`.
// Idempotent — returns [] once no `.md` files remain. fileId/version change but
// content (and revision history) are preserved by the metadata-only PATCH.
// Returns the dates that were renamed: the version bump from the rename leaves
// any S3 mirror of these dates stamped with a now-stale version (see s3.ts's
// isAtLeast), so callers must re-mirror them or their sync status gets stuck
// reporting "pending" forever — see migrate.ts.
export async function migrateMdToTxt(
  token: string,
  sessionId: string,
  session: SessionData,
  env: Env,
  onRenamed?: () => Promise<void> | undefined,
): Promise<string[]> {
  const files = await listEntries(token, sessionId, session, env)
  const legacy = files
    .map(f => ({ file: f, date: f.name.match(/^diary-(\d{4}-\d{2}-\d{2})\.md$/)?.[1] }))
    .filter((e): e is { file: DriveFileMeta; date: string } => !!e.date)
  const fields = encodeURIComponent('id')
  for (const { file, date } of legacy) {
    const name = `diary-${date}.txt`
    await driveWithRetry(
      () => fetch(`${BASE}/files/${file.id}?fields=${fields}`, {
        method: 'PATCH',
        headers: driveHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name }),
        signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
      }),
      r => r.json() as Promise<{ id: string }>,
    )
    const notification = onRenamed?.()
    if (notification) await notification
  }
  return legacy.map(e => e.date)
}

export async function generateFileIds(token: string, count = 20): Promise<string[]> {
  const safeCount = Math.max(1, Math.min(1000, Math.floor(count)))
  const result = await driveWithRetry(
    () => fetch(`${BASE}/files/generateIds?count=${safeCount}&space=drive&type=files`, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
    r => r.json() as Promise<{ ids: string[] }>,
  )
  const ids = (result.ids ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (ids.length === 0) throw new Error('Drive did not return a file ID')
  return ids
}

export async function generateFileId(token: string): Promise<string> {
  const [id] = await generateFileIds(token, 1)
  return id
}

// User deletions remain recoverable from Google Drive's trash.
export async function trashEntry(token: string, fileId: string): Promise<void> {
  await driveWithRetry(
    () => fetch(`${BASE}/files/${fileId}`, {
      method: 'PATCH', headers: driveHeaders(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ trashed: true }), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
    }),
    () => Promise.resolve(),
  )
}

export async function listRevisions(token: string, fileId: string): Promise<DriveRevisionMeta[]> {
  const fields = encodeURIComponent('revisions(id,modifiedTime,size)')
  const res = await driveWithRetry(
    () => fetch(`${BASE}/files/${fileId}/revisions?fields=${fields}&pageSize=${FILES_PAGE_SIZE}`, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
    r => r.json() as Promise<{ revisions: DriveRevisionMeta[] }>,
  )
  return (res.revisions ?? []).slice().reverse()
}

export async function getRevisionContent(token: string, fileId: string, revisionId: string): Promise<DiaryEntry> {
  // The date is not available here; old revisions carry it in frontmatter and
  // new revisions have none. An empty date is acceptable for revision display.
  return driveWithRetry(
    () => fetch(`${BASE}/files/${fileId}/revisions/${revisionId}?alt=media`, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
    async r => parseDriveEntry(await r.text(), ''),
  )
}

export async function readJsonFile<T>(token: string, fileId: string): Promise<T> {
  return driveWithRetry(
    () => fetch(`${BASE}/files/${fileId}?alt=media`, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
    async r => JSON.parse(await r.text()) as T,
  )
}

export async function findJsonFile(token: string, folderId: string, fileName: string): Promise<string | null> {
  const found = await findJsonFiles(token, folderId, [fileName])
  return found[fileName] ?? null
}

export async function findJsonFiles(token: string, folderId: string, fileNames: string[]): Promise<Record<string, string>> {
  if (fileNames.length === 0) return {}
  const escapedFolder = folderId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const nameFilter = fileNames
    .map(name => `name='${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)
    .join(' or ')
  const q = encodeURIComponent(`(${nameFilter}) and '${escapedFolder}' in parents and trashed=false`)
  const fields = encodeURIComponent('files(id,name)')
  const pageSize = Math.max(fileNames.length * 2, 10)
  const res = await driveWithRetry(
    () => fetch(`${BASE}/files?q=${q}&fields=${fields}&pageSize=${pageSize}`, { headers: driveHeaders(token), signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS) }),
    r => r.json() as Promise<{ files?: { id: string; name: string }[] }>,
  )
  const found: Record<string, string> = {}
  for (const file of res.files ?? []) {
    const name = file.name ?? (fileNames.length === 1 ? fileNames[0] : undefined)
    if (file.id && name && !(name in found)) found[name] = file.id
  }
  return found
}

export async function writeJsonFile(
  token: string,
  folderId: string,
  fileName: string,
  content: unknown,
  existingFileId?: string,
): Promise<DriveFileMeta> {
  const body = JSON.stringify(content)
  const fields = encodeURIComponent('id,name,modifiedTime,version')

  if (existingFileId) {
    return driveWithRetry(
      () => fetch(`${UPLOAD_BASE}/files/${existingFileId}?uploadType=media&fields=${fields}`, {
        method: 'PATCH',
        headers: driveHeaders(token, { 'Content-Type': 'application/json; charset=UTF-8' }),
        body,
        signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
      }),
      r => r.json() as Promise<DriveFileMeta>,
    )
  }

  const { contentType, data } = buildMultipart(
    { name: fileName, mimeType: 'application/json', parents: [folderId] },
    body,
    'application/json; charset=UTF-8',
  )
  return driveWithRetry(
    () => fetch(`${UPLOAD_BASE}/files?uploadType=multipart&fields=${fields}`, {
      method: 'POST',
      headers: driveHeaders(token, { 'Content-Type': contentType }),
      body: data,
      signal: AbortSignal.timeout(DRIVE_FETCH_TIMEOUT_MS),
    }),
    r => r.json() as Promise<DriveFileMeta>,
  )
}

// Re-export SESSION_TTL for route handlers that update the session
export { SESSION_TTL }
