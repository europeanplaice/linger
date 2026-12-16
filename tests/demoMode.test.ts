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
    await page.getByRole('button', { name: 'Discard and reset' }).click()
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

  test('mobile offers related entries or looking back and hides the prompt during writing', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.clock.setFixedTime(new Date(2026, 11, 12, 12))
    await page.goto(`${baseUrl}/ja/?demo=1`)
    const memory = page.locator('.editor-mobile-memory')
    await expect(memory).toHaveText('関連する日記')
    await memory.click()
    const preview = page.locator('.related-preview-dialog')
    await expect(preview).toBeVisible()
    await expect(preview.locator('.related-preview-content')).toBeVisible()
    const choices = preview.locator('.related-preview-choices button')
    await choices.last().click()
    await expect(choices.last()).toHaveAttribute('aria-pressed', 'true')
    await preview.getByRole('button', { name: '閉じる' }).click()
    await page.getByRole('button', { name: '次の日', exact: true }).click()
    const editor = page.locator('textarea.editor-textarea')
    await expect(editor).toHaveValue('')
    await expect(memory).toContainText('ふりかえり')
    await expect(memory).toContainText('1年前の今日')
    await memory.click()
    const journey = page.locator('.recollection-dialog')
    await expect(journey).toBeVisible()
    await journey.getByRole('button', { name: '閉じる' }).click()
    await expect(journey).toHaveCount(0)
    await editor.focus()
    await expect(editor).toBeFocused()
    await expect(memory).toBeHidden()
    await editor.blur()
    await expect(memory).toBeVisible()
  })

  test('copies edited days including the open unsaved text before leaving on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async (text: string) => { document.body.dataset.copied = text },
      } })
    })
    await page.goto(`${baseUrl}/ja/?demo=1`)
    const editor = page.locator('textarea.editor-textarea')
    await editor.fill('最初の編集')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.getByText('デモ内に一時保存')).toBeVisible()
    await page.getByRole('button', { name: '前の日', exact: true }).click()
    await expect(editor).toHaveValue(/川沿い/)
    await editor.fill('書きかけ')
    await page.getByRole('button', { name: '終了', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '編集した日記をコピー（2件）' }).click()
    await expect(dialog).toContainText('クリップボードにコピーしました')
    await expect(page.locator('body')).toHaveAttribute('data-copied', /^\d{4}-\d{2}-\d{2}\n書きかけ\n\n\d{4}-\d{2}-\d{2}\n最初の編集$/)
    await page.keyboard.press('Escape')
    await expect(editor).toHaveValue('書きかけ')
    await page.getByRole('button', { name: '終了', exact: true }).click()
    await dialog.getByRole('button', { name: '破棄して終了' }).click()
    await expect(page.getByRole('region', { name: 'デモモード' })).toHaveCount(0)
  })

  test('ignores impossible dates on load and hash change, and accepts leap days', async ({ page }) => {
    await page.goto(`${baseUrl}/ja/?demo=1#2026-02-31`)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue(/朝のコーヒーを淹れた/)
    const search = page.getByRole('searchbox')
    await search.fill('ログイン')
    await expect(page.locator('.search-result-header')).toHaveText('1件')
    await search.fill('川沿い')
    await expect(page.locator('.search-result-header')).toHaveText('4件')
    await page.evaluate(() => { location.hash = '2024-02-29' })
    await expect(page.locator('.entry-date-text').last()).toContainText('2月29日')
    await page.evaluate(() => { location.hash = '2025-02-29' })
    await page.waitForLoadState('domcontentloaded')
    await expect(page.locator('.entry-date-text').last()).toContainText('2月29日')
  })

  test('supports direct ?demo=1 entry and Japanese demo entry from /ja/', async ({ page }) => {
    await page.goto(`${baseUrl}?demo=1`)
    await expect(page.getByRole('region', { name: 'Demo mode' })).toBeVisible()
    await expect(page.locator('textarea')).toHaveValue(/Poured a cup of coffee by the window/)

    await page.goto(`${baseUrl}/ja/`)
    await page.getByRole('button', { name: '保存せずにデモを試す' }).click()
    await expect(page.getByRole('region', { name: 'デモモード' })).toBeVisible()
    await expect(page.locator('textarea')).toHaveValue(/朝のコーヒーを淹れた/)
  })
})
