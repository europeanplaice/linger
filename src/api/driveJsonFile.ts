import type { DriveFileMeta } from '../types'
import type { accountRequest } from '../lib/accountSession'
import { driveFetch } from './driveEntries'

const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files'

export async function createJsonFile(
  file: { name: 'milestones.json' } | { name: 'settings.json'; id: string },
  folderId: string,
  bodyJson: string,
  account: ReturnType<typeof accountRequest>,
  signal?: AbortSignal,
): Promise<DriveFileMeta> {
  const boundary = `linger_${crypto.randomUUID().replace(/-/g, '')}`
  const metadata = JSON.stringify({
    ...file,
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
    { signal, errorMessage: 'Could not create JSON file in Google Drive' },
  )
  const created = await res.json() as DriveFileMeta
  account.assertCurrent()
  return created
}

export async function updateJsonFile(
  fileId: string,
  bodyJson: string,
  account: ReturnType<typeof accountRequest>,
  signal?: AbortSignal,
): Promise<DriveFileMeta | null> {
  const res = await driveFetch(
    `${DRIVE_UPLOAD_URL}/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,modifiedTime,version`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: bodyJson,
    },
    { signal, acceptStatuses: [404], errorMessage: 'Could not access JSON file in Google Drive' },
  )
  if (res.status === 404) {
    await res.body?.cancel()
    return null
  }
  const updated = await res.json() as DriveFileMeta
  account.assertCurrent()
  return updated
}
