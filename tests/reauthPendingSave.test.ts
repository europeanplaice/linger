import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { mockGoogleDrive, mockUploadUrl } from './helpers/mockGoogleDrive'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'

async function setUpExpiredSave(
  page: import('@playwright/test').Page,
  reauthSub: 'google-a' | 'google-b',
  retryStatus: 200 | 503 = 200,
) {
  await page.addInitScript(() => {
    localStorage.clear()
    localStorage.setItem('linger_language', 'en')
  })
  await installMockOAuthCredentials(page, { seedOnModuleLoad: 0 })
  await page.route('/auth/refresh', route => route.fulfill({ status: 401, json: { error: 'Google authorization required' } }))

  let popupCount = 0
  await page.context().route('**/auth/login**', async route => {
    popupCount++
    const isReauth = popupCount > 1
    const sub = isReauth ? reauthSub : 'google-a'
    const html = isReauth
      ? `<script>window.opener.postMessage({type:'reauth-popup-ready'},location.origin)</script>`
      : `<script>window.opener.postMessage({type:'linger-oauth-complete',credential:{accessToken:'token-a',idToken:'${sub}',expiresAt:Date.now()+3600000}},location.origin)</script>`
    await route.fulfill({ contentType: 'text/html', body: html })
  })
  await page.route('/auth/session', async route => {
    const idToken = route.request().headers()['x-linger-google-id-token']
    const googleSub = idToken === 'google-b' ? 'google-b' : 'google-a'
    await route.fulfill({ json: { signedIn: true, email: `${googleSub}@example.com`, googleSub } })
  })
  await page.route('/api/**', route => route.fulfill({ status: 404, body: '{}' }))
  await page.route('/api/s3/entry-status', route => route.fulfill({ json: { status: 'disabled' } }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await mockGoogleDrive(page, { entries: [], save: () => {} })
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await page.route('/api/drive/upload', async route => {
    const { action, operationId } = route.request().postDataJSON()
    if (action === 'complete') {
      return route.fulfill({ json: { meta: { id: 'saved-entry', name: 'diary-entry.txt', version: '2' } } })
    }
    const count = await page.evaluate(() => {
      const next = Number(sessionStorage.getItem('pendingSaveCount') ?? 0) + 1
      sessionStorage.setItem('pendingSaveCount', String(next))
      return next
    })
    if (count === 1) return route.fulfill({ status: 401, body: '{}' })
    if (retryStatus === 503) return route.fulfill({ status: 503, body: '{}' })
    return route.fulfill({ json: { uploadUrl: mockUploadUrl(operationId) } })
  })

  await page.goto(baseUrl)
  await page.getByRole('button', { name: 'Sign in with Google' }).click()
  await expect(page.locator('textarea.editor-textarea')).toBeVisible()
  await page.locator('textarea.editor-textarea').fill('Unsaved draft that must stay with Google A')
  await page.locator('button.btn-save').click()
  const dialog = page.getByRole('dialog', { name: 'Google Drive connection' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Use another account' })).toBeDisabled()
  await expect(dialog.getByText(/Save your unsaved changes/)).toBeVisible()
  await expect(dialog.getByText(/Linger will retry the save/)).toBeVisible()
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('pendingSaveCount'))).toBe('1')
}

test('pending save waits for popup completion, then retries for the same Google sub', async ({ page }) => {
  await setUpExpiredSave(page, 'google-a')

  const popupPromise = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Reconnect Google Drive' }).click()
  const popup = await popupPromise
  await popup.waitForLoadState()
  expect(new URL(popup.url()).searchParams.has('login_hint')).toBe(false)
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('pendingSaveCount'))).toBe('1')

  await popup.evaluate(() => window.opener?.postMessage({
    type: 'linger-oauth-complete',
    credential: { accessToken: 'token-a-reauth', idToken: 'google-a', expiresAt: Date.now() + 3600000 },
  }, location.origin))
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('pendingSaveCount'))).toBe('2')
  await expect(page.getByText('Saved to Google Drive.', { exact: true })).toBeVisible()
  await expect(page.locator('textarea.editor-textarea')).toHaveValue('Unsaved draft that must stay with Google A')
})

test('shows that the local draft remains when the save fails after reconnection', async ({ page }) => {
  await setUpExpiredSave(page, 'google-a', 503)
  const popupPromise = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Reconnect Google Drive' }).click()
  const popup = await popupPromise
  await popup.waitForLoadState()
  await popup.evaluate(() => window.opener?.postMessage({
    type: 'linger-oauth-complete',
    credential: { accessToken: 'token-a-reauth', idToken: 'google-a', expiresAt: Date.now() + 3600000 },
  }, location.origin))
  await expect(page.getByText('Could not save to Google Drive. Your draft is still on this device.')).toBeVisible()
  await expect(page.locator('textarea.editor-textarea')).toHaveValue('Unsaved draft that must stay with Google A')
})

test('pending save is not retried when reauth returns a different Google sub', async ({ page }) => {
  await setUpExpiredSave(page, 'google-b')

  const popupPromise = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Reconnect Google Drive' }).click()
  const popup = await popupPromise
  await popup.waitForLoadState()
  await popup.evaluate(() => window.opener?.postMessage({
    type: 'linger-oauth-complete',
    credential: { accessToken: 'token-b', idToken: 'google-b', expiresAt: Date.now() + 3600000 },
  }, location.origin))

  await expect(page.getByRole('alert')).toContainText('Google returned a different account')
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('pendingSaveCount'))).toBe('1')
  await expect(page.locator('textarea.editor-textarea')).toHaveValue('Unsaved draft that must stay with Google A')
})
