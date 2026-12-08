import { normalizeMilestones, type DriveFileMeta, type Milestone } from '../types'
import { accountRequest } from '../lib/accountSession'
import { getAccessToken } from '../lib/oauthCredentials'
import { apiFetch, DriveHttpError, TokenExpiredError } from './driveEntries'

export { TokenExpiredError }

const GOOGLE_DRIVE = 'https://www.googleapis.com'
const DRIVE_FILES_URL = `${GOOGLE_DRIVE}/drive/v3/files`
const DRIVE_UPLOAD_URL = `${GOOGLE_DRIVE}/upload/drive/v3/files`
const MILESTONES_FILE_NAME = 'milestones.json'
const MAX_RETRIES = 3

interface MilestonesMetadata {
  folderId: string
  fileId: string | null
  isLegacy?: boolean
}

interface DriveAuth {
  accessToken: string | null
  verifyRefreshedToken: () => Promise<string | null>
}

function shouldRetry(status: number): boolean {
  return status === 429 || status >= 500
}

function retryDelay(attempt: number): number {
  switch (attempt) {
    case 0: return 250
    case 1: return 500
    default: return 1000
  }
}

async function driveFetch(url: string, init: RequestInit, auth: DriveAuth): Promise<Response> {
  const account = accountRequest()
  let token = auth.accessToken
  let retriedCredentials = false

  for (let attempt = 0; ; attempt++) {
    account.assertCurrent()
    if (!token) throw new TokenExpiredError()
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)
    const res = await fetch(url, {
      ...init,
      headers,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(20_000),
    })
    account.assertCurrent()
    if (res.ok || res.status === 404) return res
    await res.body?.cancel()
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
      let delay = retryDelay(attempt)
      const ra = res.headers.get('Retry-After')
      if (ra) { const s = parseFloat(ra); if (!isNaN(s)) delay = s * 1000 }
      await new Promise(resolve => setTimeout(resolve, delay * (1 + 0.2 * (Math.random() * 2 - 1))))
      continue
    }
    throw new DriveHttpError(res.status, 'Could not access milestones in Google Drive')
  }
}

async function fetchMilestonesMetadata(refresh = false): Promise<{ meta: MilestonesMetadata; accessToken: string | null }> {
  const url = `/api/drive/milestones?metadata=1${refresh ? '&refresh=1' : ''}`
  const { data, accessToken } = await apiFetch<MilestonesMetadata>(url, undefined, [404])
  return {
    meta: data ?? { folderId: '', fileId: null, isLegacy: false },
    accessToken,
  }
}

export async function loadMilestones(): Promise<Milestone[]> {
  const account = accountRequest()
  let { meta, accessToken } = await fetchMilestonesMetadata(false)
  if (!meta.fileId) return []

  const auth: DriveAuth = {
    get accessToken() { return accessToken },
    verifyRefreshedToken: async () => {
      const verified = await fetchMilestonesMetadata(false)
      accessToken = verified.accessToken
      return verified.accessToken
    },
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await driveFetch(`${DRIVE_FILES_URL}/${encodeURIComponent(meta.fileId!)}?alt=media`, { method: 'GET' }, auth)
    if (res.status === 404) {
      await res.body?.cancel()
      if (attempt === 0) {
        const refreshed = await fetchMilestonesMetadata(true)
        meta = refreshed.meta
        accessToken = refreshed.accessToken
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
  auth: DriveAuth,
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
    auth,
  )
  if (!res.ok) {
    throw new DriveHttpError(res.status, 'Could not create milestones in Google Drive')
  }
  const created = await res.json() as DriveFileMeta
  account.assertCurrent()
  return created
}

async function updateMilestonesFile(
  fileId: string,
  bodyJson: string,
  auth: DriveAuth,
  account: ReturnType<typeof accountRequest>,
): Promise<DriveFileMeta | null> {
  const res = await driveFetch(
    `${DRIVE_UPLOAD_URL}/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,modifiedTime,version`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: bodyJson,
    },
    auth,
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
  let { meta, accessToken } = await fetchMilestonesMetadata(false)
  let savedMeta: DriveFileMeta | null = null

  const auth: DriveAuth = {
    get accessToken() { return accessToken },
    verifyRefreshedToken: async () => {
      const verified = await fetchMilestonesMetadata(false)
      accessToken = verified.accessToken
      return verified.accessToken
    },
  }

  if (meta.fileId && !meta.isLegacy) {
    savedMeta = await updateMilestonesFile(meta.fileId, bodyJson, auth, account)
    if (!savedMeta) {
      const refreshed = await fetchMilestonesMetadata(true)
      meta = refreshed.meta
      accessToken = refreshed.accessToken
      if (meta.fileId && !meta.isLegacy) {
        savedMeta = await updateMilestonesFile(meta.fileId, bodyJson, auth, account)
      }
    }
  }

  if (!savedMeta) {
    if (!meta.folderId) {
      const refreshed = await fetchMilestonesMetadata(true)
      meta = refreshed.meta
      accessToken = refreshed.accessToken
    }
    savedMeta = await createMilestonesFile(meta.folderId, bodyJson, auth, account)
    if (meta.isLegacy && meta.fileId) {
      await driveFetch(
        `${DRIVE_FILES_URL}/${encodeURIComponent(meta.fileId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json; charset=UTF-8' },
          body: JSON.stringify({ trashed: true }),
        },
        auth,
      ).then(r => r.body?.cancel()).catch(() => {})
    }
  }

  account.assertCurrent()
  await apiFetch('/api/drive/milestones', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId: savedMeta.id }),
  })
}
