import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { mockGoogleDrive, mockUploadUrl } from './helpers/mockGoogleDrive'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'

test.describe('sidebar empty state', () => {
  test.beforeEach(async ({ page }) => {
    await installMockOAuthCredentials(page)
    await page.addInitScript(() => {
      window.localStorage.setItem('linger_language', 'en')
    })
  })

  test('shows hint when there are no diary entries', async ({ page }) => {
    await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
    await page.route('/api/drive/entries', route => route.fulfill({ json: { files: [] } }))

    await page.goto(baseUrl)
    await expect(page.locator('.sidebar-empty-hint')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('.sidebar-empty-hint')).toContainText('No entries yet')
  })

  test('does not show hint when there are entries', async ({ page }) => {
    await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
    await page.route('/api/drive/entries', route =>
      route.fulfill({
        json: {
          files: [{ id: 'file-1', name: 'diary-2026-05-01.json', version: '1' }],
        },
      }),
    )

    await page.goto(baseUrl)
    await expect(page.locator('.sidebar-empty-hint')).toHaveCount(0)
  })

  test('hint disappears after the first entry is saved', async ({ page }) => {
    await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))

    let entryExists = false
    await page.route('/api/drive/entries', route =>
      route.fulfill({
        json: {
          files: entryExists
            ? [{ id: 'file-1', name: 'diary-2026-05-15.json', version: '1' }]
            : [],
        },
      }),
    )
    await mockGoogleDrive(page, { save: () => { entryExists = true } })
    await page.route('/api/drive/entry/**', route => route.fulfill({ status: 404 }))
    await page.route('/api/drive/upload/**', route => {
      const { action, operationId } = route.request().postDataJSON()
      return route.fulfill({ json: action === 'prepare'
        ? { uploadUrl: mockUploadUrl(operationId) }
        : { meta: { id: 'file-1', name: 'diary-2026-05-15.json', version: '1' } } })
    })
    await page.route('/api/drive/milestones**', route =>
      route.fulfill({ json: { folderId: 'folder-1', fileId: null } }),
    )

    await page.goto(baseUrl)
    await expect(page.locator('.sidebar-empty-hint')).toBeVisible()

    await page.locator('.editor-textarea').fill('Hello diary')
    await page.locator('.btn-save').click()
    await expect(page.locator('.sidebar-empty-hint')).toHaveCount(0)
  })
})

test.describe('sidebar error state', () => {
  test.beforeEach(async ({ page }) => {
    await installMockOAuthCredentials(page)
    await page.addInitScript(() => {
      window.localStorage.setItem('linger_language', 'en')
    })
    await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
    await page.route('/api/drive/entries', route => route.abort())
    await page.route('/api/drive/milestones**', route => route.fulfill({ json: { folderId: 'folder-1', fileId: null } }))
  })

  test('shows error message when entries fail to load', async ({ page }) => {
    await page.goto(baseUrl)
    const errorEl = page.getByText('Failed to load entries', { exact: false })
    await expect(errorEl).toBeVisible()
    await expect(errorEl).toContainText('Failed to load entries')
  })

  test('does not show empty hint when there is a load error', async ({ page }) => {
    await page.goto(baseUrl)
    await expect(page.locator('.sidebar-status.error')).toBeVisible()
    await expect(page.locator('.sidebar-empty-hint')).toHaveCount(0)
  })
})
