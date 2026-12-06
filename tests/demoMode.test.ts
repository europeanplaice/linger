import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { installMockTurnstile } from './helpers/mockTurnstile'

test.describe('demo mode', () => {
  test.beforeEach(async ({ page }) => {
    await installMockTurnstile(page)
    await page.route('/auth/session', route => route.fulfill({ json: { signedIn: false } }))
    await page.route('/api/drive/**', route => {
      throw new Error(`Unexpected /api/drive request in demo mode: ${route.request().url()}`)
    })
    await page.route('/api/s3/**', route => {
      throw new Error(`Unexpected /api/s3 request in demo mode: ${route.request().url()}`)
    })
  })

  test('lets visitors try the diary without signing in, explore features, reset, and start setup', async ({ page }) => {
    await page.goto(baseUrl)

    const tryDemoButton = page.getByRole('button', { name: 'Try without signing in' })
    await expect(tryDemoButton).toBeVisible()
    await tryDemoButton.click()

    const banner = page.getByRole('region', { name: 'Demo mode' })
    await expect(banner).toBeVisible()
    await expect(banner).toContainText('Sample diary in memory')

    const editor = page.locator('textarea.editor-textarea')
    await expect(editor).toHaveValue(/Poured a cup of coffee by the window/)

    // Calendar dots from the seeded sample entries
    await expect(page.locator('.cal-day.has-entry').first()).toBeVisible()

    // Search sample entries and navigate
    const search = page.getByRole('searchbox', { name: 'Search entries...' })
    await search.fill('coast')
    const resultBtn = page.locator('.search-results button').first()
    await expect(resultBtn).toBeVisible()
    await resultBtn.click()
    await expect(editor).toHaveCount(1)
    await expect(editor).toHaveValue(/Half a year ago today/)

    // Open Looking Back and inspect On this day
    await page.getByRole('button', { name: /Looking back/i }).click()
    const recollectionDialog = page.locator('dialog.recollection-dialog')
    await expect(recollectionDialog).toBeVisible()
    await expect(recollectionDialog).toContainText('On this day')
    await recollectionDialog.getByRole('button', { name: 'Close' }).click()
    await expect(recollectionDialog).toHaveCount(0)

    // Edit & save, then reset back to sample data
    await editor.fill('Demo entry edited in Playwright')
    await page.getByRole('button', { name: 'Save' }).click()
    const resetBtn = banner.getByRole('button', { name: 'Reset' })
    await expect(resetBtn).toBeVisible()
    await resetBtn.click()
    await expect(editor).toHaveCount(1)
    await expect(editor).toHaveValue(/Poured a cup of coffee by the window/)
    await expect(resetBtn).toHaveCount(0)

    // Open Settings and check Demo account section
    await page.locator('.btn-settings').click()
    const settingsDialog = page.locator('dialog.settings-dialog')
    await expect(settingsDialog).toBeVisible()
    await settingsDialog.getByRole('button', { name: /Account/i }).click()
    await expect(settingsDialog).toContainText('You are trying Linger without signing in')
    await settingsDialog.getByRole('button', { name: 'Get started' }).click()

    // Returns to PasskeyGate setup view
    await expect(page.getByRole('heading', { name: 'Start using Linger' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Connect Google Drive' })).toBeVisible()
  })

  test('supports direct ?demo=1 entry and Japanese demo entry from /ja/', async ({ page }) => {
    await page.goto(`${baseUrl}?demo=1`)
    await expect(page.getByRole('region', { name: 'Demo mode' })).toBeVisible()
    await expect(page.locator('textarea')).toHaveValue(/Poured a cup of coffee by the window/)

    await page.goto(`${baseUrl}/ja/`)
    await page.getByRole('button', { name: 'ログインせずに試す' }).click()
    await expect(page.getByRole('region', { name: 'デモモード' })).toBeVisible()
    await expect(page.locator('textarea')).toHaveValue(/朝のコーヒーを淹れた/)
  })
})
