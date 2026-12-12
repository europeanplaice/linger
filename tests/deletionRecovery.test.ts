import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'

test('an interrupted deletion can be retired after an external edit without trashing the newer file', async ({ page }) => {
  await installMockOAuthCredentials(page)
  const date = '2026-05-01'
  const file = { id: 'entry-123456', name: `diary-${date}.txt`, version: '3', content: 'Original text' }
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  const saves: string[] = []
  await mockGoogleDrive(page, { entries: [file], save: (_, content) => saves.push(content) })
  let pending: string | undefined
  let trashAttempts = 0
  await page.route('/api/drive/upload', route => {
    const command = route.request().postDataJSON()
    if (command.action === 'stage') pending = command.pending
    if (command.action === 'finish') pending = undefined
    const lock = command.action === 'acquire' ? { lease: crypto.randomUUID(), pending } : {}
    return route.fulfill({ json: { status: 'ok', ...lock } })
  })
  await page.route('https://www.googleapis.com/drive/v3/files/entry-123456?*', route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    trashAttempts++
    file.version = '4'
    file.content = 'Updated outside Linger'
    return route.abort()
  })
  await page.goto(`${baseUrl}/#${date}`)
  const editor = page.locator('textarea.editor-textarea')
  await expect(editor).toHaveValue('Original text')
  await page.getByRole('button', { name: 'More options' }).click()
  await page.locator('.more-menu-delete').click()
  await page.locator('.delete-modal-input').fill('confirm')
  await page.locator('.delete-modal-actions .btn-delete').click()
  await expect(page.getByText(/Deletion queued/)).toBeVisible()
  const keep = page.getByRole('button', { name: 'Keep the updated entry' })
  await expect(keep).toBeVisible({ timeout: 15_000 })
  expect(pending).toBeTruthy()
  await keep.click()
  await expect(keep).toHaveCount(0)
  await expect(editor).toHaveValue('Updated outside Linger')
  expect(pending).toBeUndefined()
  expect(trashAttempts).toBe(1)
  expect(saves).toEqual([])
})
