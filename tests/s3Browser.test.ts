import { expect, test } from '@playwright/test'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'

test('browser transfers diary text directly between Drive and S3, including restore', async ({ page }) => {
  const date = '2026-12-11'
  const folderId = 'example-folder-123'
  const meta = { id: 'example-file-123', name: `diary-${date}.txt`, version: '5', mimeType: 'text/plain', parents: [folderId] }
  const config = { enabled: true, roleArn: 'arn:aws:iam::123456789012:role/linger', bucket: 'example-diary', region: 'us-east-1' }
  const text = '秘密の日記\nprivate-diary-sentinel'
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,HEAD,PUT,DELETE', 'access-control-expose-headers': 'ETag,x-amz-meta-linger-version,x-amz-meta-linger-file-id' }
  const probe = (key: string) => key.startsWith('_linger_connection_test_')
  const objects = new Map<string, string>()
  const reports: unknown[] = []
  const lingerRequests: string[] = []
  let exists = true
  let restored = ''
  await installMockOAuthCredentials(page)
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    lingerRequests.push(JSON.stringify([req.url(), req.headers(), req.postData()]))
    if (path.startsWith('/api/s3/')) expect(req.headers()['x-linger-google-id-token']).toBeUndefined()
    if (path === '/api/drive/folders') return route.fulfill({ json: { folderId } })
    if (path === '/api/drive/entry') return route.fulfill({ json: { fileId: exists ? meta.id : null } })
    if (path === '/api/drive/upload') {
      const { action } = req.postDataJSON()
      return route.fulfill({ json: action === 'prepare' ? { uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=test' } : { meta } })
    }
    if (path === '/api/s3/settings') return route.fulfill({ json: config })
    if (path === '/api/s3/entry-resync' || path === '/api/s3/backfill-continue') {
      return route.fulfill({ json: { id: 'lease', dates: [date], config, folderId } })
    }
    if (path === '/api/s3/finish') {
      reports.push(req.postDataJSON())
      return route.fulfill({ json: { ok: true } })
    }
    throw new Error('Unexpected Linger route ' + path)
  })
  await page.route('https://www.googleapis.com/**', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.method() === 'OPTIONS') return route.fulfill({ headers: cors })
    if (req.method() === 'PUT') {
      restored = req.postData()!
      exists = true
      return route.fulfill({ headers: cors, json: meta })
    }
    if (url.searchParams.has('alt')) return route.fulfill({ headers: cors, body: text })
    if (url.pathname.endsWith(folderId)) return route.fulfill({ headers: cors, json: { id: folderId, mimeType: 'application/vnd.google-apps.folder' } })
    if (url.pathname.endsWith('/files')) return route.fulfill({ headers: cors, json: { files: exists ? [meta] : [] } })
    return route.fulfill({ headers: cors, json: meta })
  })
  await page.route('https://sts.us-east-1.amazonaws.com/**', async route => {
    const req = route.request()
    expect(req.method()).toBe('POST')
    expect(new URLSearchParams(req.postData()!).get('WebIdentityToken')).toBe('e2e-id-token')
    expect(req.url()).not.toContain('e2e-id-token')
    return route.fulfill({ headers: cors, json: { AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: {
      Credentials: { AccessKeyId: 'temporary-ak', SecretAccessKey: 'temporary-secret', SessionToken: 'temporary-st' },
    } } } })
  })
  await page.route('https://example-diary.s3.us-east-1.amazonaws.com/**', async route => {
    const req = route.request()
    const key = new URL(req.url()).pathname.slice(1)
    if (req.method() === 'OPTIONS') return route.fulfill({ headers: cors })
    expect(req.headers().authorization).toContain('AWS4-HMAC-SHA256')
    expect(req.headers()['x-amz-security-token']).toBe('temporary-st')
    expect(req.headers()['x-linger-vault-key']).toBeUndefined()
    if (req.method() === 'HEAD') return route.fulfill({ status: objects.has(key) ? 200 : 404, headers: { ...cors, etag: '"abc"', 'x-amz-meta-linger-file-id': probe(key) ? 'test' : meta.id, 'x-amz-meta-linger-version': probe(key) ? '1' : meta.version } })
    if (req.method() === 'PUT') {
      expect(req.headers()['if-none-match']).toBe('*')
      expect(req.headers()['x-amz-meta-linger-version']).toBe(probe(key) ? '1' : '5')
      objects.set(key, req.postData()!)
      return route.fulfill({ headers: cors })
    }
    if (req.method() === 'DELETE') {
      if (!probe(key)) expect(req.headers()['if-match']).toBe('"abc"')
      objects.delete(key)
      return route.fulfill({ status: 204, headers: cors })
    }
    return route.fulfill({ headers: cors, body: key ? objects.get(key) : `<Key>${meta.name}</Key>` })
  })
  await page.goto('/tests/entryEditorHarness.html')
  expect(await page.evaluate(async config => {
    const path = '/src/api/s3Settings.ts'
    const api = await import(/* @vite-ignore */ path)
    return [await api.testS3Settings(config), await api.precheckS3Settings(config)]
  }, config)).toEqual([{ ok: true }, { ok: true, collisions: [meta.name] }])
  expect(objects.size).toBe(0)
  await page.evaluate(async () => {
    const path = '/src/api/s3Settings.ts'
    const s3 = await import(/* @vite-ignore */ path)
    await s3.continueS3Backfill({ done: 0, total: 1, failed: [] })
  })
  expect(objects.get(meta.name)).toBe(text)
  expect(reports).toEqual([{ id: 'lease', outcomes: [true] }])
  expect(await page.evaluate(async date => {
    const path = '/src/api/s3Settings.ts'
    return (await import(/* @vite-ignore */ path)).getS3EntryStatus(date, '5', '')
  }, date)).toEqual({ status: 'synced' })
  exists = false
  expect(await page.evaluate(async date => {
    const path = '/src/api/s3Settings.ts'
    const api = await import(/* @vite-ignore */ path)
    const candidates = await api.listS3RestoreCandidates()
    return [candidates, await api.restoreS3Entry(date), await api.restoreS3Entry(date)]
  }, date)).toEqual([[date], { ok: true }, { ok: false, error: 'Entry already exists' }])
  expect(restored).toBe(text)
  exists = false
  const requestsBeforeLegacyRetry = lingerRequests.length
  await page.evaluate(async date => {
    const path = '/src/api/s3Settings.ts'
    const api = await import(/* @vite-ignore */ path)
    await api.retryS3EntrySync(date, true)
    await api.retryS3EntrySync(date, true, '')
    await api.retryS3EntrySync(date, true, '  ')
  }, date)
  expect(lingerRequests).toHaveLength(requestsBeforeLegacyRetry)
  expect(objects.get(meta.name)).toBe(text)
  await page.evaluate(async date => {
    const path = '/src/api/s3Settings.ts'
    const api = await import(/* @vite-ignore */ path)
    await api.retryS3EntrySync(date, true, 'different-file-id')
    await api.continueS3Backfill({ done: 0, total: 1, failed: [] })
  }, date)
  expect(objects.get(meta.name)).toBe(text)
  expect(reports.at(-1)).toEqual({ id: 'lease', outcomes: [false] })
  await page.evaluate(async ({ date, id }) => {
    const path = '/src/api/s3Settings.ts'
    await (await import(/* @vite-ignore */ path)).retryS3EntrySync(date, true, id)
  }, { date, id: meta.id })
  expect(objects.size).toBe(0)
  expect(lingerRequests.join('')).not.toMatch(/private-diary-sentinel|temporary-(ak|secret|st)/)
})

test('editor retries share the active upload and a busy reservation can be retried', async ({ page }) => {
  await installMockOAuthCredentials(page)
  let reservations = 0
  await page.route('**/api/s3/entry-resync', route => {
    reservations++
    return reservations === 1
      ? route.fulfill({ status: 409, json: { error: 'Another browser is syncing' } })
      : route.fulfill({ json: { disabled: true } })
  })
  await page.goto('/tests/entryEditorHarness.html')
  const busy = await page.evaluate(async () => {
    const path = '/src/api/s3Settings.ts'
    const api = await import(/* @vite-ignore */ path)
    const date = '2026-12-11'
    const results = await Promise.allSettled([
      api.retryS3EntrySync(date, false, 'file-id'),
      api.retryS3EntrySync(date),
    ])
    return results.map(result => result.status === 'rejected' && result.reason instanceof api.S3TransferBusyError)
  })
  expect(busy).toEqual([true, true])
  expect(reservations).toBe(1)
  await page.evaluate(async () => {
    const path = '/src/api/s3Settings.ts'
    await (await import(/* @vite-ignore */ path)).retryS3EntrySync('2026-12-11')
  })
  expect(reservations).toBe(2)
})
