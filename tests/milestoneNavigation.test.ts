import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'

const currentDate = '2026-01-01'
const milestoneDate = '2020-05-10'

test.beforeEach(async ({ context }) => {
  await installMockOAuthCredentials(context)
  await context.addInitScript(() => {
    localStorage.setItem('linger_language', 'en')
    localStorage.setItem('linger_autosave', 'false')
  })
  await context.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
  await context.route('/api/drive/entries', route => route.fulfill({
    json: {
      files: [
        { id: `${currentDate}-file`, name: `diary-${currentDate}.txt`, version: '1' },
        { id: `${milestoneDate}-file`, name: `diary-${milestoneDate}.txt`, version: '1' },
      ],
    },
  }))
  await context.route('/api/drive/milestones', route => route.fulfill({
    json: [
      { id: 'birthday', label: 'Birthday', date: milestoneDate },
    ],
  }))
  await mockGoogleDrive(context, { read: id => id === `${milestoneDate}-file` ? 'Milestone entry' : 'Current entry' })
  await context.route('/api/drive/entry/**', route => {
    const date = new URL(route.request().url()).pathname.split('/').pop()
    return route.fulfill({
      json: {
        meta: { id: `${date}-file`, name: `diary-${date}.txt`, version: '1' },
      },
    })
  })
})

test('a confirmed milestone appears in another tab through the shared encrypted cache', async ({ page, context }) => {
  let saved = false
  await context.route('/api/drive/milestones', route => {
    if (route.request().method() === 'PUT') {
      saved = true
      return route.fulfill({ json: { id: 'milestones-file', version: '2' } })
    }
    if (saved) return route.fulfill({ status: 503, json: { error: 'Drive reread unavailable' } })
    return route.fallback()
  })
  const second = await context.newPage()
  for (const tab of [page, second]) {
    await tab.goto(`${baseUrl}/#${currentDate}`)
    await expect(tab.getByRole('button', { name: `Open Birthday entry for ${milestoneDate}` })).toBeVisible()
  }

  await page.getByRole('button', { name: 'More options' }).click()
  await page.getByText('Add as Milestone').click()
  const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
  await dialog.getByLabel('Name (e.g. Birthday)').fill('New Year')
  await dialog.getByRole('button', { name: 'Add' }).click()

  await expect(second.getByRole('button', { name: `Open New Year entry for ${currentDate}` })).toBeVisible()
  expect(saved).toBe(true)
})

test('clicking a milestone badge opens its entry', async ({ page }) => {
  await page.goto(`${baseUrl}/#${currentDate}`)
  await expect(page.locator('.editor-textarea')).toHaveValue('Current entry')

  await page.getByRole('button', { name: `Open Birthday entry for ${milestoneDate}` }).click()

  await expect(page).toHaveURL(new RegExp(`#${milestoneDate}$`))
  await expect.poll(() => page.locator('.editor-textarea').count()).toBe(1)
  await expect(page.locator('.editor-textarea')).toHaveValue('Milestone entry')
})

test('milestone navigation uses the unsaved-changes guard', async ({ page }) => {
  await page.goto(`${baseUrl}/#${currentDate}`)
  const editor = page.locator('.editor-textarea')
  await expect(editor).toHaveValue('Current entry')
  await editor.fill('Unsaved current entry')

  await page.getByRole('button', { name: `Open Birthday entry for ${milestoneDate}` }).click()

  await expect(page).toHaveURL(new RegExp(`#${currentDate}$`))
  const banner = page.locator('.unsaved-nav-banner')
  await expect(banner).toBeVisible()
  await banner.getByRole('button', { name: 'Discard' }).click()

  await expect(page).toHaveURL(new RegExp(`#${milestoneDate}$`))
  await expect.poll(() => page.locator('.editor-textarea').count()).toBe(1)
  await expect(page.locator('.editor-textarea')).toHaveValue('Milestone entry')
})
