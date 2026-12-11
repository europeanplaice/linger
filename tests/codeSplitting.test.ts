import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'

test.describe('code splitting', () => {
  test.beforeEach(async ({ page }) => {
    await installMockOAuthCredentials(page)
    await page.addInitScript(() => {
      window.localStorage.setItem('linger_language', 'en')
    })
    await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
    await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
    await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
    await mockGoogleDrive(page, { entries: [] })
  })

  test('SettingsModal is only fetched after the user opens settings', async ({ page }) => {
    const requested: string[] = []
    page.on('request', req => {
      if (req.url().includes('SettingsModal')) requested.push(req.url())
    })

    await page.goto(baseUrl)
    await expect(page.locator('.sidebar-empty-hint')).toBeVisible()

    expect(requested, 'SettingsModal should not load with the initial page').toEqual([])

    await page.locator('.btn-settings').click()
    await expect(page.locator('.settings-dialog')).toBeVisible()

    expect(requested, 'SettingsModal should load once settings is opened').toHaveLength(1)
  })
})
