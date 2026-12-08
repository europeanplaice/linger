import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'
import type { Page } from '@playwright/test'

async function setupSearchApp(page: Page, options: { manyResults?: boolean } = {}) {
  await installMockOAuthCredentials(page)
  await page.addInitScript(() => localStorage.setItem('linger_language', 'en'))
  const metas = options.manyResults
    ? Array.from({ length: 18 }, (_, index) => {
      const day = String(index + 1).padStart(2, '0')
      return { id: `search-entry-${day}`, name: `diary-2026-04-${day}.txt`, version: '1' }
    })
    : [{ id: 'search-entry-01', name: 'diary-2026-04-01.txt', version: '1' }]
  const metaByDate = new Map(metas.map(meta => [meta.name.slice(6, 16), meta]))
  const metaById = new Map(metas.map(meta => [meta.id, meta]))
  await page.route('/api/**', route => route.fulfill({ status: 404, json: {} }))
  await page.route('/api/s3/entry-status', route => route.fulfill({ json: { status: 'disabled' } }))
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
  await page.route('/api/drive/entries', route => route.fulfill({ json: { files: metas, folderId: 'folder-1' } }))
  await page.route('/api/drive/milestones**', route => route.fulfill({ json: { folderId: 'folder-1', fileId: null } }))
  await mockGoogleDrive(page, {
    read: id => metaById.has(id) ? `alpha diary from April ${metaById.get(id)!.name.slice(6, 16)}` : undefined,
    search: () => metas,
  })
  await page.route('/api/drive/entry', route => {
    const requestedDate = (route.request().postDataJSON() as { date?: string } | null)?.date
    const meta = requestedDate ? metaByDate.get(requestedDate) : undefined
    return meta
      ? route.fulfill({ json: { meta } })
      : route.fulfill({ status: 404, json: {} })
  })

  await page.goto(baseUrl)
}

// State/branch coverage lives in tests/unit/searchBar.test.tsx. These cases
// cover native input constraints and the App -> search -> editor connection.
test.describe('SearchBar browser behavior', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${baseUrl}/tests/searchBarHarness.html`)
  })

  test('enforces 500 character limit on input', async ({ page }) => {
    const overLimit = 'a'.repeat(600)
    await page.getByPlaceholder('Search entries...').fill(overLimit)
    const value = await page.getByPlaceholder('Search entries...').inputValue()
    expect(value.length).toBeLessThanOrEqual(500)
  })
})

test('searching in the app and selecting a result keeps the search available', async ({ page }) => {
  await setupSearchApp(page)
  await page.getByRole('searchbox', { name: 'Search entries...' }).fill('alpha')
  await page.getByRole('button', { name: /April 1, 2026.*alpha/ }).click()
  await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
  await expect(page.locator('textarea.editor-textarea')).toHaveValue('alpha diary from April 2026-04-01')
  await expect(page.getByRole('searchbox')).toHaveValue('alpha')
  await expect(page.locator('.search-results')).toContainText('alpha diary')
  await expect(page.getByRole('button', { name: 'Return to search results' })).toBeVisible()
  await page.getByRole('button', { name: 'Return to search results' }).click()
  await expect(page.locator('[data-search-date="2026-04-01"]')).toBeFocused()
})

test('mobile return action reopens the sidebar with the selected search result focused', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setupSearchApp(page, { manyResults: true })
  await page.getByRole('button', { name: 'Open menu' }).click()
  await page.getByRole('searchbox', { name: 'Search entries...' }).fill('alpha')
  const results = page.locator('.search-results')
  await expect(results.locator('li')).toHaveCount(18)
  const { scrollTop, visibleDates } = await results.evaluate(el => {
    el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2)
    const bounds = el.getBoundingClientRect()
    const visibleDates = Array.from(el.querySelectorAll<HTMLButtonElement>('button[data-search-date]'))
      .filter(button => {
        const rect = button.getBoundingClientRect()
        return rect.top >= bounds.top && rect.bottom <= bounds.bottom
      })
      .map(button => button.dataset.searchDate!)
    return { scrollTop: el.scrollTop, visibleDates }
  })
  expect(scrollTop).toBeGreaterThan(0)
  expect(visibleDates.length).toBeGreaterThan(1)

  const firstDate = visibleDates[0]
  const secondDate = visibleDates[1]
  await page.locator(`[data-search-date="${firstDate}"]`).click()
  await expect(page.locator('textarea.editor-textarea').last()).toHaveValue(`alpha diary from April ${firstDate}`)
  await expect(page.getByRole('button', { name: 'Return to search results' })).toBeVisible()
  await page.getByRole('button', { name: 'Return to search results' }).click()
  await expect(page.locator('.sidebar')).toHaveClass(/open/)
  await expect(page.getByRole('searchbox')).toHaveValue('alpha')
  await expect(page.locator('[data-search-date="' + firstDate + '"]')).toBeFocused()
  await expect(results).toHaveJSProperty('scrollTop', scrollTop)
  await page.locator(`[data-search-date="${secondDate}"]`).click()
  await expect(page.locator('textarea.editor-textarea').last()).toHaveValue(`alpha diary from April ${secondDate}`)
})
