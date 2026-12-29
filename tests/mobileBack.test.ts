import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'

function adjacentDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  const currentMonth = month - 1
  let next = new Date(year, currentMonth, day + 1)
  if (next.getMonth() !== currentMonth) next = new Date(year, currentMonth, day - 1)

  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`
}

test.beforeEach(async ({ page }) => {
  await installMockOAuthCredentials(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => {
    window.localStorage.setItem('linger_language', 'en')
    window.localStorage.setItem('linger_autosave', 'false')
  })
  await page.route('/auth/session', async route => {
    await route.fulfill({ json: { signedIn: true, email: 'person@example.com', googleSub: 'person' } })
  })
  await page.route('/api/drive/folders?current=1', async route => {
    await route.fulfill({ json: { folderId: 'folder-1' } })
  })
  await page.route('/api/drive/entry', async route => {
    await route.fulfill({ json: { fileId: null } })
  })
  await mockGoogleDrive(page, { entries: [] })
})

test('mobile pagehide flushes the latest edit and keeps it visible on pageshow', async ({ page }) => {
  await page.goto(`${baseUrl}/tests/entryEditorHarness.html`)
  await page.evaluate(() => window.editorHarness.render({ date: '2026-05-01', initialContent: '', autoSave: true }))
  await page.locator('textarea.editor-textarea').fill('mobile draft 🌸')
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
  await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls().map(call => call.content))).toContain('mobile draft 🌸')
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await expect(page.locator('textarea.editor-textarea')).toHaveValue('mobile draft 🌸')
})

test('mobile back closes sidebar instead of leaving the app', async ({ page }) => {
  await page.goto(baseUrl)
  await expect(page.locator('.editor-textarea')).toBeVisible()

  // Set hash to today's date to simulate normal navigation state
  const today = new Date()
  const todayHash = `#${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  await page.evaluate((hash) => { window.location.hash = hash }, todayHash)
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(todayHash)

  // Open sidebar via menu button
  await page.locator('.btn-menu').click()
  await expect(page.locator('.sidebar')).toHaveClass(/open/)
  await expect(page.locator('.calendar')).toBeVisible()

  // Drawer bottom settings button must remain inside the visual viewport and unoccluded.
  await expect.poll(async () => page.evaluate(() => {
    const btn = document.querySelector('.sidebar-bottom .btn-account.btn-settings')
    if (!(btn instanceof HTMLElement)) return 'missing'
    const rect = btn.getBoundingClientRect()
    const visibleTop = window.visualViewport?.offsetTop ?? 0
    const visibleLeft = window.visualViewport?.offsetLeft ?? 0
    const visibleHeight = window.visualViewport?.height ?? window.innerHeight
    const visibleWidth = window.visualViewport?.width ?? window.innerWidth
    if (rect.width <= 0 || rect.height <= 0) return 'zero-size'
    if (rect.top < visibleTop - 1 || rect.left < visibleLeft - 1 || rect.right > visibleLeft + visibleWidth + 1 || rect.bottom > visibleTop + visibleHeight + 1) {
      return `clipped:${Math.round(rect.top)},${Math.round(rect.bottom)}/${Math.round(visibleTop + visibleHeight)}`
    }
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const hit = document.elementFromPoint(cx, cy)
    if (!hit || !btn.contains(hit)) return `occluded:${hit?.className ?? 'null'}`
    return 'ok'
  })).toBe('ok')

  // Press back button - should close sidebar (standard behavior)
  await page.goBack()
  await expect(page.locator('.sidebar')).not.toHaveClass(/open/)
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(todayHash)

  // Open sidebar again
  await page.locator('.btn-menu').click()
  await expect(page.locator('.sidebar')).toHaveClass(/open/)

  // Press back button again - should close sidebar
  await page.goBack()
  await expect(page.locator('.sidebar')).not.toHaveClass(/open/)
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(todayHash)
})

test('entry date does not open the calendar on mobile or desktop', async ({ page }) => {
  await page.goto(baseUrl)
  await expect(page.locator('.editor-textarea')).toBeVisible()
  await expect(page.locator('.entry-date-text')).toBeVisible()
  await expect(page.locator('.entry-date-button')).toHaveCount(0)

  await page.locator('.editor-header h2').click()
  await expect(page.locator('.sidebar')).not.toHaveClass(/open/)

  await page.setViewportSize({ width: 900, height: 700 })
  await page.locator('.editor-header h2').click()
  await expect(page.locator('.sidebar')).not.toHaveClass(/open/)
})

test('date navigation and save controls fit next to the sidebar on a narrow desktop', async ({ page }) => {
  await page.setViewportSize({ width: 641, height: 844 })
  await page.goto(`${baseUrl}/#2024-09-30`)
  await expect(page.locator('.editor-textarea')).toBeVisible()
  await expect(page.locator('.sidebar')).toBeInViewport({ ratio: 1 })

  const header = page.locator('.editor-header')
  await expect(header.locator('.entry-date-monthday')).toHaveText('September 30')
  await expect(header.locator('.btn-more')).toBeInViewport({ ratio: 1 })
  await expect.poll(() => header.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)

  await page.locator('.editor-textarea').fill('narrow desktop edit')
  const meta = page.locator('.editor-meta')
  await expect(meta.locator('.btn-save')).toBeInViewport({ ratio: 1 })
  await expect.poll(() => meta.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
})

test('mobile date selection confirms before leaving unsaved edits', async ({ page }) => {
  await page.goto(baseUrl)
  await expect(page.locator('textarea.editor-textarea')).toBeVisible()

  const editor = page.locator('textarea.editor-textarea')

  // Set a date hash to simulate normal state
  const today = new Date()
  const currentDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  await page.evaluate((date) => { window.location.hash = '#' + date }, currentDate)
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(`#${currentDate}`)

  await editor.fill('unsaved draft')

  // Open sidebar and select a different date
  await page.locator('.btn-menu').click()
  await expect(page.locator('.calendar')).toBeVisible()

  const nextDate = adjacentDate(currentDate)
  await page.getByRole('button', { name: nextDate }).click()
  await expect(page.locator('.unsaved-nav-banner')).toContainText('Unsaved changes')
  await page.locator('.unsaved-nav-banner').getByRole('button', { name: 'Cancel' }).click()
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(`#${currentDate}`)
  await expect(editor).toHaveValue('unsaved draft')
  await expect(page.locator('.sidebar')).toHaveClass(/open/)

  // Try again and discard changes
  await page.getByRole('button', { name: nextDate }).click()
  await page.locator('.unsaved-nav-banner').getByRole('button', { name: 'Discard' }).click()
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe(`#${nextDate}`)
  await expect(editor).toHaveCount(1)
  await expect(editor).toHaveValue('')
})

test('mobile calendar switches dates immediately while auto-save completes in the background', async ({ page }) => {
  let releaseSave!: () => void
  let markSaveRequested!: () => void
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve })
  const saveRequested = new Promise<void>(resolve => { markSaveRequested = resolve })
  let saveCompleted = false
  await page.route('/api/drive/upload', async route => {
    if (route.request().postDataJSON().action !== 'acquire') return route.fulfill({ json: { status: 'ok' } })
    markSaveRequested()
    await saveGate
    await route.fulfill({ json: { status: 'ok', lease: crypto.randomUUID() } })
    saveCompleted = true
  })

  await page.goto(`${baseUrl}/#2026-05-01`)
  const editor = page.locator('.editor-textarea')
  await expect(editor).toBeVisible()
  await page.evaluate(() => {
    localStorage.setItem('linger_autosave', 'true')
    window.dispatchEvent(new StorageEvent('storage', { key: 'linger_autosave', newValue: 'true' }))
  })

  const navStatus = page.getByRole('status').filter({ hasText: 'Saving changes before switching dates…' })
  try {
    await editor.fill('unsaved draft')
    await page.locator('.btn-menu').click()
    await page.getByRole('button', { name: '2026-05-02', exact: true }).click()

    await expect(page).toHaveURL(/#2026-05-02$/)
    await expect(page.locator('.sidebar')).not.toHaveClass(/open/)
    await expect(navStatus).toHaveCount(0)
    await expect(page.locator('.unsaved-nav-banner')).toHaveCount(0)
    await saveRequested
  } finally {
    releaseSave()
  }

  await expect.poll(() => saveCompleted).toBe(true)
})

test('date navigation replaces the URL hash without adding browser back history', async ({ page }) => {
  await page.goto('about:blank')
  await page.goto(`${baseUrl}/#2026-05-01`)
  const editor = page.locator('.editor-textarea')
  await expect(editor).toBeVisible()

  await page.getByRole('button', { name: 'Next day' }).click()
  await expect(page).toHaveURL(/#2026-05-02$/)
  const historyLengthAfterFirstNav = await page.evaluate(() => window.history.length)

  await page.getByRole('button', { name: 'Next day' }).click()
  await expect(page).toHaveURL(/#2026-05-03$/)
  expect(await page.evaluate(() => window.history.length)).toBe(historyLengthAfterFirstNav)

  // Selecting a date from the mobile sidebar also leaves no extra sidebar history entry.
  await page.locator('.btn-menu').click()
  await expect(page.locator('.sidebar')).toHaveClass(/open/)
  await page.getByRole('button', { name: '2026-05-04', exact: true }).click()
  await expect(page.locator('.sidebar')).not.toHaveClass(/open/)
  await expect(page).toHaveURL(/#2026-05-04$/)

  // First mobile back triggers the exit-guard prompt instead of leaving immediately.
  await page.goBack()
  await expect(page).toHaveURL(/#2026-05-04$/)
  await expect(page.locator('.exit-guard-banner')).toContainText('Press back again to leave Linger.')

  // Pressing back again within the confirmation window leaves the app.
  await page.goBack()
  await expect(page).toHaveURL('about:blank')
})

test('mobile edge-swipe guard blocks margin defaultPrevented, shows unsaved warning on back, and reserves edge swipes for OS navigation', async ({ page }) => {
  await page.goto('about:blank')
  await page.goto(`${baseUrl}/#2026-05-02`)
  const editor = page.locator('.editor-textarea')
  await expect(editor).toBeVisible()

  // Touching the outer 16px .editor margin calls preventDefault(), while touching the textarea does not.
  const preventStates = await page.evaluate(() => {
    const marginEl = document.querySelector('.editor')!
    const textareaEl = document.querySelector('.editor-textarea')!
    const dispatch = (el: Element, x: number) => {
      const ev = new Event('touchstart', { bubbles: true, cancelable: true }) as Event & {
        touches: { clientX: number; clientY: number }[]
        changedTouches: { clientX: number; clientY: number }[]
      }
      ev.touches = [{ clientX: x, clientY: 260 }]
      ev.changedTouches = [{ clientX: x, clientY: 260 }]
      el.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    return {
      marginPrevented: dispatch(marginEl, 8),
      textareaPrevented: dispatch(textareaEl, 20),
    }
  })
  expect(preventStates).toEqual({ marginPrevented: true, textareaPrevented: false })

  // Clicking and typing dirty text grants user activation and warns about unsaved changes on first back.
  await editor.click()
  await editor.pressSequentially('unsaved edit')
  await editor.blur()
  await page.goBack()
  await expect(page.locator('.exit-guard-banner')).toContainText('Unsaved changes — press back again to leave.')
  await page.locator('.exit-guard-banner .update-banner-dismiss').click()
  await expect(page.locator('.exit-guard-banner')).toHaveCount(0)

  const swipeRight = (startX: number, moveX: number, endX: number) =>
    editor.evaluate((el, coords) => {
      const dispatch = (type: string, x: number, touches: { clientX: number; clientY: number }[], timeStamp: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
          touches: { clientX: number; clientY: number }[]
          changedTouches: { clientX: number; clientY: number }[]
        }
        ev.touches = touches
        ev.changedTouches = [{ clientX: x, clientY: 260 }]
        Object.defineProperty(ev, 'timeStamp', { value: timeStamp })
        el.dispatchEvent(ev)
      }
      dispatch('touchstart', coords.startX, [{ clientX: coords.startX, clientY: 260 }], 1000)
      dispatch('touchmove', coords.moveX, [{ clientX: coords.moveX, clientY: 260 }], 1080)
      dispatch('touchend', coords.endX, [], 1160)
    }, { startX, moveX, endX })

  // A swipe starting inside the 24px left edge is reserved for OS/browser back and does not navigate days.
  await swipeRight(18, 90, 170)
  await expect(page.locator('.unsaved-nav-banner')).toHaveCount(0)
  await expect(page).toHaveURL(/#2026-05-02$/)

  // A swipe starting past the 24px edge guard still triggers day navigation.
  await swipeRight(40, 120, 200)

  await expect(page.locator('.unsaved-nav-banner')).toBeVisible()
  await page.locator('.unsaved-nav-banner').getByRole('button', { name: 'Discard' }).click()
  await expect(page).toHaveURL(/#2026-05-01$/)
})

test('mobile related entries open after swiping to an unindexed entry and tapping during loading', async ({ page, hasTouch }) => {
  await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
  let releaseNextEntry!: () => void
  let markNextEntryRequested!: () => void
  const nextEntryGate = new Promise<void>(resolve => { releaseNextEntry = resolve })
  const nextEntryRequested = new Promise<void>(resolve => { markNextEntryRequested = resolve })

  await mockGoogleDrive(page, {
    entries: [
      { id: 'f-2026-04-20', name: 'diary-2026-04-20.txt', version: '1', content: 'Lanterns by the river festival night.' },
      { id: 'f-2026-05-01', name: 'diary-2026-05-01.txt', version: '1', content: 'Walked by the river festival lanterns.' },
      { id: 'f-2026-05-02', name: 'diary-2026-05-02.txt', version: '1', content: 'Remembered the river festival lanterns.' },
    ],
  })
  await page.route('https://www.googleapis.com/drive/v3/files/f-2026-05-02?alt=media', async route => {
    markNextEntryRequested()
    await nextEntryGate
    await route.fallback()
  })

  await page.goto(`${baseUrl}/#2026-04-20`)
  const editor = page.locator('textarea.editor-textarea')
  await expect(editor).toHaveValue('Lanterns by the river festival night.')

  await page.evaluate(() => { window.location.hash = '#2026-05-01' })
  await expect(editor).toHaveValue('Walked by the river festival lanterns.')

  const memory = page.locator('.editor-mobile-memory')
  await expect(memory).toHaveText('Related')

  // Swipe left over the editor body to move from 2026-05-01 to 2026-05-02 while 2026-05-02 is still unindexed.
  await editor.evaluate((el) => {
    const dispatch = (type: string, x: number, t: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        touches: { clientX: number; clientY: number }[]
        changedTouches: { clientX: number; clientY: number }[]
      }
      const pt = { clientX: x, clientY: 260 }
      ev.touches = type === 'touchend' ? [] : [pt]
      ev.changedTouches = [pt]
      Object.defineProperty(ev, 'timeStamp', { value: t })
      el.dispatchEvent(ev)
    }
    dispatch('touchstart', 260, 1000)
    dispatch('touchmove', 160, 1080)
    dispatch('touchend', 80, 1160)
  })

  await expect(page).toHaveURL(/#2026-05-02$/)
  await nextEntryRequested

  const preview = page.locator('.related-preview-dialog')
  try {
    const box = (await memory.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    if (hasTouch) await page.touchscreen.tap(x, y)
    else await page.mouse.click(x, y)
    await expect(preview).toBeVisible({ timeout: 1500 })
    await expect(preview.locator('.entry-skeleton')).toBeVisible()
  } finally {
    releaseNextEntry()
  }

  await expect(preview).toBeVisible()
  await expect(preview.locator('.related-preview-content')).toContainText('river')
})

test('mobile Looking Back opens while its content is still loading after a day change', async ({ page, hasTouch }) => {
  await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
  await mockGoogleDrive(page, {
    entries: [{ id: 'f-2025-12-12', name: 'diary-2025-12-12.txt', content: 'A year ago.' }],
  })
  let releaseJourney!: () => void
  const journeyGate = new Promise<void>(resolve => { releaseJourney = resolve })
  await page.route('**/RecollectionJourney.tsx*', async route => {
    await journeyGate
    await route.continue()
  })

  const dialog = page.getByRole('dialog', { name: 'Looking Back' })
  try {
    await page.goto(`${baseUrl}/#2026-05-01`)
    const memory = page.locator('.editor-mobile-memory')
    await expect(memory).toContainText('Looking back')
    await page.getByRole('button', { name: 'Next day' }).click()
    await expect(page).toHaveURL(/#2026-05-02$/)
    await expect(memory).toContainText('Looking back')

    if (hasTouch) await memory.tap()
    else await memory.click()

    await expect(dialog.getByRole('status')).toHaveText('Loading…', { timeout: 1500 })
  } finally {
    releaseJourney()
  }
  await expect(dialog.getByRole('heading', { name: 'On this day' })).toBeVisible()
})

test('mobile opens Looking Back when a tap during navigation lands on an empty entry', async ({ page, hasTouch }) => {
  await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
  await mockGoogleDrive(page, {
    entries: [
      { id: 'f-2025-05-01', name: 'diary-2025-05-01.txt', content: 'Lanterns by the river.' },
      { id: 'f-2026-05-01', name: 'diary-2026-05-01.txt', content: 'Back to the river.' },
      { id: 'f-2026-05-02', name: 'diary-2026-05-02.txt', content: '' },
    ],
  })
  let releaseNextEntry!: () => void
  const nextEntryGate = new Promise<void>(resolve => { releaseNextEntry = resolve })
  await page.route('https://www.googleapis.com/drive/v3/files/f-2026-05-02?alt=media', async route => {
    await nextEntryGate
    await route.fallback()
  })

  try {
    await page.goto(`${baseUrl}/#2026-05-01`)
    const memory = page.locator('.editor-mobile-memory')
    await expect(memory).toHaveText('Related')
    await page.getByRole('button', { name: 'Next day' }).click()
    await expect(page).toHaveURL(/#2026-05-02$/)
    await expect(page.locator('.entry-skeleton')).toBeVisible()

    if (hasTouch) await memory.tap()
    else await memory.click()
    await expect(page.locator('.related-preview-dialog .entry-skeleton')).toBeVisible()

    releaseNextEntry()
    await expect(page.locator('.recollection-dialog')).toBeVisible()
  } finally {
    releaseNextEntry()
  }
})

test.describe('mobile controls that move during a tap', () => {
  test.use({ hasTouch: true })
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium touch start and end events')
  })

  test('opens Related with one tap when the Looking Back hint disappears under the finger', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
    await mockGoogleDrive(page, {
      entries: [
        { id: 'f-2025-12-12', name: 'diary-2025-12-12.txt', content: 'A year ago.' },
        { id: 'f-2025-05-02', name: 'diary-2025-05-02.txt', content: 'Lanterns by the river.' },
        { id: 'f-2026-05-02', name: 'diary-2026-05-02.txt', content: 'Back to the river.' },
      ],
    })
    let releaseEntry!: () => void
    const entryGate = new Promise<void>(resolve => { releaseEntry = resolve })
    await page.route('https://www.googleapis.com/drive/v3/files/f-2026-05-02?alt=media', async route => {
      await entryGate
      await route.fallback()
    })

    try {
      await page.goto(`${baseUrl}/#2026-05-01`)
      const hint = page.locator('.editor-mobile-memory span')
      await expect(hint).toHaveText('1 year ago today')
      await page.getByRole('button', { name: 'Next day' }).tap()
      await expect(page).toHaveURL(/#2026-05-02$/)
      const box = (await hint.boundingBox())!
      const point = { x: Math.round(box.x + 5), y: Math.round(box.y + box.height / 2) }
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })

      releaseEntry()
      await expect(page.getByRole('button', { name: 'Related entries' })).toBeVisible()
      expect(await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('.editor-mobile-memory')), point)).toBe(false)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })

      await expect(page.locator('.related-preview-content')).toHaveText('Lanterns by the river.')
    } finally {
      releaseEntry()
    }
  })

  test('opens today with one tap when the footer moves the Today button under the finger', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
    await mockGoogleDrive(page, {
      entries: [{ id: 'f-2026-05-02', name: 'diary-2026-05-02.txt', content: 'Back to the river.' }],
    })
    await page.goto(`${baseUrl}/#2026-12-12`)
    await page.getByRole('button', { name: 'Previous day' }).tap()
    await expect(page).toHaveURL(/#2026-12-11$/)
    const today = page.locator('.btn-today-fab')
    await expect(today).toHaveCSS('transform', 'none')
    const box = (await today.boundingBox())!
    const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await page.locator('.editor-footer').evaluate(el => { el.style.minHeight = '100px' })
    await expect.poll(async () => (await today.boundingBox())!.y).toBeLessThan(box.y - 55)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })

    await expect(page).toHaveURL(/#2026-12-12$/)
  })
})
