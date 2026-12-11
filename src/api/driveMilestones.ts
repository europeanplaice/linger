import { normalizeMilestones, type DriveFileMeta, type Milestone } from '../types'
import { accountRequest, getAccountSnapshot } from '../lib/accountSession'
import { getVaultRevision } from '../lib/passkeyVault'
import { apiFetch, driveFetch, DriveHttpError, resolveCurrentFolderId, TokenExpiredError } from './driveEntries'

export { TokenExpiredError }

const GOOGLE_DRIVE = 'https://www.googleapis.com'
const DRIVE_FILES_URL = `${GOOGLE_DRIVE}/drive/v3/files`
const DRIVE_UPLOAD_URL = `${GOOGLE_DRIVE}/upload/drive/v3/files`
const MILESTONES_FILE_NAME = 'milestones.json'
const LEGACY_MILESTONES_FILE_NAME = 'anniversaries.json'

interface MilestonesMetadata {
  folderId: string
  fileId: string | null
  isLegacy?: boolean
}

let cachedMilestones: { key: string; folderId: string; fileId: string } | null = null

function milestonesCacheKey(): string {
  return `${getAccountSnapshot().account ?? ''}:${getVaultRevision()}`
}

function setCachedMilestonesFileId(folderId: string, fileId: string): void {
  cachedMilestones = { key: milestonesCacheKey(), folderId, fileId }
}

export function clearCachedMilestonesFileId(): void {
  cachedMilestones = null
}

function escapeQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

async function fetchMilestonesMetadata(refresh = false): Promise<MilestonesMetadata> {
  const folderId = await resolveCurrentFolderId(undefined, refresh, refresh)
  const key = milestonesCacheKey()
  if (!refresh && cachedMilestones && cachedMilestones.key === key && cachedMilestones.folderId === folderId) {
    return { folderId, fileId: cachedMilestones.fileId, isLegacy: false }
  }
  if (refresh) clearCachedMilestonesFileId()

  const q = encodeURIComponent(
    `(name='${MILESTONES_FILE_NAME}' or name='${LEGACY_MILESTONES_FILE_NAME}') and '${escapeQueryValue(folderId)}' in parents and trashed=false`,
  )
  const fields = encodeURIComponent('files(id,name)')
  const res = await driveFetch(
    `${DRIVE_FILES_URL}?q=${q}&fields=${fields}&pageSize=10`,
    { method: 'GET' },
    { errorMessage: 'Could not access milestones in Google Drive' },
  )
  const data = await res.json() as { files?: { id: string; name: string }[] }
  const found: Record<string, string> = {}
  for (const file of data.files ?? []) {
    if (file.id && file.name && !(file.name in found)) found[file.name] = file.id
  }
  const currentId = found[MILESTONES_FILE_NAME] ?? null
  const legacyId = found[LEGACY_MILESTONES_FILE_NAME] ?? null
  if (currentId) setCachedMilestonesFileId(folderId, currentId)
  return {
    folderId,
    fileId: currentId ?? legacyId,
    isLegacy: !currentId && Boolean(legacyId),
  }
}

export async function loadMilestones(): Promise<Milestone[]> {
  const account = accountRequest()
  let meta = await fetchMilestonesMetadata(false)
  if (!meta.fileId) return []

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await driveFetch(
      `${DRIVE_FILES_URL}/${encodeURIComponent(meta.fileId!)}?alt=media`,
      { method: 'GET' },
      { acceptStatuses: [404], errorMessage: 'Could not access milestones in Google Drive' },
    )
    if (res.status === 404) {
      await res.body?.cancel()
      if (attempt === 0) {
        meta = await fetchMilestonesMetadata(true)
        if (!meta.fileId) return []
        continue
      }
      return []
    }
    const text = await res.text()
    account.assertCurrent()
    try {
      return normalizeMilestones(JSON.parse(text) as unknown)
    } catch {
      return []
    }
  }
  return []
}

async function createMilestonesFile(
  folderId: string,
  bodyJson: string,
  account: ReturnType<typeof accountRequest>,
): Promise<DriveFileMeta> {
  const boundary = `linger_${crypto.randomUUID().replace(/-/g, '')}`
  const metadata = JSON.stringify({
    name: MILESTONES_FILE_NAME,
    parents: [folderId],
    mimeType: 'application/json',
  })
  const multipartBody = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    metadata,
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    bodyJson,
    `--${boundary}--`,
  ].join('\r\n')

  const res = await driveFetch(
    `${DRIVE_UPLOAD_URL}?uploadType=multipart&fields=id,name,modifiedTime,version`,
    {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: multipartBody,
    },
    { errorMessage: 'Could not create milestones in Google Drive' },
  )
  const created = await res.json() as DriveFileMeta
  account.assertCurrent()
  return created
}

async function updateMilestonesFile(
  fileId: string,
  bodyJson: string,
  account: ReturnType<typeof accountRequest>,
): Promise<DriveFileMeta | null> {
  const res = await driveFetch(
    `${DRIVE_UPLOAD_URL}/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,modifiedTime,version`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: bodyJson,
    },
    { acceptStatuses: [404], errorMessage: 'Could not access milestones in Google Drive' },
  )
  if (res.status === 404) {
    await res.body?.cancel()
    return null
  }
  const updated = await res.json() as DriveFileMeta
  account.assertCurrent()
  return updated
}

export async function saveMilestones(list: Milestone[]): Promise<void> {
  const account = accountRequest()
  const sanitized = normalizeMilestones(list)
  const bodyJson = JSON.stringify(sanitized)
  let meta = await fetchMilestonesMetadata(false)
  let savedMeta: DriveFileMeta | null = null

  if (meta.fileId && !meta.isLegacy) {
    savedMeta = await updateMilestonesFile(meta.fileId, bodyJson, account)
    if (!savedMeta) {
      meta = await fetchMilestonesMetadata(true)
      if (meta.fileId && !meta.isLegacy) {
        savedMeta = await updateMilestonesFile(meta.fileId, bodyJson, account)
      }
    }
  }

  if (!savedMeta) {
    if (!meta.folderId) {
      meta = await fetchMilestonesMetadata(true)
    }
    savedMeta = await createMilestonesFile(meta.folderId, bodyJson, account)
    if (meta.isLegacy && meta.fileId) {
      await driveFetch(
        `${DRIVE_FILES_URL}/${encodeURIComponent(meta.fileId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json; charset=UTF-8' },
          body: JSON.stringify({ trashed: true }),
        },
        { errorMessage: 'Could not archive legacy milestones file' },
      ).then(r => r.body?.cancel()).catch(() => {})
    }
  }

  if (!savedMeta?.id) throw new DriveHttpError(500, 'Could not save milestones')
  setCachedMilestonesFileId(meta.folderId, savedMeta.id)
  account.assertCurrent()
  await apiFetch('/api/drive/milestones', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
}
