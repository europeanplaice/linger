import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'

test('question mark types in input fields and opens shortcuts outside them', async ({ page }) => {
  await installMockOAuthCredentials(page)
  await page.addInitScript(() => localStorage.setItem('linger_autosave', 'false'))
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await page.route('/api/drive/entry', route => route.fulfill({ json: { fileId: null } }))
  await mockGoogleDrive(page, { entries: [] })
  await page.goto(baseUrl)

  const editor = page.locator('textarea.editor-textarea')
  const search = page.getByRole('searchbox')
  const shortcuts = page.getByRole('dialog', { name: 'Keyboard shortcuts' })

  await editor.press('?')
  await expect(editor).toHaveValue('?')
  await expect(shortcuts).toBeHidden()

  await search.press('?')
  await expect(search).toHaveValue('?')
  await expect(shortcuts).toBeHidden()

  await search.blur()
  await page.keyboard.press('?')
  await expect(shortcuts).toBeVisible()
})
