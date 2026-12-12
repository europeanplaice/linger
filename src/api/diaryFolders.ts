import { recoverDiaryWrites } from './diaryWrites'
import {
  apiFetch,
  clearCachedFolderId,
  driveFetch,
  DriveHttpError,
  getStoredFolderId,
  TokenExpiredError,
} from './driveEntries'
import type { DiaryFolderSharing, DriveFileMeta } from '../types'

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files'
const FILES_PAGE_SIZE = 1000

export interface DiaryFolderCandidate {
  id: string
  name: string
  modifiedTime?: string
}

export interface DiaryFoldersResponse {
  folders: DiaryFolderCandidate[]
  selectedFolderId: string | null
}

export interface DiaryFolderInspection extends DiaryFolderCandidate {
  canAddChildren: boolean
  sharing: DiaryFolderSharing
  entryCount: number
  firstEntryDate: string | null
  lastEntryDate: string | null
}

export class DiaryFolderError extends Error {
  constructor(public readonly code: string) { super(code); this.name = 'DiaryFolderError' }
}

function mapDriveFolderError(error: unknown): never {
  if (error instanceof TokenExpiredError || error instanceof DiaryFolderError) throw error
  if (error instanceof DriveHttpError) {
    if (error.status === 403) throw new DiaryFolderError('permission_denied')
    if (error.status === 400 || error.status === 404) throw new DiaryFolderError('unavailable')
    if (error.status === 429) throw new DiaryFolderError('rate_limited')
    if (error.status === 409) throw new DiaryFolderError('busy')
  }
  if (error instanceof DOMException && error.name === 'AbortError') throw error
  throw new DiaryFolderError('failed')
}

async function folderRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const result = await apiFetch<T & { code?: string }>(url, init, [400, 403, 404, 409, 422, 429, 503])
  if (result.status >= 400) throw new DiaryFolderError(result.data?.code ?? 'failed')
  return result.data
}

type DriveFolderMeta = DriveFileMeta & {
  capabilities?: { canAddChildren?: boolean }
  shared?: boolean
  ownedByMe?: boolean
  driveId?: string
  permissions?: { role: string; deleted?: boolean }[]
}

function folderSharing(meta: DriveFolderMeta): DiaryFolderSharing {
  if (meta.driveId || meta.shared === true || meta.ownedByMe === false
      || meta.permissions?.some(permission => !permission.deleted && permission.role !== 'owner')) return 'shared'
  return meta.ownedByMe === true && meta.shared === false ? 'private' : 'unknown'
}

async function getDriveFolderMetaDirect(folderId: string, signal?: AbortSignal): Promise<DriveFolderMeta> {
  const fields = encodeURIComponent('id,name,modifiedTime,mimeType,trashed,capabilities(canAddChildren),shared,ownedByMe,driveId,permissions(role,deleted)')
  const res = await driveFetch(
    `${DRIVE_FILES_URL}/${encodeURIComponent(folderId)}?fields=${fields}&supportsAllDrives=true`,
    { method: 'GET' },
    { signal, errorMessage: 'Could not inspect diary folder in Google Drive' },
  )
  const meta = await res.json() as DriveFolderMeta
  if (meta.id !== folderId || meta.mimeType !== 'application/vnd.google-apps.folder' || meta.trashed) {
    throw new DiaryFolderError('unavailable')
  }
  return meta
}

export async function listDiaryFolders(signal?: AbortSignal): Promise<DiaryFoldersResponse> {
  try {
    const q = encodeURIComponent("mimeType='application/vnd.google-apps.folder' and trashed=false")
    const fields = encodeURIComponent('nextPageToken,files(id,name,mimeType,modifiedTime,trashed)')
    const listPromise = (async () => {
      const folders: DiaryFolderCandidate[] = []
      let pageToken: string | undefined
      do {
        const pageUrl = `${DRIVE_FILES_URL}?q=${q}&fields=${fields}&pageSize=${FILES_PAGE_SIZE}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
        const res = await driveFetch(pageUrl, { method: 'GET' }, { signal, errorMessage: 'Could not list diary folders' })
        const page = await res.json() as { files?: DriveFileMeta[]; nextPageToken?: string }
        for (const file of page.files ?? []) {
          if (file.id && typeof file.name === 'string' && file.mimeType === 'application/vnd.google-apps.folder' && !file.trashed) {
            folders.push({ id: file.id, name: file.name, ...(file.modifiedTime ? { modifiedTime: file.modifiedTime } : {}) })
          }
        }
        pageToken = page.nextPageToken
      } while (pageToken)
      return folders.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    })()

    const [folders, selectedFolderId] = await Promise.all([listPromise, getStoredFolderId(signal)])
    return { folders, selectedFolderId }
  } catch (error) {
    mapDriveFolderError(error)
  }
}

export async function inspectDiaryFolder(folderId: string, signal?: AbortSignal): Promise<DiaryFolderInspection> {
  try {
    const meta = await getDriveFolderMetaDirect(folderId, signal)
    const escapedId = folderId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
    const q = encodeURIComponent(`'${escapedId}' in parents and trashed=false and mimeType='text/plain'`)
    const fields = encodeURIComponent('nextPageToken,files(id,name)')
    const files: DriveFileMeta[] = []
    let pageToken: string | undefined
    do {
      const url = `${DRIVE_FILES_URL}?q=${q}&fields=${fields}&pageSize=${FILES_PAGE_SIZE}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
      const res = await driveFetch(url, { method: 'GET' }, { signal, errorMessage: 'Could not inspect diary folder' })
      const page = await res.json() as { files?: DriveFileMeta[]; nextPageToken?: string }
      if (page.files) files.push(...page.files)
      pageToken = page.nextPageToken
    } while (pageToken)

    const dates = files.flatMap(file => {
      const match = /^diary-(\d{4}-\d{2}-\d{2})\.(md|txt)$/.exec(file.name)
      return match ? [match[1]] : []
    }).sort()

    return {
      id: meta.id,
      name: meta.name,
      modifiedTime: meta.modifiedTime,
      canAddChildren: meta.capabilities?.canAddChildren === true,
      sharing: folderSharing(meta),
      entryCount: dates.length,
      firstEntryDate: dates[0] ?? null,
      lastEntryDate: dates.at(-1) ?? null,
    }
  } catch (error) {
    mapDriveFolderError(error)
  }
}

export async function getCurrentDiaryFolderSharing(signal: AbortSignal): Promise<DiaryFolderSharing | null> {
  const folderId = await getStoredFolderId(signal)
  if (!folderId) return null
  const fields = encodeURIComponent('id,name,modifiedTime,mimeType,trashed,capabilities(canAddChildren),shared,ownedByMe,driveId,permissions(role,deleted)')
  const res = await driveFetch(
    `${DRIVE_FILES_URL}/${encodeURIComponent(folderId)}?fields=${fields}&supportsAllDrives=true`,
    { method: 'GET' },
    { signal, acceptStatuses: [400, 403, 404], errorMessage: 'Could not check diary folder sharing' },
  )
  if (res.status === 400 || res.status === 403 || res.status === 404) {
    await res.body?.cancel()
    return 'unknown'
  }
  const meta = await res.json() as DriveFolderMeta
  if (meta.id !== folderId || meta.mimeType !== 'application/vnd.google-apps.folder' || meta.trashed) return 'unknown'
  return folderSharing(meta)
}

export async function selectDiaryFolder(
  folderId: string, signal?: AbortSignal, allowEmpty = false, acknowledgeSharing?: Exclude<DiaryFolderSharing, 'private'>,
): Promise<{ selectedFolderId: string }> {
  const { folders } = await listDiaryFolders(signal)
  if (!folders.some(folder => folder.id === folderId)) {
    throw new DiaryFolderError('unavailable')
  }
  const inspection = await inspectDiaryFolder(folderId, signal)
  if (!inspection.canAddChildren) throw new DiaryFolderError('read_only')
  if (inspection.entryCount === 0 && !allowEmpty) throw new DiaryFolderError('empty_folder')
  if (inspection.sharing !== 'private' && acknowledgeSharing !== inspection.sharing) {
    throw new DiaryFolderError('sharing_confirmation')
  }
  const select = () => folderRequest<{ selectedFolderId: string }>('/api/drive/folders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'select', folderId }),
    signal,
  })
  const result = await select().catch(async error => {
    if (!(error instanceof DiaryFolderError) || error.code !== 'busy') throw error
    await recoverDiaryWrites(signal)
    return select()
  })
  clearCachedFolderId()
  return result
}
