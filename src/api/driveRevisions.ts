import type { DriveRevisionMeta, DiaryEntry } from '../types'
import { driveFetch, getDiaryFileMetaDirect, readDriveEntry, TokenExpiredError, DriveHttpError } from './driveEntries'
import { accountRequest } from '../lib/accountSession'
import { getAccessToken } from '../lib/oauthCredentials'

export type { TokenExpiredError, DriveHttpError }

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files'
const FILES_PAGE_SIZE = 1000

export async function listRevisions(fileId: string): Promise<DriveRevisionMeta[]> {
  if (!/^[a-zA-Z0-9_-]{10,200}$/.test(fileId)) {
    throw new DriveHttpError(400, 'Invalid file ID')
  }
  const fields = encodeURIComponent('revisions(id,modifiedTime,size)')
  const [, revRes] = await Promise.all([
    getDiaryFileMetaDirect(fileId),
    driveFetch(
      `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}/revisions?fields=${fields}&pageSize=${FILES_PAGE_SIZE}`,
      { method: 'GET' },
      { errorMessage: 'Could not list revisions from Google Drive' },
    ),
  ])
  const data = await revRes.json() as { revisions?: DriveRevisionMeta[] }
  return (data.revisions ?? []).slice().reverse()
}

export async function getRevisionContent(
  fileId: string,
  revisionId: string,
  options?: { signal?: AbortSignal; priority?: RequestPriority },
): Promise<DiaryEntry> {
  if (!/^[a-zA-Z0-9_-]{10,200}$/.test(fileId)) {
    throw new DriveHttpError(400, 'Invalid file ID')
  }
  if (!/^[a-zA-Z0-9_-]{1,}$/.test(revisionId)) {
    throw new DriveHttpError(400, 'Invalid revision ID')
  }
  const signal = options?.signal
  const priority = options?.priority
  const account = accountRequest({ signal })
  const initialToken = getAccessToken()
  if (initialToken) {
    const contentController = new AbortController()
    const contentSignal = signal ? AbortSignal.any([signal, contentController.signal]) : contentController.signal
    const verifyPromise = getDiaryFileMetaDirect(fileId, undefined, signal, priority)
    const contentPromise = readDriveEntry(fileId, '', { accessToken: initialToken }, contentSignal, revisionId, priority)
    contentPromise.catch(() => {})

    try {
      await verifyPromise
    } catch (error) {
      contentController.abort()
      throw error
    }
    account.assertCurrent()
    if (getAccessToken() === initialToken) {
      const entry = await contentPromise
      if (!entry) throw new DriveHttpError(404, 'Not found')
      return entry
    }
    contentController.abort()
    const entry = await readDriveEntry(fileId, '', {}, signal, revisionId, priority)
    if (!entry) throw new DriveHttpError(404, 'Not found')
    return entry
  }

  await getDiaryFileMetaDirect(fileId, undefined, signal, priority)
  account.assertCurrent()
  const entry = await readDriveEntry(fileId, '', {}, signal, revisionId, priority)
  if (!entry) throw new DriveHttpError(404, 'Not found')
  return entry
}
