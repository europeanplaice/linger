import { matchesDeleteTarget, needsVersionCheck, withDiaryLock } from './entryWrites'
import { EntryConflictError } from './diaryErrors'
import { parseLocalPreferences, type LocalPreferences } from './preferencesSchema'
import { normalizeMilestones, type LoadedDiaryEntry, type Milestone } from '../types'

const DB_NAME = 'linger_local_folder'
const DB_VERSION = 1
const STORE_NAME = 'handles'
const LAST_HANDLE_KEY = 'last'
const FOLDER_NAME_HINT_KEY = 'linger_local_folder_name'

const ENTRY_FILENAME_RE = /^diary-(\d{4}-\d{2}-\d{2})\.txt$/
const MAX_ENTRY_BYTES = 5 * 1024 * 1024
const MAX_MILESTONES_BYTES = 256 * 1024
const MAX_SETTINGS_BYTES = 64 * 1024

export const MILESTONES_FILENAME = 'milestones.json'
const LEGACY_MILESTONES_FILENAME = 'anniversaries.json'
export const SETTINGS_FILENAME = 'settings.json'

export type FolderPermissionState = 'granted' | 'denied' | 'prompt'

export interface LocalDirectoryHandle {
  readonly kind: 'directory'
  readonly name: string
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileSystemFileHandle>
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>
  values(): AsyncIterableIterator<FileSystemHandle>
  queryPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<FolderPermissionState>
  requestPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<FolderPermissionState>
  isSameEntry?: (other: FileSystemHandle) => Promise<boolean>
}

interface DirectoryPickerWindow extends Window {
  showDirectoryPicker?: (options?: {
    id?: string
    mode?: 'read' | 'readwrite'
    startIn?: 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos' | FileSystemHandle
  }) => Promise<LocalDirectoryHandle>
}

export class LocalFolderPermissionError extends Error {
  constructor(message = 'Local folder permission is required', options?: ErrorOptions) {
    super(message, options)
    this.name = 'LocalFolderPermissionError'
  }
}

export class LocalFolderNotFoundError extends Error {
  constructor(message = 'Local folder is no longer available', options?: ErrorOptions) {
    super(message, options)
    this.name = 'LocalFolderNotFoundError'
  }
}

export class LocalFileTooLargeError extends Error {
  constructor(message = 'File exceeds maximum supported size', options?: ErrorOptions) {
    super(message, options)
    this.name = 'LocalFileTooLargeError'
  }
}

export class LocalMetadataCorruptError extends Error {
  constructor(readonly filename: string, options?: ErrorOptions) {
    super(`Metadata file "${filename}" contains invalid JSON or schema`, options)
    this.name = 'LocalMetadataCorruptError'
  }
}

export function isCorruptMetadataError(error: unknown): error is LocalMetadataCorruptError {
  return error instanceof LocalMetadataCorruptError
}

type MobileAwareNavigator = Navigator & {
  userAgentData?: { mobile?: boolean }
}

const MOBILE_UA_RE = /Android|iPhone|iPad|iPod|Mobile/i

/**
 * Returns true on mobile/tablet browsers where the File System Access API
 * directory picker is either unavailable or restricted to desktop-incompatible
 * storage providers.
 */
export function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as MobileAwareNavigator
  if (nav.userAgentData?.mobile === true) return true
  if (MOBILE_UA_RE.test(nav.userAgent ?? '')) return true
  return nav.platform === 'MacIntel' && nav.maxTouchPoints > 1
}

export function isFileSystemAccessSupported(): boolean {
  if (typeof window === 'undefined') return false
  if (isMobileBrowser()) return false
  return typeof (window as DirectoryPickerWindow).showDirectoryPicker === 'function'
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

export function isPermissionError(error: unknown): boolean {
  if (error instanceof LocalFolderPermissionError) return true
  if (error instanceof DOMException) {
    return error.name === 'NotAllowedError' || error.name === 'SecurityError'
  }
  return false
}

export function isNotFoundError(error: unknown): boolean {
  if (error instanceof LocalFolderNotFoundError) return true
  return error instanceof DOMException && error.name === 'NotFoundError'
}

export function readRememberedFolderNameHint(): string | null {
  if (typeof window === 'undefined') return null
  try {
    const value = localStorage.getItem(FOLDER_NAME_HINT_KEY)
    return value && value.trim() ? value : null
  } catch {
    return null
  }
}

function writeRememberedFolderNameHint(name: string | null): void {
  if (typeof window === 'undefined') return
  try {
    if (name) localStorage.setItem(FOLDER_NAME_HINT_KEY, name)
    else localStorage.removeItem(FOLDER_NAME_HINT_KEY)
  } catch {
    // Ignore storage failures (e.g. restricted private contexts).
  }
}

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'))
      return
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Failed to open local folder database'))
  })
}

export async function saveLocalFolderHandle(handle: LocalDirectoryHandle): Promise<void> {
  writeRememberedFolderNameHint(handle.name)
  try {
    const db = await openHandleDb()
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).put(handle, LAST_HANDLE_KEY)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('Failed to persist folder handle'))
      })
    } finally {
      db.close()
    }
  } catch {
    // Handle persistence is best-effort; the active session still works in memory.
  }
}

export async function getSavedLocalFolderHandle(): Promise<LocalDirectoryHandle | null> {
  try {
    const db = await openHandleDb()
    try {
      const handle = await new Promise<unknown>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly')
        const req = tx.objectStore(STORE_NAME).get(LAST_HANDLE_KEY)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error ?? new Error('Failed to read folder handle'))
      })
      if (handle && typeof handle === 'object' && (handle as LocalDirectoryHandle).kind === 'directory') {
        const dir = handle as LocalDirectoryHandle
        writeRememberedFolderNameHint(dir.name)
        return dir
      }
      writeRememberedFolderNameHint(null)
      return null
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

export async function clearSavedLocalFolderHandle(): Promise<void> {
  writeRememberedFolderNameHint(null)
  try {
    const db = await openHandleDb()
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).delete(LAST_HANDLE_KEY)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('Failed to clear folder handle'))
      })
    } finally {
      db.close()
    }
  } catch {
    // Best-effort cleanup.
  }
}

export async function queryLocalFolderPermission(handle: LocalDirectoryHandle): Promise<FolderPermissionState> {
  if (!handle.queryPermission) return 'granted'
  try {
    return await handle.queryPermission({ mode: 'readwrite' })
  } catch {
    return 'denied'
  }
}

export async function requestLocalFolderPermission(handle: LocalDirectoryHandle): Promise<boolean> {
  const current = await queryLocalFolderPermission(handle)
  if (current === 'granted') return true
  if (!handle.requestPermission) return false
  try {
    return (await handle.requestPermission({ mode: 'readwrite' })) === 'granted'
  } catch (error) {
    if (isAbortError(error)) return false
    throw error
  }
}

export async function pickLocalFolder(): Promise<LocalDirectoryHandle | null> {
  const picker = (window as DirectoryPickerWindow).showDirectoryPicker
  if (typeof picker !== 'function') {
    throw new Error('File System Access API is not supported in this browser')
  }
  try {
    const handle = await picker({ id: 'linger-diary', mode: 'readwrite' })
    await saveLocalFolderHandle(handle)
    return handle
  } catch (error) {
    if (isAbortError(error)) return null
    throw error
  }
}

export function isValidYmd(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const [year, month, day] = date.split('-').map(Number)
  const parsed = new Date(year, month - 1, day)
  return parsed.getFullYear() === year
    && parsed.getMonth() === month - 1
    && parsed.getDate() === day
}

export class UnsupportedDiaryFormatError extends Error {
  constructor(readonly date: string) {
    super(`Unsupported diary file: diary-${date}.md`)
    this.name = 'UnsupportedDiaryFormatError'
  }
}

export function parseEntryFilename(name: string): { date: string } | null {
  const match = ENTRY_FILENAME_RE.exec(name)
  return match && isValidYmd(match[1]) ? { date: match[1] } : null
}

export function entryFilenameForDate(date: string): string {
  if (!isValidYmd(date)) throw new Error(`Invalid diary date: ${date}`)
  return `diary-${date}.txt`
}

export function entryPathForDate(folderName: string, date: string): string {
  const filename = entryFilenameForDate(date)
  const trimmed = folderName.replace(/[/\\]+$/, '')
  return trimmed ? `${trimmed}/${filename}` : filename
}

async function computeContentDigest(content: string): Promise<string> {
  const bytes = new TextEncoder().encode(content)
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const hash = await crypto.subtle.digest('SHA-256', bytes)
    const view = new Uint8Array(hash)
    let hex = ''
    for (let i = 0; i < 8; i++) {
      hex += view[i].toString(16).padStart(2, '0')
    }
    return hex
  }
  // Fallback FNV-1a 64-bit-ish hex when Web Crypto is unavailable in test stubs.
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < bytes.length; i++) {
    h1 = Math.imul(h1 ^ bytes[i], 0x01000193)
    h2 = Math.imul(h2 ^ bytes[i], 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

async function makeVersion(lastModified: number, content: string): Promise<string> {
  const digest = await computeContentDigest(content)
  return `${lastModified}:${content.length}:${digest}`
}

async function readTextFile(fileHandle: FileSystemFileHandle, maxBytes: number): Promise<{ content: string; file: File }> {
  const file = await fileHandle.getFile()
  if (file.size > maxBytes) {
    throw new LocalFileTooLargeError(`File "${file.name}" exceeds ${maxBytes} bytes`)
  }
  const content = await file.text()
  return { content, file }
}

async function writeTextFile(
  dir: LocalDirectoryHandle, filename: string, content: string,
  options?: { create: boolean; beforeCommit: () => Promise<void> },
): Promise<void> {
  try {
    const fileHandle = await dir.getFileHandle(filename, { create: options?.create ?? true })
    const writable = await fileHandle.createWritable()
    try {
      await writable.write(content)
      // FileSystemWritableFileStream stages changes until close.
      await options?.beforeCommit()
      await writable.close()
    } catch (writeError) {
      await writable.abort?.().catch(() => {})
      throw writeError
    }
  } catch (error) {
    if (isPermissionError(error)) throw new LocalFolderPermissionError(undefined, { cause: error })
    if (isNotFoundError(error)) throw new LocalFolderNotFoundError(undefined, { cause: error })
    throw error
  }
}

async function tryGetFileHandle(dir: LocalDirectoryHandle, filename: string): Promise<FileSystemFileHandle | null> {
  try {
    return await dir.getFileHandle(filename)
  } catch (error) {
    if (isNotFoundError(error)) return null
    if (isPermissionError(error)) throw new LocalFolderPermissionError(undefined, { cause: error })
    throw error
  }
}

async function toLoadedEntry(date: string, filename: string, fileHandle: FileSystemFileHandle): Promise<LoadedDiaryEntry> {
  const { content, file } = await readTextFile(fileHandle, MAX_ENTRY_BYTES)
  const version = await makeVersion(file.lastModified, content)
  return {
    entry: { date, content },
    meta: {
      id: filename,
      name: filename,
      version,
      modifiedTime: new Date(file.lastModified).toISOString(),
      mimeType: 'text/plain',
    },
  }
}

export interface LocalEntryListing {
  unsupportedDates: string[]
  dates: string[]
  filesByDate: Map<string, string>
}

export async function listLocalEntries(dir: LocalDirectoryHandle): Promise<LocalEntryListing> {
  const filesByDate = new Map<string, string>()
  const unsupportedDates: string[] = []
  try {
    for await (const handle of dir.values()) {
      if (handle.kind !== 'file') continue
      const markdown = /^diary-(\d{4}-\d{2}-\d{2})\.md$/.exec(handle.name)
      if (markdown && isValidYmd(markdown[1])) unsupportedDates.push(markdown[1])
      const parsed = parseEntryFilename(handle.name)
      if (parsed) filesByDate.set(parsed.date, handle.name)
    }
  } catch (error) {
    if (isPermissionError(error)) throw new LocalFolderPermissionError(undefined, { cause: error })
    if (isNotFoundError(error)) throw new LocalFolderNotFoundError(undefined, { cause: error })
    throw error
  }
  for (const date of unsupportedDates) filesByDate.delete(date)
  const dates = Array.from(filesByDate.keys()).sort().reverse()
  return { dates, filesByDate, unsupportedDates: unsupportedDates.sort() }
}

export async function readLocalEntry(dir: LocalDirectoryHandle, date: string): Promise<LoadedDiaryEntry | null> {
  const filename = entryFilenameForDate(date)
  if (await tryGetFileHandle(dir, `diary-${date}.md`)) throw new UnsupportedDiaryFormatError(date)
  const file = await tryGetFileHandle(dir, filename)
  return file ? toLoadedEntry(date, filename, file) : null
}

export async function saveLocalEntry(
  dir: LocalDirectoryHandle,
  date: string,
  content: string,
  baseVersion: string | null,
  force = false,
): Promise<LoadedDiaryEntry> {
  if (new TextEncoder().encode(content).byteLength > MAX_ENTRY_BYTES) {
    throw new LocalFileTooLargeError(`Entry exceeds ${MAX_ENTRY_BYTES} bytes`)
  }
  return withDiaryLock(`linger-local-entry:${dir.name}:${date}`, async () => {
    const existing = await readLocalEntry(dir, date)
    if (needsVersionCheck(existing?.meta ?? null, baseVersion, force)) {
      if (existing?.entry.content === content) return existing
      throw new EntryConflictError(existing)
    }

    const filename = entryFilenameForDate(date)
    await writeTextFile(dir, filename, content, {
      create: !existing,
      beforeCommit: async () => {
        const latest = await readLocalEntry(dir, date)
        // Creating a file exposes an empty placeholder until close.
        if (!latest || latest.meta.name !== filename ||
            (existing ? latest.meta.version !== existing.meta.version : latest.entry.content !== '')) {
          throw new EntryConflictError(latest)
        }
      },
    })
    const committed = await readLocalEntry(dir, date)
    if (!committed || committed.meta.name !== filename || committed.entry.content !== content) {
      throw new EntryConflictError(committed)
    }
    return committed
  })
}

export async function deleteLocalEntry(
  dir: LocalDirectoryHandle,
  date: string,
  expectedVersion?: string,
  expectedFileId?: string,
): Promise<void> {
  return withDiaryLock(`linger-local-entry:${dir.name}:${date}`, async () => {
    const existing = await readLocalEntry(dir, date)
    if (!existing) return
    const { meta } = existing
    if (!matchesDeleteTarget(meta, expectedFileId ?? meta.id, expectedVersion)) {
      throw new EntryConflictError(existing)
    }
    const latest = await readLocalEntry(dir, date)
    if (!latest || !matchesDeleteTarget(latest.meta, meta.id, expectedVersion)) {
      throw new EntryConflictError(latest)
    }
    try {
      await dir.removeEntry(meta.name)
    } catch (error) {
      if (isNotFoundError(error)) return
      if (isPermissionError(error)) throw new LocalFolderPermissionError(undefined, { cause: error })
      throw error
    }
  })
}

export async function readLocalMilestones(dir: LocalDirectoryHandle): Promise<Milestone[]> {
  const primary = await tryGetFileHandle(dir, MILESTONES_FILENAME)
  const fileHandle = primary ?? await tryGetFileHandle(dir, LEGACY_MILESTONES_FILENAME)
  if (!fileHandle) return []
  const { content } = await readTextFile(fileHandle, MAX_MILESTONES_BYTES)
  try {
    return normalizeMilestones(JSON.parse(content))
  } catch {
    return []
  }
}

export async function writeLocalMilestones(
  dir: LocalDirectoryHandle,
  milestones: Milestone[],
  options?: { forceOverwriteCorrupt?: boolean },
): Promise<void> {
  const normalized = normalizeMilestones(milestones)
  return withDiaryLock(`linger-local-milestones:${dir.name}`, async () => {
    if (!options?.forceOverwriteCorrupt) {
      const existing = await tryGetFileHandle(dir, MILESTONES_FILENAME)
      if (existing) {
        const { content } = await readTextFile(existing, MAX_MILESTONES_BYTES)
        try {
          JSON.parse(content)
        } catch (error) {
          throw new LocalMetadataCorruptError(MILESTONES_FILENAME, { cause: error })
        }
      }
    }
    await writeTextFile(dir, MILESTONES_FILENAME, JSON.stringify(normalized, null, 2))
  })
}

export async function readLocalPreferences(dir: LocalDirectoryHandle): Promise<LocalPreferences | null> {
  const fileHandle = await tryGetFileHandle(dir, SETTINGS_FILENAME)
  if (!fileHandle) return null
  const { content } = await readTextFile(fileHandle, MAX_SETTINGS_BYTES)
  try {
    return parseLocalPreferences(JSON.parse(content))
  } catch {
    return null
  }
}

async function readCheckedDiskPreferences(
  dir: LocalDirectoryHandle,
  forceOverwriteCorrupt = false,
): Promise<LocalPreferences> {
  const existing = await tryGetFileHandle(dir, SETTINGS_FILENAME)
  if (!existing) return {}
  const { content } = await readTextFile(existing, MAX_SETTINGS_BYTES)
  try {
    return parseLocalPreferences(JSON.parse(content))
  } catch (error) {
    if (!forceOverwriteCorrupt) {
      throw new LocalMetadataCorruptError(SETTINGS_FILENAME, { cause: error })
    }
    return {}
  }
}

export async function writeLocalPreferences(
  dir: LocalDirectoryHandle,
  prefs: LocalPreferences,
  options?: { forceOverwriteCorrupt?: boolean },
): Promise<LocalPreferences> {
  const sanitized = parseLocalPreferences(prefs)
  return withDiaryLock(`linger-local-settings:${dir.name}`, async () => {
    if (!options?.forceOverwriteCorrupt) {
      await readCheckedDiskPreferences(dir, false)
    }
    await writeTextFile(dir, SETTINGS_FILENAME, JSON.stringify(sanitized, null, 2))
    return sanitized
  })
}

export async function updateLocalPreferences(
  dir: LocalDirectoryHandle,
  edits: LocalPreferences,
  baseline: LocalPreferences = {},
  options?: { forceOverwriteCorrupt?: boolean },
): Promise<LocalPreferences> {
  return withDiaryLock(`linger-local-settings:${dir.name}`, async () => {
    const diskPrefs = await readCheckedDiskPreferences(dir, options?.forceOverwriteCorrupt)
    const sanitized = parseLocalPreferences({ ...baseline, ...diskPrefs, ...edits })
    await writeTextFile(dir, SETTINGS_FILENAME, JSON.stringify(sanitized, null, 2))
    return sanitized
  })
}

export interface EntryFileSignature {
  lastModified: number
  size: number
  version?: string
}

export function needsEntryReload(cached: EntryFileSignature | undefined, disk: EntryFileSignature): boolean {
  if (!cached) return true
  if (cached.lastModified !== disk.lastModified || cached.size !== disk.size) return true
  if (cached.version !== undefined && disk.version !== undefined && cached.version !== disk.version) return true
  return false
}

export function resolveRefreshAction(
  dirty: boolean,
  cached: EntryFileSignature | undefined,
  disk: EntryFileSignature | null,
): 'keep-dirty' | 'keep-cached' | 'reload' | 'evict' {
  if (dirty) return 'keep-dirty'
  if (!disk) return 'evict'
  return needsEntryReload(cached, disk) ? 'reload' : 'keep-cached'
}

export function getLocalRecoveryActions(
  issue: 'permission' | 'not-found' | null,
  editorDirty: boolean,
  backgroundSaving: boolean,
): { canSave: boolean; canReconnect: boolean; canLeave: boolean; canRescueDraft: boolean } {
  return {
    canSave: issue === null && !backgroundSaving,
    canReconnect: issue === 'permission',
    canLeave: !editorDirty && !backgroundSaving,
    canRescueDraft: issue === 'not-found' && editorDirty && !backgroundSaving,
  }
}
