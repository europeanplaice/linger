import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'

const currentDate = '2026-01-01'
const birthdayStart = '2020-05-10'
const occurrenceDate = '2026-05-10'

test.beforeEach(async ({ context }) => {
  await installMockOAuthCredentials(context)
  await context.addInitScript(() => {
    localStorage.setItem('linger_language', 'en')
    localStorage.setItem('linger_autosave', 'false')
  })
  await context.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
  await context.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await context.route('/api/drive/milestones', route => route.fulfill({ json: { ok: true } }))
  await mockGoogleDrive(context, {
    entries: [
      { id: `${currentDate}-file`, name: `diary-${currentDate}.txt`, version: '1', content: 'Current entry' },
      { id: `${occurrenceDate}-file`, name: `diary-${occurrenceDate}.txt`, version: '1', content: 'Milestone entry' },
    ],
    milestones: [{ id: 'birthday', label: 'Birthday', date: birthdayStart }],
  })
  await context.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
})

test('a confirmed milestone appears in another tab through the shared encrypted cache', async ({ page, context }) => {
  let saved = false
  let milestonesList = [{ id: 'birthday', label: 'Birthday', date: birthdayStart }]
  await mockGoogleDrive(context, {
    entries: [
      { id: `${currentDate}-file`, name: `diary-${currentDate}.txt`, version: '1', content: 'Current entry' },
      { id: `${occurrenceDate}-file`, name: `diary-${occurrenceDate}.txt`, version: '1', content: 'Milestone entry' },
    ],
    milestones: () => milestonesList,
    updateFile: (_fileId, body) => {
      saved = true
      milestonesList = JSON.parse(body)
      return { id: 'milestones-file-1', name: 'milestones.json', version: '2' }
    },
  })
  await context.route('https://www.googleapis.com/drive/v3/files/milestones-file-1?alt=media', route => {
    if (saved) return route.fulfill({ status: 503, json: { error: 'Drive reread unavailable' } })
    return route.fallback()
  })
  await context.route('/api/drive/milestones', route => route.fulfill({ json: { ok: true } }))
  const second = await context.newPage()
  for (const tab of [page, second]) {
    await tab.goto(`${baseUrl}/#${currentDate}`)
    await expect(tab.getByRole('button', { name: `Open Birthday entry for ${occurrenceDate}` })).toBeVisible()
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
  const editor = page.locator('textarea.editor-textarea')
  await expect(editor).toHaveValue('Current entry')

  await page.getByRole('button', { name: `Open Birthday entry for ${occurrenceDate}` }).click()

  await expect(page).toHaveURL(new RegExp(`#${occurrenceDate}$`))
  await expect(editor).toHaveCount(1)
  await expect(editor).toHaveValue('Milestone entry')
})

test('milestone navigation uses the unsaved-changes guard', async ({ page }) => {
  await page.goto(`${baseUrl}/#${currentDate}`)
  const editor = page.locator('textarea.editor-textarea')
  await expect(editor).toHaveValue('Current entry')
  await editor.fill('Unsaved current entry')

  await page.getByRole('button', { name: `Open Birthday entry for ${occurrenceDate}` }).click()

  await expect(page).toHaveURL(new RegExp(`#${currentDate}$`))
  const banner = page.locator('.unsaved-nav-banner')
  await expect(banner).toBeVisible()
  await banner.getByRole('button', { name: 'Discard' }).click()

  await expect(page).toHaveURL(new RegExp(`#${occurrenceDate}$`))
  await expect(editor).toHaveCount(1)
  await expect(editor).toHaveValue('Milestone entry')
})
