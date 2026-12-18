import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'
import { deferred } from './helpers/deferred'

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('linger_language', 'en')
  })
})

test('valid session skips login screen and shows diary directly', async ({ page }) => {
  await installMockOAuthCredentials(page)
  await page.addInitScript(() => {
    localStorage.setItem('linger_session_user', 'Person@example.com')
    localStorage.setItem('linger_serendipity_seen', JSON.stringify([{ date: '2026-05-01', ts: 1 }]))
  })
  await page.route('/auth/session', async route => {
    await route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } })
  })
  await page.route('/api/drive/folders?current=1', async route => {
    await route.fulfill({ json: { folderId: 'folder-1' } })
  })
  await page.route('/api/drive/entry', async route => {
    await route.fulfill({ json: { fileId: null } })
  })
  await mockGoogleDrive(page, { entries: [] })

  await page.goto(baseUrl)

  await expect(page.locator('.editor-textarea')).toBeVisible()
  await expect(page.locator('.login-screen')).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => localStorage.getItem('linger_session_user'))).toMatch(/^sha256:[0-9a-f]{64}$/)
  expect(await page.evaluate(() => localStorage.getItem('linger_serendipity_seen'))).toBeNull()
})

test('device unlock shows the selected cached entry read-only until the Drive entry arrives', ({ page }) => checkStartupEntry(page))
test('device unlock finds a replacement entry by date when the cached file ID returns 404', ({ page }) => checkStartupEntry(page, 404))
test('device unlock retries the entry after recovering Google credentials from a 401', ({ page }) => checkStartupEntry(page, 401))
test('device unlock restores a local draft when the Drive entry request keeps returning 503', ({ page }) => checkStartupEntry(page, 503))

async function checkStartupEntry(page: Page, failure?: 401 | 404 | 503) {
  const date = '2026-04-30'
  const email = 'startup@example.com'
  const googleSub = 'startup-google-account'
  const cachedContent = 'Previously saved entry'
  const freshContent = 'Latest entry from Drive'
  const draftContent = 'Unsynced local draft'
  const meta = { id: 'startup-file', name: `diary-${date}.txt`, version: '1' }
  const freshMeta = { ...meta, id: failure === 404 ? 'replacement-file' : meta.id, version: '2' }
  const secret = Buffer.alloc(32, 12).toString('base64url')
  let grant: { id: string; userId: string; expiresAt: number; secret: string }
  let reloading = false
  const vaultCheck = deferred<void>()
  const checkedVault = deferred<void>()
  const googleRefresh = deferred<void>()
  const recoveringGoogle = deferred<void>()
  const googleRecovery = deferred<void>()
  let refreshCalls = 0
  const entryList = deferred<void>()
  const entryLookup = deferred<void>()
  const requestedEntry = deferred<void>()

  await installMockOAuthCredentials(page, { seedOnModuleLoad: 1, seedVaultOnModuleLoad: 1 })
  await page.route('/auth/passkey/device-unlock', async route => {
    if (route.request().method() === 'POST') {
      grant = { id: route.request().postDataJSON().id, userId: route.request().headers()['x-linger-vault-user'], expiresAt: Date.now() + 86_400_000, secret }
    }
    await route.fulfill({ json: grant })
  })
  await page.route('/auth/passkey/session', async route => {
    checkedVault.resolve()
    await vaultCheck.promise
    await route.fulfill({ json: { valid: true, googleSub } })
  })
  await page.route('/auth/refresh', async route => {
    const recovering = ++refreshCalls > 1
    await googleRefresh.promise
    if (failure === 401 && recovering) {
      recoveringGoogle.resolve()
      await googleRecovery.promise
    }
    const accessToken = recovering ? 'recovered-access' : 'restored-access'
    await route.fulfill({ json: { accessToken, idToken: 'restored-id', expiresAt: Date.now() + 3600_000 } })
  })
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email, googleSub } }))
  const driveHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  }
  const normalizeMeta = (m: typeof meta) => ({ ...m, mimeType: 'text/plain', parents: ['folder-1'], trashed: false })
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await mockGoogleDrive(page, {
    read: id => {
      const currentMeta = reloading ? freshMeta : meta
      if (id === currentMeta.id) return reloading ? freshContent : cachedContent
    },
  })
  await page.route(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files/, async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: driveHeaders })
    if (url.searchParams.get('alt') === 'media') return route.fallback()
    if (url.pathname === '/drive/v3/files') {
      const q = url.searchParams.get('q') ?? ''
      if (q.includes("name='milestones.json'")) return route.fallback()
      const dateMatch = q.match(/name='diary-(\d{4}-\d{2}-\d{2})\.(?:md|txt)'/)
      if (dateMatch) {
        if (dateMatch[1] !== date) return route.fulfill({ status: 200, headers: driveHeaders, json: { files: [] } })
        if (!reloading) return route.fulfill({ status: 200, headers: driveHeaders, json: { files: [normalizeMeta(meta)] } })
        requestedEntry.resolve()
        await entryLookup.promise
        if (failure === 401 && request.headers().authorization !== 'Bearer recovered-access') {
          return route.fulfill({ status: 401, headers: driveHeaders })
        }
        if (failure === 503) return route.fulfill({ status: 503, headers: { ...driveHeaders, 'Retry-After': '0' } })
        return route.fulfill({ status: 200, headers: driveHeaders, json: { files: [normalizeMeta(freshMeta)] } })
      }
      if (reloading && failure !== undefined) await entryList.promise
      return route.fulfill({ status: 200, headers: driveHeaders, json: { files: [normalizeMeta(reloading ? freshMeta : meta)] } })
    }
    const requestedFileId = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length))
    if (requestedFileId === 'folder-1') return route.fallback()
    if (!reloading) return route.fulfill({ status: 200, headers: driveHeaders, json: normalizeMeta(meta) })
    requestedEntry.resolve()
    await entryLookup.promise
    if (failure === 404 && requestedFileId === meta.id) {
      return route.fulfill({ status: 404, headers: driveHeaders })
    }
    if (failure === 401 && request.headers().authorization !== 'Bearer recovered-access') {
      return route.fulfill({ status: 401, headers: driveHeaders })
    }
    if (failure === 503) return route.fulfill({ status: 503, headers: { ...driveHeaders, 'Retry-After': '0' } })
    return route.fulfill({ status: 200, headers: driveHeaders, json: normalizeMeta(freshMeta) })
  })

  try {
    await page.goto(`${baseUrl}/#${date}`)
    await expect(page.locator('.editor-textarea')).toHaveValue(cachedContent)
    await page.evaluate(async () => {
      const path = '/src/lib/tabSession.ts'
      const { enableTabSession } = await import(/* @vite-ignore */ path)
      await enableTabSession(1)
    })
    await expect.poll(() => page.evaluate(async ({ date, googleSub }) => {
      const cachePath = '/src/lib/secureCache.ts'
      const vaultPath = '/src/lib/passkeyVault.ts'
      const { getVaultUserId } = await import(/* @vite-ignore */ vaultPath)
      const { readStartupCachedEntry } = await import(/* @vite-ignore */ cachePath)
      const userId = getVaultUserId()
      const [matching, different] = await Promise.all([
        readStartupCachedEntry({ userId, googleSub }, date),
        readStartupCachedEntry({ userId, googleSub: 'different-google-account' }, date),
      ])
      return { matching: matching?.content, different }
    }, { date, googleSub })).toEqual({ matching: cachedContent, different: null })

    if (failure === 503) {
      await page.evaluate(async ({ date, email, draftContent, cachedContent, meta }) => {
        const path = '/src/lib/draftStorage.ts'
        const { putDraft } = await import(/* @vite-ignore */ path)
        await putDraft({
          date, owner: email, content: draftContent, baseContent: cachedContent,
          baseFileId: meta.id, baseVersion: meta.version, savedAt: Date.now(), conflicted: true,
        })
      }, { date, email, draftContent, cachedContent, meta })
    }
    reloading = true
    await page.reload()
    await checkedVault.promise
    const preview = page.getByRole('textbox', { name: 'Cached diary entry' })
    await expect(preview).toHaveCount(0)

    vaultCheck.resolve()
    await expect(page.locator('.restoring-app')).toBeVisible()
    await expect(preview).toBeVisible()
    await expect(preview).toHaveValue(cachedContent)
    await expect(preview).not.toBeEditable()

    googleRefresh.resolve()
    await requestedEntry.promise
    await expect(page.locator('.restoring-app')).toHaveCount(0)
    await expect(preview).toBeVisible()
    await expect(preview).toHaveValue(cachedContent)
    await expect(preview).not.toBeEditable()

    entryLookup.resolve()
    if (failure === 401) {
      await recoveringGoogle.promise
      await expect(preview).toHaveValue(cachedContent)
      await expect(preview).not.toBeEditable()
      googleRecovery.resolve()
    }
    await expect(page.locator('.editor-textarea')).toHaveValue(failure === 503 ? draftContent : freshContent)
    await expect(page.locator('.editor-textarea')).toBeEditable()
    await expect(preview).toHaveCount(0)
  } finally {
    vaultCheck.resolve()
    googleRefresh.resolve()
    googleRecovery.resolve()
    entryLookup.resolve()
    entryList.resolve()
  }
}

test('asks the user to close older tabs before upgrading legacy draft storage', async ({ page }) => {
  await installMockOAuthCredentials(page)
  await page.goto(`${baseUrl}/tests/useDiaryHarness.html`)
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('linger_diary_cache', 3)
    req.onupgradeneeded = () => {
      const db = req.result
      db.createObjectStore('entries', { keyPath: 'date' })
      db.createObjectStore('drafts', { keyPath: 'date' })
      db.createObjectStore('accountDrafts', { keyPath: 'key' })
    }
    req.onsuccess = () => { req.result.close(); resolve() }
    req.onerror = () => reject(req.error)
  }))
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await mockGoogleDrive(page, { entries: [] })
  await page.goto(baseUrl)
  await expect(page.getByRole('alert')).toContainText('close every other Linger tab')
  await page.getByRole('button', { name: 'I closed the other tabs' }).click()
  await expect(page.locator('textarea.editor-textarea')).toBeVisible()
})

test('removes legacy remembered keys and requires a passkey on reload', async ({ page }) => {
  await installMockOAuthCredentials(page, { seedOnModuleLoad: 0, seedVaultOnModuleLoad: 0 })
  let vaultChecks = 0
  await page.route('/auth/passkey/session', route => {
    vaultChecks++
    return route.fulfill({ json: { valid: true } })
  })
  await page.route('/auth/refresh', route => route.fulfill({ status: 401, json: { error: 'Google authorization required' } }))
  await page.goto(baseUrl)
  // Seed before the reload's app scripts, so the initial page cannot clear it.
  await page.addInitScript(() => {
    // Playwright also runs init scripts in child frames. Only seed the
    // reload itself, never recreate a legacy value after cleanup.
    if (window !== window.top) return
    sessionStorage.setItem('linger_tab_session_v1', JSON.stringify({
      userId: 'user', key: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))), expiresAt: Date.now() + 3600_000,
      oauth: { accessToken: 'restored-access', idToken: 'restored-id', expiresAt: Date.now() + 1800_000 },
    }))
  })
  await page.reload()
  await expect(page.getByRole('button', { name: 'Sign in with a passkey', exact: true })).toBeVisible()
  expect(vaultChecks).toBe(0)
  expect(await page.evaluate(() => sessionStorage.getItem('linger_tab_session_v1'))).toBeNull()
})

test('a manual draft stays on this device and can be opened from another day after restart', async ({ page }) => {
  await page.route('/api/**', route => route.fulfill({ status: 404, json: {} }))
  await installMockOAuthCredentials(page)
  const email = 'manual@example.com'
  const driveCommands: unknown[] = []
  await page.route('/auth/refresh', route => route.fulfill({ json: { accessToken: 'renewed', idToken: 'renewed-id', expiresAt: Date.now() + 3600000 } }))
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email, googleSub: 'manual' } }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await mockGoogleDrive(page, { entries: [] })
  await page.route('/api/drive/upload', route => {
    driveCommands.push(route.request().postDataJSON())
    return route.fulfill({ status: 400 })
  })
  await page.goto(`${baseUrl}/#2026-05-01`)
  const editor = page.locator('textarea.editor-textarea')
  await editor.fill('Private unsaved edit')
  await expect.poll(() => page.evaluate(async owner => {
    const path = '/src/lib/draftStorage.ts'
    return (await import(/* @vite-ignore */ path)).getDraft('2026-05-01', owner)
  }, email)).toMatchObject({ recoveryOnly: true, content: 'Private unsaved edit' })
  await page.goto('about:blank')
  await page.goto(`${baseUrl}/#2026-05-02`)
  await expect(editor).toHaveValue('')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.locator('.sidebar-status').getByRole('button', { name: '2026-05-01', exact: true }).click()
  await expect(editor).toHaveValue('Private unsaved edit')
  await expect(page.locator('.editor-save-status')).toHaveText('Draft saved (not synced)')
  // The upload endpoint also handles read-only warm-up hints. Reject writes and extra fields.
  for (const command of driveCommands) {
    expect(command).toEqual({ action: 'hint', entryKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) })
  }
})

test('reload requires fresh auth while preserving the cached draft', async ({ page }) => {
  const email = 'cached-reader@example.com'
  const content = 'Previously saved diary content'
  await installMockOAuthCredentials(page, { seedOnModuleLoad: 2 })
  await page.goto(`${baseUrl}/tests/useDiaryHarness.html`)
  const date = await page.evaluate(() => {
    const now = new Date()
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  })
  await page.evaluate(async ({ email, content, date }) => {
    localStorage.setItem('linger_session_user', email)
    window.diaryHarness.setEmail(email)
    await window.diaryHarness.seedIdb([{ owner: email, date, meta: { id: 'cached-file', name: `diary-${date}.txt`, version: '1' }, content: { date, content } }])
    await window.diaryHarness.seedDrafts([{ date, content: 'Unsaved offline draft', baseVersion: '1', baseContent: content, savedAt: Date.now() }])
  }, { email, content, date })

  let releaseDrive!: () => void
  const gate = new Promise<void>(resolve => { releaseDrive = resolve })
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email, googleSub: 'cached-reader' } }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await mockGoogleDrive(page, {
    entries: [{ id: 'cached-file', name: `diary-${date}.txt`, version: '1', content }],
  })
  await page.route(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files/, async route => {
    const url = new URL(route.request().url())
    if (url.pathname !== '/drive/v3/files' && url.searchParams.get('alt') === 'media') return route.fallback()
    if (url.pathname === '/drive/v3/files' || url.searchParams.has('fields')) {
      if (!url.pathname.endsWith('/folder-1')) await gate
    }
    return route.fallback()
  })
  // The first mount has in-memory credentials. Reload creates a fresh module
  // instance with no credentials, so it must request sign-in while retaining
  // the cached diary row in IndexedDB.
  try {
    await page.goto(baseUrl)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('Unsaved offline draft')
    await page.reload()
    await expect(page.locator('.login-screen')).toBeVisible()
    const cachedData = await page.evaluate(async ({ date, email }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('linger_diary_cache')
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const transaction = db.transaction(['entries', 'accountDrafts', 'secureRecords'], 'readonly')
      const [entry, draft, secure] = await Promise.all(['entries', 'accountDrafts', 'secureRecords'].map(store => new Promise<any>((resolve, reject) => {
        const request = store === 'secureRecords' ? transaction.objectStore(store).getAll() : transaction.objectStore(store).get(store === 'entries' ? date : `${email}\u0000${date}`)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })))
      db.close()
      return { entry, draft, secure }
    }, { date, email })
    expect(cachedData.entry).toBeUndefined()
    expect(cachedData.draft).toBeUndefined()
    expect(cachedData.secure.length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(cachedData.secure)).not.toContain('Unsaved offline draft')
    expect(JSON.stringify(cachedData.secure)).not.toContain(content)
  } finally {
    releaseDrive()
  }
})

test('keeps editor header typography stable between skeleton and loaded states', async ({ page }) => {
  await installMockOAuthCredentials(page)
  await page.setViewportSize({ width: 320, height: 700 })

  let releaseEntry!: () => void
  const entryGate = new Promise<void>(resolve => { releaseEntry = resolve })

  await page.route('/auth/session', async route => {
    await route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } })
  })
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await mockGoogleDrive(page, { entries: [] })
  await page.route(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\?q=/, async route => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? ''
    if (q.includes("name='diary-")) await entryGate
    return route.fallback()
  })

  await page.goto(baseUrl)

  // Entry is loading — skeleton shown in the real editor (not the restoring fallback)
  await expect(page.locator('.editor:not(.restoring-editor) .entry-skeleton')).toBeVisible()

  // Sidebar is off-screen on mobile (not forced open during loading)
  await expect.poll(async () => page.locator('.sidebar').evaluate(el => {
    const rect = el.getBoundingClientRect()
    return Math.round(rect.right)
  })).toBeLessThanOrEqual(0)
  await page.evaluate(() => document.fonts.ready)

  const loadingMetrics = await page.locator('.editor-header h2').evaluate(el => {
    const styles = getComputedStyle(el)
    const rect = el.getBoundingClientRect()
    return {
      fontFamily: styles.fontFamily,
      fontSize: styles.fontSize,
      height: rect.height,
      lineHeight: styles.lineHeight,
    }
  })

  releaseEntry()
  await expect(page.locator('textarea.editor-textarea')).toBeVisible()
  // Wait for the skeleton exit animation (180ms) to fully complete before measuring.
  await expect(page.locator('.entry-skeleton')).toHaveCount(0)
  await page.evaluate(() => document.fonts.ready)
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

  const loadedMetrics = await page.locator('.editor-header h2').evaluate(el => {
    const styles = getComputedStyle(el)
    const rect = el.getBoundingClientRect()
    return {
      fontFamily: styles.fontFamily,
      fontSize: styles.fontSize,
      height: rect.height,
      lineHeight: styles.lineHeight,
    }
  })

  expect(loadedMetrics.fontFamily).toBe(loadingMetrics.fontFamily)
  expect(loadedMetrics.fontSize).toBe(loadingMetrics.fontSize)
  expect(loadedMetrics.lineHeight).toBe(loadingMetrics.lineHeight)
  expect(Math.abs(loadedMetrics.height - loadingMetrics.height)).toBeLessThan(1)
})

test('no session shows login screen with sign-in button', async ({ page }) => {
  await installMockOAuthCredentials(page, { seedOnModuleLoad: 0 })
  await page.route('/auth/session', async route => {
    await route.fulfill({ json: { signedIn: false } })
  })

  await page.goto(baseUrl)

  await expect(page.locator('.login-screen')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible()
  await expect(page.locator('.editor-textarea')).toHaveCount(0)
})

test('popup sign-in accepts exact-origin credentials in memory and a reload requires sign-in again', async ({ page }) => {
  await installMockOAuthCredentials(page, { seedOnModuleLoad: 0 })
  const sessionHeaders: Record<string, string>[] = []
  await page.route('/auth/session', async route => {
    const headers = await route.request().allHeaders()
    sessionHeaders.push(headers)
    await route.fulfill({ json: { signedIn: Boolean(headers.authorization && headers['x-linger-google-id-token']), email: 'popup@example.com', googleSub: 'popup-sub' } })
  })
  await page.context().route('**/auth/login**', route => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: `<!doctype html><script>
      window.opener.postMessage({ type: 'linger-oauth-complete', credential: {
        accessToken: 'popup-access-secret', idToken: 'popup-id-secret', expiresAt: Date.now() + 3600000
      } }, window.location.origin);
      window.close();
    </script>`,
  }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await mockGoogleDrive(page, { entries: [] })

  await page.goto(baseUrl)
  await expect(page.locator('.login-screen')).toBeVisible()
  await page.getByRole('button', { name: 'Sign in with Google' }).click()
  await expect(page.locator('.editor-textarea')).toBeVisible()
  expect(sessionHeaders.at(-1)?.authorization).toBe('Bearer popup-access-secret')
  expect(sessionHeaders.at(-1)?.['x-linger-google-id-token']).toBe('popup-id-secret')
  const browserStorage = await page.evaluate(() => JSON.stringify({ local: localStorage, session: sessionStorage }))
  expect(browserStorage).not.toContain('popup-access-secret')
  expect(browserStorage).not.toContain('popup-id-secret')

  await page.reload()
  await expect(page.locator('.login-screen')).toBeVisible()
  expect(sessionHeaders).toHaveLength(1)
})


test('loads the selected entry and shows its content', async ({ page }) => {
  await installMockOAuthCredentials(page)
  await page.addInitScript(() => {
    const RealDate = Date
    const fixedNow = new RealDate('2026-05-01T12:00:00+09:00').getTime()
    class MockDate extends RealDate {
      constructor(...args: []) {
        if (args.length === 0) {
          super(fixedNow)
        } else {
          super(...args)
        }
      }
      static now() { return fixedNow }
    }
    Object.defineProperty(window, 'Date', { configurable: true, value: MockDate })
  })

  const selectedDate = '2026-05-01'
  const olderDate = '2026-04-30'
  const requestLog: string[] = []
  let releaseSelectedEntry!: () => void
  const selectedEntryGate = new Promise<void>(resolve => { releaseSelectedEntry = resolve })

  await page.route('/auth/session', async route => {
    await route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } })
  })

  const driveContent = new Map([
    ['file-selected', 'selected entry content'],
    ['file-older', 'older entry content'],
  ])
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await mockGoogleDrive(page, {
    entries: [
      { id: 'file-selected', shared: true, name: `diary-${selectedDate}.txt`, version: '11' },
      { id: 'file-older', name: `diary-${olderDate}.txt`, version: '10' },
    ],
    read: id => driveContent.get(id),
    lookupEntry: async entryDate => {
      if (entryDate === selectedDate) {
        requestLog.push('selected')
        await selectedEntryGate
        return { id: 'file-selected', shared: true, name: `diary-${selectedDate}.txt`, version: '11' }
      }
      if (entryDate === olderDate) {
        requestLog.push('older')
        return { id: 'file-older', name: `diary-${olderDate}.txt`, version: '10' }
      }
      return null
    },
  })
  await page.route(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/file-selected\?fields=/, async route => {
    requestLog.push('selected')
    await selectedEntryGate
    return route.fallback()
  })
  await page.route(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/file-older\?fields=/, async route => {
    requestLog.push('older')
    return route.fallback()
  })

  await page.goto(baseUrl)

  await expect.poll(() => requestLog).toContain('selected')

  releaseSelectedEntry()
  await expect(page.locator('.editor-textarea')).toHaveValue('selected entry content')
  await expect(page.getByText(/This entry is shared in Google Drive/)).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open in Drive' })).toHaveAttribute('href', 'https://drive.google.com/file/d/file-selected/view')
})
