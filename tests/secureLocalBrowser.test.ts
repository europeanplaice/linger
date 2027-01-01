import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'

test('imports unattributed milestones only after a user decision and stores them encrypted', async ({ page }) => {
  await installMockOAuthCredentials(page)
  await page.addInitScript(() => {
    localStorage.setItem('linger_language', 'en')
    localStorage.setItem('linger_milestones', JSON.stringify([{ id: 'old', label: 'Private family birthday', date: '2001-05-10' }]))
    localStorage.setItem('linger_milestones_pending', 'true')
  })
  let saves = 0
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await mockGoogleDrive(page, {
    entries: [],
    createFile: () => {
      saves++
      return { id: 'milestones-file', name: 'milestones.json', version: '1' }
    },
  })
  await page.route('/api/drive/milestones', route => route.fulfill({ json: { ok: true } }))
  await page.goto(baseUrl)
  const button = page.getByRole('button', { name: 'Import older milestones' })
  await expect(button).toBeEnabled()
  expect(saves).toBe(0)
  expect(await page.evaluate(() => localStorage.getItem('linger_milestones'))).toContain('Private family birthday')
  await button.click()
  await expect.poll(() => saves).toBe(1)
  await expect.poll(() => page.evaluate(() => localStorage.getItem('linger_milestones'))).toBeNull()
  const persisted = await page.evaluate(async () => {
    const request = indexedDB.open('linger_diary_cache')
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
    const data = await new Promise<unknown[]>((resolve, reject) => {
      const read = db.transaction('secureRecords').objectStore('secureRecords').getAll()
      read.onsuccess = () => resolve(read.result)
      read.onerror = () => reject(read.error)
    })
    db.close()
    return JSON.stringify(data)
  })
  expect(persisted).not.toContain('Private family birthday')
  expect(persisted).not.toContain('2001-05-10')
})

test('requires a user decision before importing older cache, diary copies, and queued edits', async ({ page }) => {
  await installMockOAuthCredentials(page)
  await page.addInitScript(() => localStorage.setItem('linger_language', 'en'))
  await page.goto(`${baseUrl}/tests/useDiaryHarness.html`)
  await page.evaluate(async () => {
    localStorage.setItem('linger_session_user', 'person@example.com')
    localStorage.setItem('linger_local_entry_2020-02-03', 'Private old mirror')
    localStorage.setItem('linger_pending_sync_queue', JSON.stringify([{ id: 'old-save', type: 'SAVE', date: '2020-03-04', content: 'Private old queued edit', timestamp: 123 }]))
    await window.diaryHarness.seedIdb([{ date: '2020-01-02', meta: { id: 'old-file', name: 'old-name', version: '1' }, content: { date: '2020-01-02', content: 'Private old cache' } }])
  })
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await mockGoogleDrive(page, { entries: [] })
  await page.goto(baseUrl)
  await expect(page.locator('textarea.editor-textarea')).toBeVisible()
  const cacheNotice = page.locator('.sidebar-status').filter({ hasText: 'Older cached diary data' })
  const mirrorNotice = page.locator('.sidebar-status').filter({ hasText: 'Older diary copies' })
  const queueNotice = page.locator('.sidebar-status').filter({ hasText: 'Older unsynced changes' })
  await expect(cacheNotice).toBeVisible()
  await expect(mirrorNotice).toBeVisible()
  await expect(queueNotice).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('linger_local_entry_2020-02-03'))).toBe('Private old mirror')
  await cacheNotice.getByRole('button').click()
  await mirrorNotice.getByRole('button').click()
  await queueNotice.getByRole('button').click()
  await expect(cacheNotice).toHaveCount(0)
  await expect(mirrorNotice).toHaveCount(0)
  await expect(queueNotice).toHaveCount(0)
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/draftStorage.ts'
    const drafts = await import(/* @vite-ignore */ path)
    return (await drafts.getDraft('2020-03-04', 'person@example.com'))?.content
  })).toBe('Private old queued edit')
  expect(await page.evaluate(() => localStorage.getItem('linger_local_entry_2020-02-03'))).toBeNull()
  expect(await page.evaluate(() => localStorage.getItem('linger_pending_sync_queue'))).toBeNull()
  const stored = await page.evaluate(async () => {
    const request = indexedDB.open('linger_diary_cache')
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
    const data = await Promise.all(['entries', 'secureRecords'].map(name => new Promise<unknown[]>((resolve, reject) => {
      const read = db.transaction(name).objectStore(name).getAll()
      read.onsuccess = () => resolve(read.result)
      read.onerror = () => reject(read.error)
    })))
    db.close()
    return JSON.stringify(data)
  })
  for (const value of ['Private old cache', 'Private old mirror', 'Private old queued edit']) expect(stored).not.toContain(value)
})

test('shares a vault once between tabs and honors the browser setting without disabling lock notifications', async ({ page, context }) => {
  const url = baseUrl + '/tests/tab-unlock.html'
  await context.route(url, route => route.fulfill({ contentType: 'text/html', body: '<title>Tab unlock</title>' }))
  const checks: string[] = []
  await context.route('**/auth/passkey/session', route => {
    const headers = route.request().headers()
    checks.push(headers['x-linger-vault-user'])
    return route.fulfill({ json: { valid: Boolean(headers['x-linger-vault-key']) } })
  })
  await page.goto(url)
  await page.evaluate(async () => {
    const vaultPath = '/src/lib/passkeyVault.ts'
    const channelPath = '/src/lib/vaultHandoff.ts'
    const vault = await import(/* @vite-ignore */ vaultPath)
    await vault.unlockVaultWithKey('test-user', new Uint8Array(32).fill(7))
    const channel = await import(/* @vite-ignore */ channelPath)
    channel.setHandoffEnabled(true)
    channel.subscribeVaultHandoff({ respondToRequests: true, onLocked: () => { document.title = 'Locked' } })
  })
  const second = await context.newPage()
  await second.goto(url)
  const result = await second.evaluate(async () => {
    const sessionPath = '/src/lib/tabSession.ts'
    const vaultPath = '/src/lib/passkeyVault.ts'
    const vault = await import(/* @vite-ignore */ vaultPath)
    const session = await import(/* @vite-ignore */ sessionPath)
    const status = await session.restoreTabSession()
    return { status, user: vault.getVaultUserId(), canShare: vault.canHandOffVault('test-user') }
  })
  expect(result).toEqual({ status: 'restored', user: 'test-user', canShare: false })
  expect(checks).toEqual(['test-user', 'test-user'])
  await second.evaluate(async () => {
    const channelPath = '/src/lib/vaultHandoff.ts'
    const channel = await import(/* @vite-ignore */ channelPath)
    channel.setHandoffEnabled(false)
    channel.broadcastVaultLock()
  })
  await expect(page).toHaveTitle('Locked')
  await second.reload()
  expect(await second.evaluate(async () => {
    const path = '/src/lib/tabSession.ts'
    return (await import(/* @vite-ignore */ path)).restoreTabSession()
  })).toBe('missing')
  expect(checks).toHaveLength(2)
})
