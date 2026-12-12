import { expect, test } from '@playwright/test'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'

test('browser transfers diary text directly between Drive and S3, including restore', async ({ page }) => {
  const date = '2026-12-11'
  const folderId = 'example-folder-123'
  const meta = { id: 'example-file-123', name: `diary-${date}.txt`, version: '5', mimeType: 'text/plain', parents: [folderId] }
  const config = { enabled: true, roleArn: 'arn:aws:iam::123456789012:role/linger', bucket: 'example-diary', region: 'us-east-1' }
  const text = '秘密の日記\nprivate-diary-sentinel'
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,HEAD,PUT,DELETE,PATCH', 'access-control-expose-headers': 'Location,ETag,x-amz-meta-linger-version,x-amz-meta-linger-file-id' }
  const probe = (key: string) => key.startsWith('_linger_connection_test_')
  const objects = new Map<string, string>()
  const reports: unknown[] = []
  const lingerRequests: string[] = []
  let exists = true
  let restored = ''
  let bodyReads = 0
  let auditMode = false
  const repairs: unknown[] = []
  const versionId = 'opaque+/=&'
  const previous = 'earlier-private-sentinel'
  const prepared: unknown[] = []
  await installMockOAuthCredentials(page)
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    lingerRequests.push(JSON.stringify([req.url(), req.headers(), req.postData()]))
    if (path.startsWith('/api/s3/')) expect(req.headers()['x-linger-google-id-token']).toBeUndefined()
    if (path === '/api/drive/folders') return route.fulfill({ json: { folderId } })
    if (path === '/api/drive/entry') return route.fulfill({ json: { fileId: exists ? meta.id : null } })
    if (path === '/api/drive/upload') {
      expect(req.headers().authorization).toBeUndefined()
      expect(req.postData()).not.toContain(date)
      return route.fulfill({ json: { status: 'ok', lease: crypto.randomUUID() } })
    }
    if (path === '/api/s3/resync') {
      repairs.push(req.postDataJSON())
      return route.fulfill({ json: { ok: true } })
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
    if (url.pathname.endsWith('/generateIds')) return route.fulfill({ headers: cors, json: { ids: [meta.id] } })
    if (url.searchParams.has('uploadType')) {
      prepared.push({ method: req.method(), path: url.pathname })
      return route.fulfill({ headers: { ...cors, Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=test' } })
    }
    if (req.method() === 'PUT') {
      restored = req.postData()!
      exists = true
      return route.fulfill({ headers: cors, json: meta })
    }
    if (url.searchParams.has('alt')) bodyReads++
    if (url.searchParams.has('alt')) return route.fulfill({ headers: cors, body: text })
    if (url.pathname.endsWith(folderId)) return route.fulfill({ headers: cors, json: { id: folderId, mimeType: 'application/vnd.google-apps.folder' } })
    if (auditMode && url.pathname.endsWith('/files')) {
      const files = ['01.md', '02.txt', '03.txt', '04.md', '04.txt'].map(name => ({
        id: name, name: 'diary-2026-01-' + name, version: '3',
      }))
      return route.fulfill({ headers: cors, json: { files } })
    }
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
    if (auditMode && req.method() === 'HEAD') {
      if (key.endsWith('01.txt')) return route.fulfill({ status: 404, headers: cors })
      return route.fulfill({ headers: { ...cors, etag: '"abc"', 'x-amz-meta-linger-version': '2',
        'x-amz-meta-linger-file-id': key.endsWith('02.txt') ? '02.txt' : 'another-file' } })
    }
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
    const params = new URL(req.url()).searchParams
    if (params.has('versions')) {
      expect(params.get('prefix')).toBe('diary-')
      const more = params.has('key-marker')
      if (more) {
        expect(params.get('key-marker')).toBe(meta.name)
        expect(params.get('version-id-marker')).toBe('marker+/=')
      }
      const item = more ? 'Version' : 'DeleteMarker'
      return route.fulfill({ headers: cors, body: `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
        <IsTruncated>${!more}</IsTruncated>
        ${more ? '' : `<NextKeyMarker>${meta.name}</NextKeyMarker><NextVersionIdMarker>marker+/=</NextVersionIdMarker>`}
        <${item}><Key>${meta.name}</Key><VersionId>${more ? 'opaque+/=&amp;' : 'marker+/='}</VersionId>
        <IsLatest>${!more}</IsLatest><LastModified>2026-01-02T01:02:03.000Z</LastModified></${item}>
      </ListVersionsResult>` })
    }
    if (params.has('versionId')) {
      expect(params.get('versionId')).toBe(versionId)
      return route.fulfill({ headers: cors, body: previous })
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
  const reads = bodyReads
  expect(await page.evaluate(async config => {
    const path = '/src/api/s3Settings.ts'
    const api = await import(/* @vite-ignore */ path)
    await api.continueS3Backfill({ done: 0, total: 1, failed: [] })
    const check = await api.checkS3Backup(config)
    return [check.synced, check.missing, check.stale]
  }, config)).toEqual([1, [], []])
  auditMode = true
  expect(await page.evaluate(async config => {
    const path = '/src/api/s3Settings.ts'
    const api = await import(/* @vite-ignore */ path)
    const check = await api.checkS3Backup(config)
    await api.repairS3Backup(check)
    return [check.missing, check.stale, check.conflicts, check.onlyS3]
  }, config)).toEqual([['2026-01-01'], ['2026-01-02'], ['2026-01-03', '2026-01-04'], [date]])
  auditMode = false
  expect(repairs).toEqual([{
    dates: ['2026-01-01', '2026-01-02'], expected: { folderId, bucket: config.bucket, region: config.region, roleArn: config.roleArn },
  }])
  expect(bodyReads).toBe(reads)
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
  expect(reports.at(-1)).toEqual({ id: 'lease', outcomes: [false], reasons: ['missing'] })
  await page.evaluate(async ({ date, id }) => {
    const path = '/src/api/s3Settings.ts'
    await (await import(/* @vite-ignore */ path)).retryS3EntrySync(date, true, id)
  }, { date, id: meta.id })
  expect(objects.size).toBe(0)
  expect(await page.evaluate(async config => {
    const path = '/src/api/s3Settings.ts'
    const api = await import(/* @vite-ignore */ path)
    const { scope, days } = await api.loadS3History(config, true)
    const day = days[0]
    const preview = await api.previewS3Version(scope, day, day.versions[0])
    const warning = await api.restoreS3Preview(preview)
    return [day.deleted, day.versions.length, preview.content, warning]
  }, config)).toEqual([true, 1, previous, null])
  expect(restored).toBe(previous)
  expect(prepared.at(-1)).toMatchObject({ method: 'POST' })
  await page.evaluate(async config => {
    const path = '/src/api/s3Settings.ts'
    const api = await import(/* @vite-ignore */ path)
    const { scope, days } = await api.loadS3History(config, true)
    const preview = await api.previewS3Version(scope, days[0], days[0].versions[0])
    const controller = new AbortController()
    controller.abort()
    await api.restoreS3Preview(preview, controller.signal).then(() => { throw new Error('Restored after abort') },
      (e: Error) => { if (e.name !== 'AbortError') throw e })
    await api.restoreS3Preview(preview)
  }, config)
  expect(prepared).toHaveLength(3)
  expect(prepared.at(-1)).toMatchObject({ method: 'PATCH', path: '/upload/drive/v3/files/' + meta.id })
  expect(lingerRequests.join('')).not.toMatch(/earlier-private-sentinel|private-diary-sentinel|temporary-(ak|secret|st)/)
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
