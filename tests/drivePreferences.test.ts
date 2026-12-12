import { expect, test, type Page } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'

function sharedDrive(overlap = false) {
  let settings: Record<string, string> | undefined
  const file = { id: 'settings-1', name: 'settings.json' }
  let writer: string | undefined
  let reservedId: string | undefined
  let creates = 0
  let collisions = 0
  let unblock!: () => void
  const secondAttempt = new Promise<void>(resolve => { unblock = resolve })

  async function openDiary(device: Page) {
    await installMockOAuthCredentials(device)
    await device.route('/auth/session', route => route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } }))
    await device.route('/auth/refresh', route => route.fulfill({ json: { accessToken: 'renewed', idToken: 'renewed-id', expiresAt: Date.now() + 3600000 } }))
    await device.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
    await device.route('/api/drive/preferences', async route => {
      const { action, operationId, fileId } = route.request().postDataJSON()
      expect(route.request().headers().authorization).toBeUndefined()
      if (action === 'acquire') {
        if (writer) {
          collisions++
          unblock()
          return route.fulfill({ status: 409, json: { status: 'busy' } })
        }
        writer = operationId
        if (overlap) await secondAttempt
      } else {
        expect(operationId).toBe(writer)
        if (action === 'reserve') reservedId = fileId
        if (action === 'release') writer = undefined
      }
      return route.fulfill({ json: { status: 'ok', reservedId } })
    })
    await mockGoogleDrive(device, {
      entries: [],
      generatedFileId: file.id,
      preferences: () => settings,
      createFile: body => {
        const parts = body.split('\r\n')
        expect(reservedId).toBe(file.id)
        expect(JSON.parse(parts[3])).toMatchObject({ ...file, parents: ['folder-1'] })
        creates++
        settings = JSON.parse(parts[7])
        return file
      },
      updateFile: (id, body) => {
        expect(id).toBe(file.id)
        settings = JSON.parse(body)
        return file
      },
    })
    await device.goto(baseUrl)
    await expect(device.locator('.sidebar-empty-hint')).toBeVisible()
  }
  return { openDiary, settings: () => settings, creates: () => creates, collisions: () => collisions }
}

test('syncs display preferences between independent browsers without syncing autosave', async ({ page, browser }) => {
  const drive = sharedDrive()
  await page.addInitScript(() => localStorage.setItem('linger_autosave', 'true'))
  await drive.openDiary(page)
  await page.locator('.btn-settings').click()
  await page.getByRole('button', { name: 'Sage', exact: true }).click()
  await page.getByRole('button', { name: 'Serif', exact: true }).click()
  await expect.poll(drive.settings).toMatchObject({ accent: 'sage', font: 'serif' })
  expect(drive.settings()).not.toHaveProperty('autoSave')

  const other = await browser.newPage()
  try {
    await drive.openDiary(other)
    await expect(other.locator('html')).toHaveAttribute('data-accent', 'sage')
    await expect(other.locator('html')).toHaveAttribute('data-font', 'serif')
    expect(await other.evaluate(() => localStorage.getItem('linger_autosave'))).not.toBe('true')
    await other.keyboard.press('Control+Shift+f')
    await expect.poll(drive.settings).toMatchObject({ accent: 'sage', font: 'sans' })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.locator('html')).toHaveAttribute('data-font', 'sans')
  } finally {
    await other.close()
  }
})

test('overlapping first saves create one file with both devices’ edits', async ({ page, browser }) => {
  const drive = sharedDrive(true)
  const other = await browser.newPage()
  try {
    await Promise.all([drive.openDiary(page), drive.openDiary(other)])
    await page.locator('.btn-settings').click()
    await page.getByRole('button', { name: 'Sage', exact: true }).click()
    await other.keyboard.press('Control+Shift+f')
    await expect.poll(drive.settings).toMatchObject({ accent: 'sage', font: 'serif' })
    expect(drive.collisions()).toBeGreaterThan(0)
    expect(drive.creates()).toBe(1)
  } finally {
    await other.close()
  }
})

test('offline tabs keep both edits when one closes before reconnection', async ({ page, context }) => {
  const drive = sharedDrive()
  const other = await context.newPage()
  await drive.openDiary(page)
  await drive.openDiary(other)
  await page.locator('.btn-settings').click()
  for (const tab of [page, other]) {
    await tab.evaluate(() => window.dispatchEvent(new Event('offline')))
  }
  await page.getByRole('button', { name: 'Sage', exact: true }).click()
  await other.keyboard.press('Control+Shift+f')
  const pending = () => page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('linger_pending_preferences_')).length)
  await expect.poll(pending).toBe(2)
  await other.close()
  expect(drive.settings()).toBeUndefined()
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(drive.settings).toMatchObject({ accent: 'sage', font: 'serif' })
  await expect.poll(pending).toBe(0)
  await expect(page.locator('html')).toHaveAttribute('data-font', 'serif')
  expect(drive.creates()).toBe(1)
})
