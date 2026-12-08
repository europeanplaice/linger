import type { DriveRevisionMeta, DiaryEntry } from '../types'
import { apiFetch, readDriveEntry, TokenExpiredError, DriveHttpError } from './driveEntries'
import { accountRequest } from '../lib/accountSession'
import { getAccessToken } from '../lib/oauthCredentials'

export type { TokenExpiredError, DriveHttpError }

const BASE = '/api/drive/revisions'

type ListRevisionsResponse = DriveRevisionMeta[] | { revisions?: DriveRevisionMeta[] }

export async function listRevisions(fileId: string): Promise<DriveRevisionMeta[]> {
  const { data } = await apiFetch<ListRevisionsResponse>(BASE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileId }),
  })
  if (Array.isArray(data)) return data
  return data?.revisions ?? []
}

export async function getRevisionContent(
  fileId: string,
  revisionId: string,
  options?: { signal?: AbortSignal; priority?: RequestPriority },
): Promise<DiaryEntry> {
  const signal = options?.signal
  const priority = options?.priority
  const account = accountRequest({ signal })
  const authorize = () => apiFetch<{ ok: boolean }>(
    BASE,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId, revisionId, metadata: true }),
      signal,
      ...(priority ? { priority } : {}),
    },
  )
  const initialToken = getAccessToken()
  if (initialToken) {
    const contentController = new AbortController()
    const contentSignal = signal ? AbortSignal.any([signal, contentController.signal]) : contentController.signal
    const authPromise = authorize()
    // Start downloading the immutable revision in parallel with Linger's authorization check.
    const contentPromise = readDriveEntry(fileId, '', {
      accessToken: initialToken,
      verifyRefreshedToken: async () => (await authorize()).accessToken,
    }, contentSignal, revisionId, priority)
    // Prevent unhandled rejection if authorize() fails or rejects access first.
    contentPromise.catch(() => {})

    let authResult: { data: { ok: boolean }; status: number; accessToken: string | null }
    try {
      authResult = await authPromise
    } catch (error) {
      contentController.abort()
      throw error
    }
    account.assertCurrent()
    const { data, accessToken } = authResult
    if (!data?.ok) {
      contentController.abort()
      throw new DriveHttpError(404, 'Not found')
    }
    if (accessToken === initialToken) {
      const entry = await contentPromise
      if (!entry) throw new DriveHttpError(404, 'Not found')
      return entry
    }
    contentController.abort()
    const entry = await readDriveEntry(fileId, '', {
      accessToken,
      verifyRefreshedToken: async () => (await authorize()).accessToken,
    }, signal, revisionId, priority)
    if (!entry) throw new DriveHttpError(404, 'Not found')
    return entry
  }

  const { data, accessToken } = await authorize()
  account.assertCurrent()
  if (!data?.ok) throw new DriveHttpError(404, 'Not found')
  const entry = await readDriveEntry(fileId, '', {
    accessToken,
    verifyRefreshedToken: async () => (await authorize()).accessToken,
  }, signal, revisionId, priority)
  if (!entry) throw new DriveHttpError(404, 'Not found')
  return entry
}
