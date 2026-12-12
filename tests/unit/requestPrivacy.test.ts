import { listPasskeys, migrateLegacyVaultKey } from '../../src/api/passkeys'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apiFetch, driveFetch, readDriveBytes } from '../../src/api/driveClient'
import { clearCachedFolderId } from '../../src/api/driveFiles'
import { clearCachedMilestonesFileId, loadMilestones } from '../../src/api/driveMilestones'
import { syncDrivePreferences } from '../../src/api/drivePreferences'
import { getObjectContent } from '../../src/api/s3Client'
import { s3Failure } from '../../src/api/s3Errors'
import { ENTRY_BYTES, MILESTONE_BYTES, PREFERENCE_BYTES, readLimitedText, ResponseTooLargeError } from '../../src/api/limitedResponse'
import { logClientError } from '../../src/lib/clientLog'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://example.org' } })
  setOAuthCredentials({ accessToken: 'secret', idToken: 'id', expiresAt: Date.now() + 120_000 })
})

afterEach(() => {
  clearCachedFolderId()
  clearCachedMilestonesFileId()
  clearOAuthCredentials()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  'http://www.googleapis.com/drive/v3/files',
  'https://www.googleapis.com.example.org/drive/v3/files',
  'https://www.googleapis.com:8080/drive/v3/files',
  'https://user@www.googleapis.com/drive/v3/files',
  'https://www.googleapis.com/drive/v3/files-other',
  'https://www.googleapis.com/drive/v3/files/../../../other',
  'https://www.googleapis.com/upload/other',
  '/drive/v3/files',
])('rejects %s before attaching credentials or fetching', async url => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await expect(driveFetch(url)).rejects.toBeInstanceOf(TypeError)
  expect(fetch).not.toHaveBeenCalled()
})

it('retains S3 contention without leaking response text or exception properties to logs', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Another browser is syncing private details', { status: 409 })))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const failure = await apiFetch('/api/s3/settings').catch((error: Error) => error)
  expect(failure).toMatchObject({ message: 'API 409: Request failed' })
  expect(s3Failure(failure)).toBe('busy')
  logClientError('s3_settings_load', Object.assign(failure, { remote: 'private body' }))
  logClientError('render', new Error('private text'))
  expect(log.mock.calls).toEqual([['s3_settings_load', 409], ['render']])
})

it('counts bytes across chunks, accepts an exact match and cancels on overflow despite a short declared length', async () => {
  const bytes = new TextEncoder().encode('日')
  expect(await readLimitedText(new Response(bytes), 3)).toBe('日')
  const cancel = vi.fn()
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 2))
      controller.enqueue(bytes.slice(2))
    },
    cancel,
  })
  await expect(readLimitedText(new Response(body, { headers: { 'Content-Length': '1' } }), 2)).rejects.toThrow(ResponseTooLargeError)
  expect(cancel).toHaveBeenCalledOnce()
  expect(body.locked).toBe(false)
})

it('rejects oversized Drive revisions and S3 versions without truncation', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(ENTRY_BYTES + 1))))
  await expect(readDriveBytes('entry', {}, undefined, 'revision')).rejects.toThrow(ResponseTooLargeError)
  const creds = { accessKeyId: 'test', secretAccessKey: 'fake', sessionToken: 'token', expiresAt: Date.now() + 60_000 }
  await expect(getObjectContent(creds, 'test-bucket', 'us-east-1', 'entry', 'version')).rejects.toThrow(ResponseTooLargeError)
  expect(s3Failure(new ResponseTooLargeError())).toBe('too_large')
})

it.each(['milestones', 'settings'])('does not treat oversized %s as missing or empty', async kind => {
  const limit = kind === 'milestones' ? MILESTONE_BYTES : PREFERENCE_BYTES
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ folderId: 'folder-1' }))
    .mockResolvedValueOnce(Response.json({ files: [{ id: 'file-1', name: kind + '.json' }] }))
    .mockResolvedValueOnce(new Response(' '.repeat(limit + 1)))
  vi.stubGlobal('fetch', fetch)
  const reading = kind === 'milestones' ? loadMilestones() : syncDrivePreferences({}, {}, new AbortController().signal)
  await expect(reading).rejects.toThrow(ResponseTooLargeError)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('does not copy passkey server errors into exceptions', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'private details' }, { status: 403 })))
  await expect(listPasskeys('user')).rejects.toMatchObject({ code: 'verification_failed', message: 'Passkey request failed (403)' })
  await expect(migrateLegacyVaultKey('user', new Uint8Array(32))).rejects.toMatchObject({ message: 'Could not upgrade passkey vault key' })
})
