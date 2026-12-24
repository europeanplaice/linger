import { expect, test } from '@playwright/test'
import { baseUrl } from './baseUrl'

test('warns when an encrypted recovery draft cannot be written', async ({ page }) => {
  await page.addInitScript(() => {
    const original = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'secureRecords' && !sessionStorage.getItem('storage-restored')) throw new DOMException('Storage full', 'QuotaExceededError')
      return original.apply(this, args)
    }
  })
  await loadHarness(page)
  await renderEditor(page, { token: 'test', autoSave: false })
  await page.locator('textarea.editor-textarea').fill('unsaved private text')
  await expect(page.getByRole('alert')).toContainText('Could not update the local recovery draft')
  await page.evaluate(() => window.editorHarness.setOnline(false))
  await expect(page.locator('.editor-save-status')).toHaveText('Encrypted draft not saved')
  await expect(page.locator('textarea.editor-textarea')).toHaveValue('unsaved private text')
  await page.getByRole('alert').getByRole('button', { name: 'Retry' }).evaluate(button => {
    button.addEventListener('pointerdown', () => {
      sessionStorage.setItem('storage-restored', '1')
    }, { once: true })
  })
  await page.getByRole('alert').getByRole('button', { name: 'Retry' }).click()
  await expect(page.locator('.editor-save-status')).toHaveText('Saved on device only · Drive save is manual')
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(0)
})

test('does not treat drafts encrypted by a lost passkey account as absent', async ({ page }) => {
  await loadHarness(page)
  await page.evaluate(async () => {
    const vaultPath = '/src/lib/passkeyVault.ts'
    const accountPath = '/src/lib/accountSession.ts'
    const draftsPath = '/src/lib/draftStorage.ts'
    const vault = await import(/* @vite-ignore */ vaultPath)
    const account = await import(/* @vite-ignore */ accountPath)
    const drafts = await import(/* @vite-ignore */ draftsPath)
    vault.unlockVaultWithKey('old-vault', new Uint8Array(32).fill(55))
    account.setActiveAccount('email:test@example.com', false, 'test@example.com')
    await drafts.putDraft({ owner: 'test@example.com', date: '2026-05-01', content: 'old private draft', baseVersion: null, baseContent: null, savedAt: Date.now() })
    window.editorHarness.render({ date: '2026-05-01', initialContent: '', token: 'tok', autoSave: false })
  })
  await expect(page.getByRole('alert')).toContainText('different Linger passkey account')
  await expect(page.locator('textarea.editor-textarea')).toHaveCount(0)
  const stored = await page.evaluate(async () => {
    const req = indexedDB.open('linger_diary_cache')
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      const all = db.transaction('secureRecords').objectStore('secureRecords').getAll()
      all.onsuccess = () => resolve(all.result)
      all.onerror = () => reject(all.error)
    })
    db.close()
    return JSON.stringify(rows)
  })
  expect(stored).not.toContain('old private draft')
  expect(JSON.parse(stored)).toHaveLength(1)
})

async function loadHarness(page: import('@playwright/test').Page) {
  // Isolate badge polling from AWS. s3Browser.test.ts exercises real client I/O.
  await page.route('**/src/api/s3Settings.ts*', route => route.fulfill({
    contentType: 'application/javascript',
    body: `
      async function fixture(path, data) {
        const response = await fetch('/fixtures/s3/' + path, { method: 'POST', body: JSON.stringify(data) })
        if (!response.ok) throw new Error('Fixture failed')
        return response.json()
      }
      export class S3TransferBusyError extends Error {}
      export const rememberSavedEntryForS3 = () => {}
      export const hasSyncedS3EntryStatus = () => false
      export const prefetchS3EntryStatuses = async () => {}
      export const getS3EntryStatus = (date, version, since) => fixture('entry-status', { date, version, since })
      export const retryS3EntrySync = date => fixture('entry-resync', { date })
    `,
  }))
  await page.goto(`${baseUrl}/tests/entryEditorHarness.html`)
}

async function renderEditor(
  page: import('@playwright/test').Page,
  opts: {
    date?: string
    initialContent?: string
    version?: string | null
    saveReject?: 'conflict' | 'error' | 'abort'
    getContentReject?: 'tokenExpired' | 'error'
    relatedDates?: string[]
    deleteReject?: 'error'
    pendingNavDate?: string | null
    token?: string | null
    autoSave?: boolean
    knownDates?: string[]
    diaryListLoaded?: boolean
    milestones?: import('../src/types').Milestone[]
    enableMilestoneAdd?: boolean
    s3BackupEnabled?: boolean | null
  } = {},
) {
  const date = opts.date ?? '2026-05-01'
  const initialContent = opts.initialContent ?? ''
  const version = opts.version ?? null
  const getContentReject = opts.getContentReject
  const deleteReject = opts.deleteReject
  await page.evaluate(
    ({ date, initialContent, version, saveReject, getContentReject, deleteReject, pendingNavDate, token, autoSave, knownDates, diaryListLoaded, milestones, enableMilestoneAdd, relatedDates, s3BackupEnabled }) => {
      window.editorHarness.render({ date, initialContent, version, saveReject, getContentReject, deleteReject, pendingNavDate, token, autoSave, knownDates, diaryListLoaded, milestones, enableMilestoneAdd, relatedDates, s3BackupEnabled })
    },
    { date, initialContent, version, saveReject: opts.saveReject, getContentReject, deleteReject, pendingNavDate: opts.pendingNavDate, token: opts.token, autoSave: opts.autoSave, knownDates: opts.knownDates, diaryListLoaded: opts.diaryListLoaded, milestones: opts.milestones, enableMilestoneAdd: opts.enableMilestoneAdd, relatedDates: opts.relatedDates, s3BackupEnabled: opts.s3BackupEnabled },
  )
  // Wait for textarea to be visible (loading done)
  await page.waitForSelector('textarea.editor-textarea')
}


test('sibling tab on the same date is read-only until it takes over editing', async ({ context }) => {
  const first = await context.newPage()
  const second = await context.newPage()
  const isReadOnly = (page: import('@playwright/test').Page) => page.evaluate(
    () => (document.querySelector('textarea.editor-textarea') as HTMLTextAreaElement | null)?.readOnly,
  )
  await loadHarness(first)
  await loadHarness(second)
  await first.evaluate(() => window.editorHarness.setOnline(true))
  await second.evaluate(() => window.editorHarness.setOnline(true))
  const opts = { token: 'test', date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false }
  await renderEditor(first, opts)
  await expect.poll(() => isReadOnly(first)).toBe(false)
  await first.locator('textarea.editor-textarea').fill('holder edit')
  await expect(first.locator('button.btn-save')).toBeVisible()
  await first.getByRole('button', { name: 'More options' }).click()
  await expect(first.locator('.more-menu-discard')).toBeVisible()
  await first.keyboard.press('Escape')

  await renderEditor(second, opts)
  await expect.poll(() => isReadOnly(second)).toBe(true)
  await expect(second.getByRole('button', { name: 'Take over editing' })).toBeVisible()

  await second.getByRole('button', { name: 'Take over editing' }).click()
  await expect.poll(() => isReadOnly(second)).toBe(false)
  await expect.poll(() => isReadOnly(first)).toBe(true)
  // The blocked tab drops its dirty state and hides mutating controls.
  await expect.poll(() => first.evaluate(() => window.editorHarness.dirtyChanges().at(-1))).toBe(false)
  await expect(first.locator('button.btn-discard')).toHaveCount(0)
  await expect(first.locator('button.btn-save')).toHaveCount(0)
  await first.getByRole('button', { name: 'More options' }).click()
  await expect(first.locator('.more-menu-discard')).toHaveCount(0)
  await expect(first.locator('.more-menu-delete')).toBeDisabled()
  await first.keyboard.press('Escape')

  // The previous owner's flushed draft is reloaded by the taking tab.
  await expect(second.locator('textarea.editor-textarea')).toHaveValue('holder edit')

  await second.locator('textarea.editor-textarea').fill('takeover edit')
  await expect(second.locator('textarea.editor-textarea')).toHaveValue('takeover edit')
  await expect(first.getByRole('button', { name: 'Take over editing' })).toBeVisible()
})

test('takeover flushes an in-flight online save to the local draft before handing over', async ({ context }) => {
  const first = await context.newPage()
  const second = await context.newPage()
  const isReadOnly = (page: import('@playwright/test').Page) => page.evaluate(
    () => (document.querySelector('textarea.editor-textarea') as HTMLTextAreaElement | null)?.readOnly,
  )
  await loadHarness(first)
  await loadHarness(second)
  await first.evaluate(() => window.editorHarness.setOnline(true))
  await second.evaluate(() => window.editorHarness.setOnline(true))

  const opts = { token: 'test', date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false }
  await renderEditor(first, opts)
  await expect.poll(() => isReadOnly(first)).toBe(false)
  await first.evaluate(() => window.editorHarness.blockSave())
  await first.locator('textarea.editor-textarea').fill('in-flight save edit')
  await first.locator('button.btn-save').click()

  await renderEditor(second, opts)
  await expect.poll(() => isReadOnly(second)).toBe(true)
  await second.getByRole('button', { name: 'Take over editing' }).click()
  await expect.poll(() => isReadOnly(second)).toBe(false)
  await expect(second.locator('textarea.editor-textarea')).toHaveValue('in-flight save edit')
  await first.evaluate(() => window.editorHarness.unblockSave())
})

test('rapid date switches do not leave the editor stuck in checking read-only state', async ({ page }) => {
  await loadHarness(page)
  await renderEditor(page, { token: 'test', date: '2026-05-01', initialContent: 'day 1', version: '1' })
  await page.evaluate(() => {
    window.editorHarness.setContentForDate('2026-05-02', 'day 2', '1')
    window.editorHarness.setContentForDate('2026-05-03', 'day 3', '1')
    window.editorHarness.setDate('2026-05-02')
    window.editorHarness.setDate('2026-05-03')
  })
  await expect(page.locator('textarea.editor-textarea')).toHaveValue('day 3')
  await expect.poll(() => page.evaluate(
    () => (document.querySelector('textarea.editor-textarea') as HTMLTextAreaElement | null)?.readOnly,
  )).toBe(false)
})

test.describe('EntryEditor — date header', () => {
  test('shows an editor placeholder for empty entries', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-02', initialContent: '', version: null })

    await expect(page.locator('textarea.editor-textarea')).toHaveAttribute('placeholder', 'Write your thoughts here...')
  })

  test('shows a softer placeholder for a new empty entry', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-02',
      initialContent: '',
      version: null,
      knownDates: ['2026-05-01'],
      diaryListLoaded: true,
    })

    await expect(page.locator('textarea.editor-textarea')).toHaveAttribute('placeholder', 'What would you like to remember about this day?')
  })

  test('hides the character count until a new empty entry has text', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-02',
      initialContent: '',
      version: null,
      knownDates: ['2026-05-01'],
      diaryListLoaded: true,
    })

    const ideaButton = page.getByRole('button', { name: 'Need an idea?' })
    await expect(page.locator('textarea.editor-textarea')).toBeVisible()
    await expect(ideaButton).toHaveCount(0)
    await expect(page.locator('.editor-footer')).toBeHidden()

    await page.locator('textarea.editor-textarea').fill('Started writing')

    await expect(page.locator('.editor-charcount')).toHaveText('15 chars')
    await expect(ideaButton).toHaveCount(0)
  })

  test('skips the loading skeleton when the fresh entry list says the date has no entry', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({
        date: '2026-05-02',
        getContentDelayMs: 1000,
        knownDates: ['2026-05-01'],
        diaryListLoaded: true,
      })
    })

    await expect(page.locator('.entry-skeleton')).toHaveCount(0)
    await expect(page.locator('textarea.editor-textarea')).toBeVisible()
  })

  test('keeps the loading skeleton when list absence is not from a fresh entry list', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({
        date: '2026-05-02',
        getContentDelayMs: 1000,
        knownDates: ['2026-05-01'],
        diaryListLoaded: false,
      })
    })

    await expect(page.locator('.entry-skeleton')).toBeVisible({ timeout: 200 })
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(0)
  })

  test('opens a known empty date without waiting for Drive and restores its local draft', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await seedDraft(page, { date: '2026-05-02', content: 'local draft', baseVersion: null, baseContent: '', savedAt: Date.now() })
    await page.evaluate(() => {
      window.editorHarness.render({ date: '2026-05-02', token: 'tok', getContentDelayMs: 5000, knownDates: ['2026-05-01'], diaryListLoaded: true })
    })

    await expect(page.locator('textarea.editor-textarea')).toHaveValue('local draft', { timeout: 2000 })
    expect(await page.evaluate(() => window.editorHarness.getContentCalls())).toEqual([])
  })

  test('shows a load error state without the writing placeholder', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({ date: '2026-05-02', getContentReject: 'error' })
    })

    await expect(page.getByText('Failed to load entry.')).toBeVisible()
    await expect(page.getByText('Check your connection, then try loading this entry again.')).toBeVisible()
    await expect(page.locator('.entry-load-error button')).toHaveText('Refresh entry')
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(0)
    await expect(page.getByText('Write your thoughts here...')).toHaveCount(0)
  })

  test('shows the weekday next to the entry date', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: '' })

    const expectedWeekday = await page.evaluate(() =>
      new Date(2026, 4, 1).toLocaleDateString(undefined, { weekday: 'short' })
    )

    await expect(page.locator('.entry-date-text .entry-date-weekday')).toHaveText(expectedWeekday)
  })

  test('marks today in the entry date header', async ({ page }) => {
    await loadHarness(page)
    const today = await page.evaluate(() => {
      const d = new Date()
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    await renderEditor(page, { date: today, initialContent: '' })

    await expect(page.locator('.entry-date-text')).toHaveAttribute('data-today', 'true')
  })

  test('splits the date into year and month-day segments on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2024-12-31', initialContent: '' })

    const weekday = await page.evaluate(() =>
      new Date(2024, 11, 31).toLocaleDateString(undefined, { weekday: 'short' })
    )

    // monthday segment contains only the date — no weekday bleed
    await expect(page.locator('.entry-date-text .entry-date-monthday')).toHaveText('December 31')
    // weekday travels with the year segment for year-last locales
    await expect(page.locator('.entry-date-text .entry-date-year')).toContainText('2024')
    await expect(page.locator('.entry-date-text .entry-date-year')).toContainText(weekday)
    // Full date must be visible (not clipped) even at the narrowest width.
    await expect(page.locator('.entry-date-text .entry-date-monthday')).toBeVisible()
    await expect(page.locator('.entry-date-text .entry-date-year')).toBeVisible()
  })

  test('keeps the full month name on desktop', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2024-09-01', initialContent: '' })

    const weekday = await page.evaluate(() =>
      new Date(2024, 8, 1).toLocaleDateString(undefined, { weekday: 'short' })
    )

    await expect(page.locator('.entry-date-text .entry-date-monthday')).toHaveText('September 1')
    await expect(page.locator('.entry-date-text .entry-date-year')).toContainText('2024')
    await expect(page.locator('.entry-date-text .entry-date-year')).toContainText(weekday)
  })

   test('places mobile save action in the editor meta row alongside save status', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-12-31', initialContent: 'saved content', version: '1', autoSave: false })

    const saveButton = page.locator('.editor-meta button.btn-save')
    const moreButton = page.locator('button.btn-more')
    await expect(saveButton).toHaveCount(0)
    await page.locator('textarea').fill('modified content')
    await expect(saveButton).toBeVisible()
    await expect(moreButton).toBeVisible()

    const metrics = await page.evaluate(() => {
      const header = document.querySelector('.editor-header')?.getBoundingClientRect()
      const meta = document.querySelector('.editor-meta')?.getBoundingClientRect()
      const editor = document.querySelector('.editor')?.getBoundingClientRect()
      const save = document.querySelector('.editor-meta button.btn-save')?.getBoundingClientRect()
      const more = document.querySelector('button.btn-more')?.getBoundingClientRect()
      if (!header || !meta || !editor || !save || !more) throw new Error('missing editor layout')

      return {
        editorHeight: editor.height,
        headerLeft: header.left,
        headerRight: header.right,
        headerBottom: header.bottom,
        metaTop: meta.top,
        metaBottom: meta.bottom,
        saveLeft: save.left,
        saveRight: save.right,
        saveTop: save.top,
        saveBottom: save.bottom,
        moreTop: more.top,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      }
    })

    expect(metrics.editorHeight).toBeLessThanOrEqual(metrics.viewportHeight)
    expect(metrics.headerLeft).toBeGreaterThanOrEqual(0)
    expect(metrics.headerRight).toBeLessThanOrEqual(metrics.viewportWidth)
    expect(metrics.moreTop).toBeLessThan(metrics.headerBottom)
    expect(metrics.saveTop).toBeGreaterThanOrEqual(metrics.metaTop - 1)
    expect(metrics.saveBottom).toBeLessThanOrEqual(metrics.metaBottom + 1)
    expect(metrics.saveLeft).toBeGreaterThanOrEqual(0)
    expect(metrics.saveRight).toBeLessThanOrEqual(metrics.viewportWidth)
  })

  test('inserts local time on mobile and keeps typing in the same entry', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-12-31', initialContent: '' })
    const field = page.locator('textarea.editor-textarea')
    const today = page.locator('.btn-today-fab')
    const clock = page.locator('.btn-timestamp')
    await expect(clock).toBeHidden()
    await field.fill('朝の散歩')
    await expect(today).toBeHidden()
    await page.getByRole('button', { name: 'Insert current time' }).click()
    await expect(field).toBeFocused()
    await page.keyboard.type('Lunch')
    expect(await page.evaluate(() => window.editorHarness.goToTodayCount())).toBe(0)
    await expect(field).toHaveValue(/^朝の散歩\n\d{2}:\d{2} Lunch$/)
    await field.blur()
    await expect(clock).toBeHidden()
    await expect(today).toBeVisible()
  })

  test('moves mobile discard into the more menu so the date keeps room', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-12-31', initialContent: 'saved content', version: '1', autoSave: false })

    await page.locator('textarea.editor-textarea').fill('saved content with edits')
    await page.waitForSelector('button.btn-discard', { state: 'attached' })

    const metrics = await page.evaluate(() => {
      const actions = document.querySelector('.editor-actions')?.getBoundingClientRect()
      const more = document.querySelector('button.btn-more')?.getBoundingClientRect()
      const save = document.querySelector('.editor-meta button.btn-save')
      const discard = document.querySelector('button.btn-discard')
      if (!actions || !more || !save || !discard) throw new Error('missing editor actions')

      return {
        actionsWidth: actions.width,
        moreWidth: more.width,
        saveInMeta: !!save.closest('.editor-meta'),
        discardDisplay: getComputedStyle(discard).display,
      }
    })

    expect(metrics.saveInMeta).toBe(true)
    expect(metrics.discardDisplay).toBe('none')
    expect(metrics.actionsWidth).toBeLessThanOrEqual(metrics.moreWidth)

    await page.locator('button.btn-more').click()
    await expect(page.locator('.more-menu-discard')).toBeVisible()
    await page.locator('.more-menu-discard').click()
    await expect(page.locator('.discard-undo-toast')).toBeVisible()
  })

  test('separates the mobile menu button from date navigation and centers the date cluster', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)

    const measureHeader = () => page.evaluate(() => {
      const header = document.querySelector('.editor-header')
      const menu = document.querySelector('button.btn-menu')
      const dateGroup = document.querySelector('.editor-date-group')
      const navButtons = document.querySelectorAll('.editor-date-group button.btn-day-nav:not(.btn-day-jump)')
      const prev = navButtons[0]
      const next = navButtons[1]
      const more = document.querySelector('button.btn-more')
      if (!header || !menu || !dateGroup || !prev || !next || !more) {
        throw new Error('missing mobile header elements')
      }
      const headerRect = header.getBoundingClientRect()
      const menuRect = menu.getBoundingClientRect()
      const prevRect = prev.getBoundingClientRect()
      const nextRect = next.getBoundingClientRect()
      const moreRect = more.getBoundingClientRect()
      const monthDay = document.querySelector('.entry-date-monthday')
      const monthDayRect = monthDay?.getBoundingClientRect()
      const yearEl = document.querySelector('.entry-date-year')
      const weekdayEl = yearEl?.querySelector('.entry-date-weekday')
      return {
        menuIsDirectChildOfHeader: menu.parentElement === header,
        menuInDateGroup: dateGroup.contains(menu),
        menuWidth: menuRect.width,
        menuHeight: menuRect.height,
        menuLeft: menuRect.left,
        menuRight: menuRect.right,
        prevLeft: prevRect.left,
        prevRight: prevRect.right,
        nextLeft: nextRect.left,
        nextRight: nextRect.right,
        monthDayLeft: monthDayRect?.left ?? null,
        monthDayRight: monthDayRect?.right ?? null,
        yearFontSize: yearEl ? parseFloat(getComputedStyle(yearEl).fontSize) : null,
        weekdayFontSize: weekdayEl ? parseFloat(getComputedStyle(weekdayEl).fontSize) : null,
        moreRight: moreRect.right,
        headerLeft: headerRect.left,
        headerRight: headerRect.right,
        headerScrollWidth: header.scrollWidth,
        headerClientWidth: header.clientWidth,
      }
    })

    await renderEditor(page, { date: '2026-06-06', initialContent: 'saved content', version: '1' })
    await expect(page.locator('button.btn-menu')).toBeVisible()
    await expect(page.locator('button.btn-more')).toBeVisible()

    const typical = await measureHeader()
    expect(typical.menuIsDirectChildOfHeader).toBe(true)
    expect(typical.menuInDateGroup).toBe(false)
    expect(typical.menuWidth).toBeGreaterThanOrEqual(44)
    expect(typical.menuHeight).toBeGreaterThanOrEqual(44)
    expect(typical.prevLeft - typical.menuRight).toBeGreaterThanOrEqual(16)
    const clusterCenter = (typical.prevLeft + typical.nextRight) / 2
    const headerCenter = (typical.headerLeft + typical.headerRight) / 2
    expect(Math.abs(clusterCenter - headerCenter)).toBeLessThanOrEqual(2)
    expect(typical.headerScrollWidth).toBeLessThanOrEqual(typical.headerClientWidth)

    await renderEditor(page, { date: '2024-09-30', initialContent: 'past year content', version: '1' })
    await expect(page.locator('button.btn-menu')).toBeVisible()

    // The date text slides in after navigation; measure only once it has settled.
    await expect.poll(() => page.evaluate(() => {
      const el = document.querySelector('.entry-date-text')
      return el ? getComputedStyle(el).transform : null
    })).toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/)

    const longDate = await measureHeader()
    expect(longDate.prevLeft - longDate.menuRight).toBeGreaterThanOrEqual(16)
    expect(longDate.monthDayLeft).not.toBeNull()
    expect(longDate.monthDayRight).not.toBeNull()
    expect(longDate.monthDayLeft!).toBeGreaterThanOrEqual(longDate.prevRight)
    expect(longDate.monthDayRight!).toBeLessThanOrEqual(longDate.nextLeft)
    const longClusterCenter = (longDate.prevLeft + longDate.nextRight) / 2
    const longHeaderCenter = (longDate.headerLeft + longDate.headerRight) / 2
    expect(Math.abs(longClusterCenter - longHeaderCenter)).toBeLessThanOrEqual(2)
    expect(longDate.yearFontSize).not.toBeNull()
    expect(longDate.weekdayFontSize).not.toBeNull()
    expect(Math.abs(longDate.weekdayFontSize! - longDate.yearFontSize!)).toBeLessThanOrEqual(0.5)
    expect(longDate.menuLeft).toBeGreaterThanOrEqual(0)
    expect(longDate.moreRight).toBeLessThanOrEqual(390)
    expect(longDate.headerScrollWidth).toBeLessThanOrEqual(longDate.headerClientWidth)
  })

  test('adjusts mobile textarea bottom clearance for the visual viewport keyboard inset', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await loadHarness(page)

    await page.evaluate(() => {
      const viewport = new EventTarget() as unknown as VisualViewport
      Object.defineProperties(viewport, {
        height: { configurable: true, writable: true, value: window.innerHeight },
        offsetTop: { configurable: true, writable: true, value: 0 },
      })
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: viewport,
      })
    })

    await renderEditor(page, { date: '2026-12-31', initialContent: 'saved content', version: '1', autoSave: false })
    await page.locator('textarea.editor-textarea').fill('modified content')

    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'height', {
        configurable: true,
        writable: true,
        value: 420,
      })
      window.visualViewport?.dispatchEvent(new Event('resize'))
    })

    await expect.poll(() =>
      page.locator('textarea.editor-textarea').evaluate(textarea => {
        const textareaStyle = getComputedStyle(textarea)
        const keyboardInset = getComputedStyle(document.documentElement)
          .getPropertyValue('--mobile-keyboard-inset-bottom')
          .trim()

        return {
          keyboardInset,
          textareaPaddingBottom: textareaStyle.paddingBottom,
          textareaScrollPaddingBottom: textareaStyle.scrollPaddingBottom,
        }
      })
    ).toEqual({
      keyboardInset: '280px',
      textareaPaddingBottom: '16px',
      textareaScrollPaddingBottom: '16px',
    })
  })

  test('pins mobile visual viewport vars when offsetTop scrolls and clears on zoom or reset', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)

    await page.evaluate(() => {
      const viewport = new EventTarget() as unknown as VisualViewport
      Object.defineProperties(viewport, {
        height: { configurable: true, writable: true, value: window.innerHeight },
        offsetTop: { configurable: true, writable: true, value: 0 },
        scale: { configurable: true, writable: true, value: 1 },
      })
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: viewport,
      })
    })

    await renderEditor(page, { date: '2026-12-31', initialContent: 'saved content', version: '1', autoSave: false })

    // Simulate iOS PWA scrolling visualViewport upward while keyboard is open.
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, writable: true, value: 508 })
      Object.defineProperty(window.visualViewport, 'offsetTop', { configurable: true, writable: true, value: 112 })
      window.visualViewport?.dispatchEvent(new Event('scroll'))
    })

    await expect.poll(() =>
      page.evaluate(() => {
        const root = document.documentElement
        const style = getComputedStyle(root)
        return {
          pinned: root.hasAttribute('data-vv-pinned'),
          keyboardInset: style.getPropertyValue('--mobile-keyboard-inset-bottom').trim(),
          vvHeight: style.getPropertyValue('--mobile-visual-viewport-height').trim(),
          vvOffsetTop: style.getPropertyValue('--mobile-visual-viewport-offset-top').trim(),
        }
      })
    ).toEqual({
      pinned: true,
      keyboardInset: '224px',
      vvHeight: '508px',
      vvOffsetTop: '112px',
    })

    // Pinch-zoom must not pin the app shell.
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'scale', { configurable: true, writable: true, value: 1.5 })
      window.visualViewport?.dispatchEvent(new Event('resize'))
    })

    await expect.poll(() =>
      page.evaluate(() => ({
        pinned: document.documentElement.hasAttribute('data-vv-pinned'),
        vvHeight: getComputedStyle(document.documentElement).getPropertyValue('--mobile-visual-viewport-height').trim(),
        vvOffsetTop: getComputedStyle(document.documentElement).getPropertyValue('--mobile-visual-viewport-offset-top').trim(),
      }))
    ).toEqual({
      pinned: false,
      vvHeight: '',
      vvOffsetTop: '',
    })

    // Resetting offsetTop back to 0 at scale 1 keeps pinned state cleared.
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'scale', { configurable: true, writable: true, value: 1 })
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, writable: true, value: window.innerHeight })
      Object.defineProperty(window.visualViewport, 'offsetTop', { configurable: true, writable: true, value: 0 })
      window.visualViewport?.dispatchEvent(new Event('resize'))
    })

    await expect.poll(() =>
      page.evaluate(() => ({
        pinned: document.documentElement.hasAttribute('data-vv-pinned'),
        keyboardInset: getComputedStyle(document.documentElement).getPropertyValue('--mobile-keyboard-inset-bottom').trim(),
      }))
    ).toEqual({
      pinned: false,
      keyboardInset: '0px',
    })
  })

  test('keeps mobile editing scroll inside the textarea', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 520 })
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-12-31',
      initialContent: Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join('\n'),
      version: '1',
    })

    const metrics = await page.locator('textarea.editor-textarea').evaluate(textarea => {
      const root = document.documentElement
      return {
        documentScrollable: root.scrollHeight > window.innerHeight || document.body.scrollHeight > window.innerHeight,
        textareaScrollable: textarea.scrollHeight > textarea.clientHeight,
        textareaMinHeight: getComputedStyle(textarea).minHeight,
        textareaOverscroll: getComputedStyle(textarea).overscrollBehaviorY,
      }
    })

    expect(metrics).toEqual({
      documentScrollable: false,
      textareaScrollable: true,
      textareaMinHeight: '0px',
      textareaOverscroll: 'contain',
    })
  })

  test('hides editor meta and footer on mobile while textarea is focused unless save action is present', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-12-31',
      initialContent: 'saved content',
      version: '1',
      autoSave: true,
      relatedDates: ['2020-12-30'],
    })

    const meta = page.locator('.editor-meta')
    const footerMeta = page.locator('.editor-footer-meta')
    const related = page.locator('.editor-mobile-memory')
    const textarea = page.locator('textarea.editor-textarea')

    await expect(meta).toBeVisible()
    await expect(footerMeta).toBeVisible()
    await expect(related).toBeVisible()

    const initialHeight = await textarea.evaluate(el => el.getBoundingClientRect().height)

    // Focusing textarea on mobile visually collapses meta and hides footer to expand typing space,
    // while keeping the sr-only aria-live save-status region exposed to assistive tech.
    await textarea.focus()
    await expect(meta).toBeHidden()
    await expect(footerMeta).toBeHidden()
    await expect(related).toBeHidden()
    await expect.poll(() =>
      page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--editor-footer-inset').trim())
    ).toBe('0px')

    const liveRegionInfo = await page.evaluate(() => {
      const time = document.querySelector('.editor-meta-time')
      const sync = document.querySelector('.editor-meta-sync')
      const status = document.querySelector('.editor-save-status')
      if (!time || !sync || !status) return null
      let ancestorHidden = false
      for (let el: HTMLElement | null = status as HTMLElement; el; el = el.parentElement) {
        const style = getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden') {
          ancestorHidden = true
          break
        }
      }
      return {
        timeDisplay: getComputedStyle(time).display,
        syncDisplay: getComputedStyle(sync).display,
        role: status.getAttribute('role'),
        ariaLive: status.getAttribute('aria-live'),
        ancestorHidden,
      }
    })
    expect(liveRegionInfo).toEqual({
      timeDisplay: 'none',
      syncDisplay: 'none',
      role: 'status',
      ariaLive: 'off', // Opening an existing entry is not a save event.
      ancestorHidden: false,
    })

    const focusedHeight = await textarea.evaluate(el => el.getBoundingClientRect().height)
    expect(focusedHeight).toBeGreaterThan(initialHeight)

    const headerBorderBottomWidth = await page.locator('.editor-header').evaluate(el => getComputedStyle(el).borderBottomWidth)
    expect(headerBorderBottomWidth).toBe('1px')

    // Editing reactivates announcements even while mobile metadata is collapsed.
    await textarea.fill('edited content')
    const status = page.locator('.editor-save-status')
    await expect(status).toHaveAttribute('data-phase', 'waiting')
    await expect(status).toHaveAttribute('aria-live', 'polite')
    await textarea.fill('saved content')
    await expect(status).toHaveAttribute('aria-live', 'off')

    // Focusing a readonly textarea does not collapse meta or footer
    await textarea.blur()
    await textarea.evaluate(el => { (el as HTMLTextAreaElement).readOnly = true })
    await textarea.focus()
    await expect(meta).toBeVisible()
    await expect(footerMeta).toBeVisible()
    await expect(related).toBeVisible()
    expect(await page.locator('.editor-header').evaluate(el => getComputedStyle(el).borderBottomWidth)).toBe('0px')
    await textarea.blur()
    await textarea.evaluate(el => { (el as HTMLTextAreaElement).readOnly = false })

    // Blurring restores meta and footer
    await textarea.focus()
    await expect(meta).toBeHidden()
    await textarea.blur()
    await expect(meta).toBeVisible()
    await expect(footerMeta).toBeVisible()
    await expect(related).toBeVisible()

    // On desktop, focusing textarea keeps meta and footer visible
    await page.setViewportSize({ width: 1280, height: 800 })
    await textarea.focus()
    await expect(meta).toBeVisible()
    await expect(footerMeta).toBeVisible()
    await expect(related).toBeHidden()
    await expect(page.locator('.editor-related')).toBeVisible()
  })

  test('keeps editor meta visible on mobile in manual-save mode without vertical layout jump', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-12-31',
      initialContent: 'saved content',
      version: '1',
      autoSave: false,
      relatedDates: ['2020-12-30'],
    })

    const meta = page.locator('.editor-meta')
    const footerMeta = page.locator('.editor-footer-meta')
    const related = page.locator('.editor-mobile-memory')
    const textarea = page.locator('textarea.editor-textarea')

    const initialTop = await textarea.evaluate(el => el.getBoundingClientRect().top)

    await textarea.focus()
    await expect(meta).toBeVisible()
    await expect(footerMeta).toBeHidden()
    await expect(related).toBeHidden()
    expect(await page.locator('.editor-header').evaluate(el => getComputedStyle(el).borderBottomWidth)).toBe('0px')
    const focusedTop = await textarea.evaluate(el => el.getBoundingClientRect().top)
    expect(Math.abs(focusedTop - initialTop)).toBeLessThanOrEqual(1)

    await textarea.fill('edited content')
    await expect(meta).toBeVisible()
    await expect(page.locator('.editor-meta button.btn-save')).toBeVisible()
    const dirtyTop = await textarea.evaluate(el => el.getBoundingClientRect().top)
    expect(Math.abs(dirtyTop - initialTop)).toBeLessThanOrEqual(1)
  })

  test('keeps editor meta visible on mobile when offline or save fails and keeps footer notice visible', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-12-31',
      initialContent: 'saved content',
      version: '1',
      autoSave: true,
      saveReject: 'error',
      relatedDates: ['2020-12-30'],
    })

    const meta = page.locator('.editor-meta')
    const header = page.locator('.editor-header')
    const textarea = page.locator('textarea.editor-textarea')

    // Offline state keeps meta and offline indicator visible while focused
    await page.evaluate(() => window.editorHarness.setOnline(false))
    await textarea.focus()
    await expect(meta).toBeVisible()
    await expect(page.locator('.editor-meta-offline')).toBeVisible()
    expect(await header.evaluate(el => getComputedStyle(el).borderBottomWidth)).toBe('0px')

    // Back online keeps meta pinned while still focused (no mid-focus collapse bounce);
    // blurring and refocusing while clean resets the latch and collapses meta.
    await page.evaluate(() => window.editorHarness.setOnline(true))
    await expect(meta).toBeVisible()
    await textarea.blur()
    await textarea.focus()
    await expect(meta).toBeHidden()

    await textarea.fill('edited content')
    await page.clock.fastForward(2501)
    await expect(page.locator('.editor-save-status--error')).toBeVisible()
    await expect(page.locator('.editor-meta').getByRole('button', { name: 'Retry' })).toBeVisible()
    await expect(meta).toBeVisible()
    expect(await header.evaluate(el => getComputedStyle(el).borderBottomWidth)).toBe('0px')

    // Footer error notice remains visible and retains footer inset while focused
    await page.evaluate(() => window.dispatchEvent(new Event('linger-draft-storage-error')))
    await textarea.focus()
    await expect(page.locator('.editor-footer .editor-notice')).toBeVisible()
    await expect(page.locator('.editor-footer-meta')).toBeHidden()
    await expect(page.locator('.editor-related')).toBeHidden()
    await expect.poll(async () => {
      const val = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--editor-footer-inset').trim())
      return parseFloat(val)
    }).toBeGreaterThan(0)
  })

  test('keeps the native scrollbar and only shows shadows where the entry continues', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 520 })
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'Short entry', autoSave: false })

    const textarea = page.locator('textarea.editor-textarea')
    const readShadows = () => page.locator('.editor-scroll-wrap').evaluate(wrap => [
      getComputedStyle(wrap, '::before').opacity,
      getComputedStyle(wrap, '::after').opacity,
    ])

    await expect.poll(readShadows).toEqual(['0', '0'])

    const longEntry = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join('\n')
    await textarea.fill(longEntry)
    await textarea.evaluate(el => { el.scrollTop = 0 })
    const expectedScrollbarWidth = await page.evaluate(() =>
      window.matchMedia('(hover: hover) and (pointer: fine)').matches ? 'thin' : 'auto',
    )
    await expect(textarea).toHaveCSS('scrollbar-width', expectedScrollbarWidth)
    await expect.poll(readShadows).toEqual(['0', '1'])

    await textarea.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect.poll(readShadows).toEqual(['1', '0'])
  })

  test('keeps the mobile header divider stable when more menu appears after loading', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await loadHarness(page)

    // render() resets getContentBlockedForDate, so block must be set after render.
    // React effects run after the current JS task, so the block is in place before
    // getContent is ever called.
    await page.evaluate(() => {
      window.editorHarness.render({
        date: '2026-12-31',
        initialContent: 'saved content',
        version: '1',
      })
      window.editorHarness.blockGetContent('2026-12-31')
    })
    await page.waitForSelector('.entry-skeleton')

    const loadingHeaderBottom = await page.locator('.editor-header').evaluate(el =>
      el.getBoundingClientRect().bottom
    )

    await page.evaluate(() => window.editorHarness.unblockGetContent())
    await page.waitForSelector('textarea.editor-textarea')
    await expect(page.locator('button.btn-more')).toBeVisible()

    const loadedHeaderBottom = await page.locator('.editor-header').evaluate(el =>
      el.getBoundingClientRect().bottom
    )

    expect(loadedHeaderBottom).toBe(loadingHeaderBottom)
  })

  test('keeps day navigation tap feedback scale-only on coarse pointers', async ({ page }) => {
    await page.addInitScript(() => {
      const nativeMatchMedia = window.matchMedia.bind(window)
      window.matchMedia = (query: string) => {
        if (query.includes('pointer: coarse')) {
          return {
            matches: true,
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          } as MediaQueryList
        }
        return nativeMatchMedia(query)
      }
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    const nextButton = page.getByRole('button', { name: 'Next day' })
    const box = await nextButton.boundingBox()
    expect(box).not.toBeNull()

    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(50)

    const inlineStyle = await nextButton.evaluate(el => el.getAttribute('style') ?? '')
    await page.mouse.up()

    expect(inlineStyle).not.toContain('background')
    expect(inlineStyle).not.toContain('color')
  })
})

test.describe('EntryEditor — auto-save', () => {
  test('auto-save silently waits for a short idle period and reports when saved', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: '' })

    await page.fill('textarea.editor-textarea', 'auto-save content')
    await expect(page.locator('.editor-save-status')).toHaveAttribute('data-phase', 'waiting')
    // Ensure React has registered the auto-save timer after the fill
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)))

    // Advance just past the 2500ms auto-save threshold
    await page.clock.fastForward(2501)
    // Give React time to process the callback
    await page.waitForFunction(() => window.editorHarness.saveCalls().length > 0)

    const saveCalls = await page.evaluate(() => window.editorHarness.saveCalls())
    expect(saveCalls).toHaveLength(1)
    expect(saveCalls[0].content).toBe('auto-save content')
    await expect(page.locator('.editor-save-status')).toHaveText('Saved to Drive')
  })

  test('auto-save does not fire while hasConflict is true (deletion conflict)', async ({ page }) => {
    await page.clock.install()
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', saveReject: 'conflict', autoSave: false })
    await page.evaluate(() => window.editorHarness.setConflictRemote(null, null))

    await page.fill('textarea.editor-textarea', 'edited text')

    // Click save button explicitly to get an EntryConflictError shown in the UI
    await page.locator('button.btn-save').click()
    await page.waitForSelector('.conflict-panel')
    await page.evaluate(() => window.editorHarness.setAutoSave(true))

    await page.evaluate(() => window.editorHarness.clearCalls())

    // Type more content to re-arm the dirty/auto-save timer
    await page.fill('textarea.editor-textarea', 'more edits while conflicted')

    // Advance well past the auto-save threshold
    await page.clock.fastForward(3500)

    // Auto-save should NOT have fired because hasConflict is true
    const saveCalls = await page.evaluate(() => window.editorHarness.saveCalls())
    expect(saveCalls).toHaveLength(0)
  })

  test('waits for explicit confirmation after preparing an overlapping merge', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', saveReject: 'conflict', autoSave: true })

    await page.fill('textarea.editor-textarea', 'local edits')
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)))
    await page.clock.fastForward(2501)

    await expect(page.getByText('This entry was updated on another device.')).toBeVisible()
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('local edits')
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)

    await page.getByRole('button', { name: 'Combine both' }).click()
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('remote content\n\n---\n\nlocal edits')
    await expect(page.locator('.editor-save-status')).toHaveText('Auto-save paused')
    await page.clock.fastForward(3500)
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)

    await page.getByRole('button', { name: 'Save now' }).click()
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(2)
    await expect(page.locator('.editor-save-status')).toHaveText('Saved to Drive')
  })

  test('holds auto-save during IME composition and saves once composition ends', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved', version: '1', autoSave: true })

    const textarea = page.locator('textarea.editor-textarea')
    await textarea.dispatchEvent('compositionstart')
    await textarea.fill('きょうは')
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)))
    await page.clock.fastForward(10000)

    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(0)

    await textarea.fill('今日は')
    await textarea.dispatchEvent('compositionend')
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)))
    await page.clock.fastForward(2501)
    await page.waitForFunction(() => window.editorHarness.saveCalls().length > 0)

    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: '今日は', baseVersion: '1' },
    ])
  })

  test('Ctrl+S saves immediately while auto-save is enabled', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: true })

    await page.fill('textarea.editor-textarea', 'dirty auto-save content')
    await expect(page.locator('.editor-save-status')).toHaveAttribute('data-phase', 'waiting')

    await page.keyboard.press('Control+S')
    await page.waitForFunction(() => window.editorHarness.saveCalls().length > 0)

    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'dirty auto-save content', baseVersion: '1' },
    ])
  })

  test('auto-save shows progress and confirms the Drive save', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: true })

    await page.evaluate(() => window.editorHarness.blockSave())
    await page.fill('textarea.editor-textarea', 'dirty auto-save content')
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)))
    await page.clock.fastForward(2501)

    const save = page.locator('.editor-save-status')
    await expect(save).toHaveAttribute('data-phase', 'saving')
    await expect(save).toBeVisible()
    await expect(save).toHaveText('Saving to Drive…')
    await expect(save.locator('.editor-save-spinner')).toBeVisible()
    await expect(page.locator('.save-progress-bar')).toHaveCount(0)
    await expect(page.getByLabel('Saved to Google Drive')).toHaveCount(0)

    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect(save).toHaveText('Saved to Drive')
    await expect(save).toHaveAttribute('data-phase', 'saved')
    await expect(save).toHaveClass(/sr-only/)
    await expect(save).toHaveAttribute('aria-live', 'polite')
    const driveBadge = page.getByLabel('Saved to Google Drive')
    await expect(driveBadge).toBeVisible()
    await expect(driveBadge).toHaveClass(/editor-meta-badge--just-saved/)
    const label = page.locator('.editor-drive-status')
    await expect(label).toHaveText('Saved to Drive')
    await page.clock.fastForward(2001)
    await expect(label).toHaveCount(0)
    await expect(driveBadge).toBeVisible()
  })

  test('keeps save errors visible while editing and retries the latest content', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'original', version: '1', saveReject: 'error', autoSave: true })
    await page.fill('textarea.editor-textarea', 'first edit')
    await page.clock.fastForward(2501)
    await expect(page.locator('.editor-save-status')).toHaveText('Save failed.')
    await page.fill('textarea.editor-textarea', 'latest edit')
    await expect(page.locator('.editor-save-status')).toHaveText('Save failed.')
    await page.evaluate(() => window.editorHarness.setSaveReject(null))
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect(page.locator('.editor-save-status')).toHaveText('Saved to Drive')
    expect((await page.evaluate(() => window.editorHarness.saveCalls())).at(-1)?.content).toBe('latest edit')
  })
})

test.describe('EntryEditor — offline', () => {
  test('shows the offline badge while disconnected', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1' })

    await expect(page.locator('.editor-meta-offline')).toHaveCount(0)
    await page.evaluate(() => window.editorHarness.setOnline(false))
    await expect(page.locator('.editor-meta-offline')).toBeVisible()
    await page.evaluate(() => window.editorHarness.setOnline(true))
    await expect(page.locator('.editor-meta-offline')).toHaveCount(0)
  })

  test('queues a save made while offline and retries it on reconnect', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false })

    await page.evaluate(() => window.editorHarness.setOnline(false))
    await page.fill('textarea.editor-textarea', 'written while offline')
    await page.locator('button.btn-save').click()

    await expect(page.locator('.editor-save-status')).toHaveText('Waiting to sync')
    await expect(page.locator('.editor-save-status')).toHaveAttribute('data-phase', 'offline')
    await expect(page.locator('.editor-meta-offline')).toHaveCount(0)
    await expect(page.locator('.editor-status-line')).toHaveCount(0)
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(0)

    // Reconnect → the queued edits are saved automatically
    await page.evaluate(() => window.editorHarness.setOnline(true))

    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'written while offline', baseVersion: '1' },
    ])
    await expect(page.locator('.editor-meta-offline')).toHaveCount(0)
    await expect(page.locator('button.btn-save')).toHaveCount(0)
    await expect(page.locator('.editor-save-status')).toHaveClass(/sr-only/)
  })

  test('auto-save while offline pauses Drive calls without flickering and syncs on reconnect', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: true })

    await page.evaluate(() => window.editorHarness.setOnline(false))
    await page.fill('textarea.editor-textarea', 'auto written offline')
    await expect(page.locator('.editor-save-status')).toHaveText('Waiting to sync')

    // Even well past the debounce and retry intervals, no offline save runs.
    await page.clock.fastForward(12_000)
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(0)
    await expect(page.locator('.editor-save-status')).toHaveText('Waiting to sync')

    await page.evaluate(() => window.editorHarness.setOnline(true))
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'auto written offline', baseVersion: '1' },
    ])
    await expect(page.locator('.editor-save-status')).toHaveText('Saved to Drive')
  })

  test('reports local draft pending then confirms the current encrypted draft while Drive auto-sync waits', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', token: 'tok', autoSave: true })

    await page.evaluate(() => window.editorHarness.setOnline(false))
    await page.fill('textarea.editor-textarea', 'current offline text')
    const status = page.locator('.editor-save-status')
    await expect(status).toHaveText('Saving encrypted draft on device…')
    await expect(status).toHaveAttribute('data-phase', 'offline')
    await expect(status).toHaveText('Saved on device only · Drive sync pending')
    await expect.poll(() => getDrafts(page)).toMatchObject([
      { owner: 'test@example.com', date: '2026-05-01', content: 'current offline text' },
    ])
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(0)

    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'next date text', '2')
      window.editorHarness.setDate('2026-05-02')
    })
    await expect(page.locator('textarea.editor-textarea').last()).toHaveValue('next date text')
    await expect(page.locator('.editor-save-status').last()).not.toContainText('Saved on device only')
  })

  test('explains that a successfully saved offline draft still needs a manual Drive save', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', token: 'tok', autoSave: false })

    await page.evaluate(() => window.editorHarness.setOnline(false))
    await page.fill('textarea.editor-textarea', 'manual offline text')
    await expect.poll(() => getDrafts(page)).toMatchObject([
      { owner: 'test@example.com', date: '2026-05-01', content: 'manual offline text' },
    ])
    await expect(page.locator('.editor-save-status')).toHaveText('Saved on device only · Drive save is manual')
    await expect(page.locator('button.btn-save')).toBeVisible()
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(0)
    await page.evaluate(() => window.editorHarness.setOnline(true))
    await page.locator('button.btn-save').click()
    await expect(page.locator('.editor-save-status')).toHaveText('Saved to Drive')
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)
  })

  test('auto-save mode navigates away offline after flushing the local draft without showing the unsaved banner', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', token: 'tok', autoSave: true })

    await page.evaluate(() => window.editorHarness.setOnline(false))
    await page.fill('textarea.editor-textarea', 'offline draft before nav')
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))

    await expect(page.locator('.unsaved-nav-banner')).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(0)
    await expect.poll(() => getDrafts(page)).toMatchObject([
      { owner: 'test@example.com', date: '2026-05-01', content: 'offline draft before nav' },
    ])
  })
})

test.describe('EntryEditor — keyboard save', () => {
  test('Ctrl+S saves dirty content without clicking the save button', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await page.fill('textarea.editor-textarea', 'keyboard saved content')
    await page.keyboard.press('Control+S')

    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'keyboard saved content', baseVersion: '1' },
    ])
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
    await expect(page.locator('button.btn-save')).toHaveCount(0)
  })

  test('Ctrl+S passes the saved text as baseContent', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await page.fill('textarea.editor-textarea', 'keyboard saved content')
    await page.keyboard.press('Control+S')

    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCallsWithBaseContent().length)).toBe(1)
    const [call] = await page.evaluate(() => window.editorHarness.saveCallsWithBaseContent())
    expect(call).toMatchObject({
      date: '2026-05-01',
      content: 'keyboard saved content',
      baseVersion: '1',
      baseContent: 'saved content',
    })
  })
})

test.describe('EntryEditor — toolbar focus retention', () => {
  test('clicking save keeps the textarea focused so the mobile keyboard stays open', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await page.fill('textarea.editor-textarea', 'edited content')
    await expect(page.locator('textarea.editor-textarea')).toBeFocused()

    await page.locator('button.btn-save').click()

    // The save still runs...
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'edited content', baseVersion: '1' },
    ])
    // ...but onPointerDown preventDefault keeps focus on the textarea, so the
    // virtual keyboard never collapses and the toolbar doesn't shift.
    await expect(page.locator('textarea.editor-textarea')).toBeFocused()
  })

  test('tapping a day-nav button does not steal focus from the textarea', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await page.locator('textarea.editor-textarea').focus()
    await expect(page.locator('textarea.editor-textarea')).toBeFocused()

    await page.locator('button.btn-day-nav:not(.btn-day-jump)').first().click()

    await expect(page.locator('textarea.editor-textarea')).toBeFocused()
  })
})

test.describe('EntryEditor — repeated saves', () => {
  test('uses the saved version as the base for the next save of the same entry', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await page.fill('textarea.editor-textarea', 'first edit')
    await page.locator('button.btn-save').click()
    await expect(page.locator('button.btn-save')).toHaveCount(0)
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()

    await page.fill('textarea.editor-textarea', 'second edit')
    await page.locator('button.btn-save').click()
    await expect(page.locator('button.btn-save')).toHaveCount(0)
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()

    const saveCalls = await page.evaluate(() => window.editorHarness.saveCalls())
    expect(saveCalls).toEqual([
      { date: '2026-05-01', content: 'first edit', baseVersion: '1' },
      { date: '2026-05-01', content: 'second edit', baseVersion: '2' },
    ])

    const fullSaveCalls = await page.evaluate(() => window.editorHarness.saveCallsWithBaseContent())
    expect(fullSaveCalls[0]).toMatchObject({
      content: 'first edit',
      baseVersion: '1',
      baseContent: 'saved content',
    })
    expect(fullSaveCalls[1]).toMatchObject({
      content: 'second edit',
      baseVersion: '2',
      baseContent: 'first edit',
    })
  })
})

test.describe('EntryEditor — conflict resolution', () => {
  test('applies choices per overlap and resets the review when a new version arrives', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'A\nB\nC\nD\nE', version: '1', saveReject: 'conflict', autoSave: false })
    await page.evaluate(() => window.editorHarness.setConflictRemote('A\nR\nC\nT\nE', '2'))
    const textarea = page.locator('textarea.editor-textarea')
    await textarea.fill('A\nL\nC\nM\nE\nend')
    await page.locator('button.btn-save').click()
    const parts = page.locator('.conflict-hunk')
    await expect(parts).toHaveCount(2)
    await parts.first().getByText('Use my edits').click()
    await page.evaluate(() => {
      window.editorHarness.setRemoteEntry('A\nR\nC\nnew\nE', '3')
      window.editorHarness.setRefreshSignal(1)
    })
    await expect(page.getByRole('button', { name: 'Load latest' })).toBeDisabled()
    await page.getByRole('button', { name: 'Update comparison' }).click()
    await expect(parts.first().getByText('Keep both')).toHaveAttribute('aria-pressed', 'true')
    await parts.first().getByText('Use my edits').click()
    await parts.last().getByText('Use latest').click()
    await page.getByRole('button', { name: 'Apply choices and edit' }).click()
    await expect(textarea).toHaveValue('A\nL\nC\nnew\nE\nend')
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)
  })

  test('leaves a proposed resolution paused across reload until the user saves', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'base', version: '1', saveReject: 'conflict', autoSave: true, token: 'tok' })
    const textarea = page.locator('textarea.editor-textarea')
    await textarea.fill('my draft')
    await textarea.blur()
    await page.getByRole('button', { name: 'Combine both' }).click()
    await expect.poll(() => getDrafts(page)).toMatchObject([{ reviewPending: true, recoveryOnly: true }])
    await page.reload()
    await page.waitForFunction(() => Boolean(window.editorHarness))
    await renderEditor(page, { initialContent: 'remote content', version: '99', autoSave: true, token: 'tok' })
    await expect(textarea).toHaveValue('remote content\n\n---\n\nmy draft')
    await textarea.focus()
    await textarea.blur()
    await expect(page.locator('.editor-save-status--paused')).toHaveCount(1)
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([])
    await page.getByRole('button', { name: 'Save now' }).click()
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)
  })

  async function restoreConflictFromHistory(page: import('@playwright/test').Page) {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'base', version: '1', saveReject: 'conflict', autoSave: false, token: 'tok' })
    const textarea = page.locator('textarea.editor-textarea')
    await textarea.fill('my draft')
    await page.locator('button.btn-save').click()
    await page.getByRole('button', { name: 'Load latest' }).click()
    await expect(textarea).toHaveValue('remote content')
    await expect.poll(() => getDrafts(page)).toEqual([])
    await page.reload()
    await page.waitForFunction(() => Boolean(window.editorHarness))
    await renderEditor(page, { initialContent: 'remote content', version: '99', autoSave: true, token: 'tok' })
    await expect(textarea).toHaveValue('remote content')
    await expect(page.locator('.conflict-backup')).toHaveCount(0)
    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('button', { name: 'History', exact: true }).click()
    await page.locator('.history-dialog .conflict-backup summary').click()
    await page.locator('.conflict-backup').getByRole('button', { name: 'Restore and compare' }).first().click()
    await expect(textarea).toHaveValue('my draft')
    await expect(page.locator('.history-dialog')).toHaveCount(0)
    await expect(page.locator('.conflict-panel')).toBeVisible()
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([])
  }

  test('keeps backup in History after overwrite without reopening the conflict', async ({ page }) => {
    await restoreConflictFromHistory(page)
    await page.getByRole('button', { name: 'Overwrite' }).click()
    await expect(page.locator('.conflict-panel')).toHaveCount(0)
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
    await expect(page.locator('.conflict-backup')).toHaveCount(0)
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toMatchObject([
      { content: 'my draft', baseVersion: '99', force: false },
    ])
    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('button', { name: 'History', exact: true }).click()
    await page.locator('.conflict-backup summary').click()
    await expect(page.locator('.conflict-backup pre')).toHaveText(['my draft', 'remote content'])
    await page.getByRole('button', { name: 'Delete this backup' }).click()
    await expect(page.locator('.conflict-backup')).toHaveCount(0)
  })

  test('shows a real new conflict if Drive changes after backup comparison', async ({ page }) => {
    await restoreConflictFromHistory(page)
    await page.evaluate(() => {
      window.editorHarness.setConflictRemote('newer edit', '100')
      window.editorHarness.setSaveReject('conflict')
    })
    await page.getByRole('button', { name: 'Overwrite' }).click()
    await expect(page.locator('.conflict-review pre').nth(1)).toContainText('newer edit')
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('my draft')
  })

  test('opens device history even when the Drive file was deleted', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'base', version: '1', saveReject: 'conflict', autoSave: false, token: 'tok' })
    await page.evaluate(() => window.editorHarness.setConflictRemote(null, null))
    await page.fill('textarea.editor-textarea', 'recover me')
    await page.locator('button.btn-save').click()
    await page.getByRole('button', { name: 'Clear local' }).click()
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('')
    await expect.poll(() => getDrafts(page)).toEqual([])
    await page.reload()
    await page.waitForFunction(() => Boolean(window.editorHarness))
    await renderEditor(page, { initialContent: '', version: null, token: 'tok' })
    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('button', { name: 'History', exact: true }).click()
    await page.locator('.conflict-backup summary').click()
    await expect(page.locator('.history-revision-list')).toHaveCount(0)
    await page.getByRole('button', { name: 'Restore and compare' }).click()
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('recover me')
    await expect(page.locator('.conflict-panel')).toBeVisible()
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([])
  })

  test('keeps an encrypted backup across reload and can defer a restored conflict', async ({ page }) => {
    await restoreConflictFromHistory(page)
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))
    await page.getByRole('button', { name: 'Resolve later and switch' }).click()
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    await expect.poll(() => getDrafts(page)).toMatchObject([{ content: 'my draft', conflicted: true }])
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([])
  })

  test('silently auto-merges non-overlapping edits and saves without showing conflict panel', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'Morning walk.', version: '1', saveReject: 'conflict', autoSave: false })
    await page.evaluate(() => window.editorHarness.setConflictRemote('Morning walk.\nAfternoon rain.', '99'))

    await page.fill('textarea.editor-textarea', 'Morning walk.\nEvening coffee.')
    await page.locator('button.btn-save').click()

    await expect(page.locator('.conflict-panel')).toHaveCount(0)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('Morning walk.\nAfternoon rain.\nEvening coffee.')
    await expect(page.getByText('Merged changes from another device')).toBeVisible()
    const saveCalls = await page.evaluate(() => window.editorHarness.saveCalls())
    expect(saveCalls).toEqual([
      { date: '2026-05-01', content: 'Morning walk.\nEvening coffee.', baseVersion: '1' },
      { date: '2026-05-01', content: 'Morning walk.\nAfternoon rain.\nEvening coffee.', baseVersion: '99', force: false },
    ])
  })

  test('shows an overlapping merge proposal and preserves both inputs until resolution', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'local base', version: '1', saveReject: 'conflict', autoSave: false })

    await page.fill('textarea.editor-textarea', 'local edits')
    await page.locator('button.btn-save').click()

    await expect(page.getByText('Proposed merge')).toBeVisible()
    await expect(page.locator('.conflict-comparison pre').last()).toHaveText('remote content\n\n---\n\nlocal edits')
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('local edits')
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)

    await page.getByRole('button', { name: 'Combine both' }).click()
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('remote content\n\n---\n\nlocal edits')
    await page.locator('button.btn-save').click()
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
  })

  test('rebases typing during an in-flight merge before the next save', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'A', version: '1', saveReject: 'conflict', autoSave: false })
    await page.evaluate(() => {
      window.editorHarness.setConflictRemote('A\nremote', '99')
      window.editorHarness.blockSave()
    })
    const textarea = page.locator('textarea.editor-textarea')
    await textarea.fill('A\nlocal')
    await page.locator('button.btn-save').click()
    await textarea.fill('A\nlocal\nnew keystrokes')
    await page.evaluate(() => window.editorHarness.unblockSave())

    await expect(textarea).toHaveValue('A\nremote\nlocal\nnew keystrokes')
    await page.evaluate(() => window.editorHarness.setSaveReject(null))
    await page.locator('button.btn-save').click()
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCallsWithBaseContent())).toMatchObject([
      { content: 'A\nlocal', baseVersion: '1' },
      { content: 'A\nremote\nlocal', baseVersion: '99' },
      { content: 'A\nremote\nlocal\nnew keystrokes', baseContent: 'A\nremote\nlocal', baseVersion: '2' },
    ])
  })

  test('retains typing as a conflicted draft when it overlaps the in-flight merge', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'A\nB\nC', version: '1', saveReject: 'conflict', autoSave: false, token: 'tok' })
    await page.evaluate(() => {
      window.editorHarness.setConflictRemote('A\nB!\nC', '99')
      window.editorHarness.blockSave()
    })
    const textarea = page.locator('textarea.editor-textarea')
    await textarea.fill('A!\nB\nC')
    await page.locator('button.btn-save').click()
    await textarea.fill('A!\nB?\nC')
    await page.evaluate(() => window.editorHarness.unblockSave())

    await expect(page.locator('.conflict-comparison pre').last()).toHaveText('A!\nB!\n\n---\n\nB?\nC')
    await expect(textarea).toHaveValue('A!\nB?\nC')
    await expect.poll(() => getDrafts(page)).toMatchObject([{ content: 'A!\nB?\nC', conflicted: true }])
  })

  test('asks for review when clearing the body conflicts with a remote edit', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'Original', version: '1', saveReject: 'conflict', autoSave: false })
    await page.locator('textarea.editor-textarea').fill('')
    await page.locator('button.btn-save').click()
    await expect(page.locator('.conflict-comparison')).toContainText('(Empty)')
    await expect(page.locator('.conflict-comparison')).toContainText('remote content')
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('')
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)
  })

  test('surfaces conflict panel when the remote entry was deleted', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'local base', version: '1', saveReject: 'conflict', autoSave: false })
    await page.evaluate(() => window.editorHarness.setConflictRemote(null, null))

    await page.fill('textarea.editor-textarea', 'local edits')
    await page.locator('button.btn-save').click()
    await page.waitForSelector('.conflict-panel')

    await expect(page.getByText('The remote entry was deleted. Keep editing locally or create it again by overwriting.')).toBeVisible()
    await page.evaluate(() => window.editorHarness.setSaveReject(null))
    await page.getByRole('button', { name: 'Overwrite' }).click()
    await expect(page.locator('.conflict-panel')).toHaveCount(0)
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
  })

  test('silently updates editor when a remote update arrives while clean', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false })

    await page.evaluate(() => {
      window.editorHarness.setRemoteEntry('remote updated text', '2')
      window.editorHarness.setRefreshSignal(1)
    })

    await expect(page.locator('textarea.editor-textarea')).toHaveValue('remote updated text')
    await expect(page.getByText('A newer version is available.')).toHaveCount(0)
    await expect(page.getByText('Updated from another device')).toBeVisible()
  })

  test('offers Compare versions when a remote update arrives while local edits are unsaved', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false })

    await page.fill('textarea.editor-textarea', 'unsaved local edit')
    await page.evaluate(() => {
      window.editorHarness.setRemoteEntry('remote updated text', '2')
      window.editorHarness.setRefreshSignal(1)
    })

    await expect(page.getByText('A newer version is available.')).toBeVisible()
    const compareBtn = page.locator('.conflict-panel').getByRole('button', { name: 'Compare versions' })
    await expect(compareBtn).toBeEnabled()
    await compareBtn.click()

    await expect(page.getByText('This entry was updated on another device.')).toBeVisible()
    await expect(page.locator('.conflict-comparison')).toContainText('remote updated text')
    await expect(page.locator('.conflict-comparison')).toContainText('unsaved local edit')
  })

  test('recognizes when an offline draft has already synced in another tab', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await renderEditor(page, { initialContent: 'original', version: '1', autoSave: false, token: 'tok' })
    await page.evaluate(() => window.editorHarness.setOnline(false))
    const textarea = page.locator('textarea.editor-textarea')
    await textarea.fill('offline draft')
    await expect.poll(() => getDrafts(page)).toMatchObject([{ content: 'offline draft' }])
    await page.evaluate(() => {
      window.editorHarness.setOnline(true)
      window.editorHarness.setRemoteEntry('offline draft', '2')
      window.editorHarness.setRefreshSignal(1)
    })

    await expect(page.locator('.editor-save-status')).toHaveText('Saved to Drive')
    await expect(page.getByText('A newer version is available.')).toHaveCount(0)
    await expect(textarea).toHaveValue('offline draft')
    await expect.poll(() => getDrafts(page)).toEqual([])
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([])

    await textarea.fill('next edit')
    await page.locator('button.btn-save').click()
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCallsWithBaseContent())).toMatchObject([
      { content: 'next edit', baseVersion: '2', baseContent: 'offline draft' },
    ])
  })

  test('dismisses the update notice if the version fetched for comparison matches the offline draft', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'original', version: '1', autoSave: false })
    await page.evaluate(() => window.editorHarness.setOnline(false))
    await page.locator('textarea.editor-textarea').fill('offline edit')
    await page.evaluate(() => {
      window.editorHarness.setOnline(true)
      window.editorHarness.setRemoteEntry('different text', '2')
      window.editorHarness.setRefreshSignal(1)
    })
    const compare = page.getByRole('button', { name: 'Compare versions' })
    await expect(compare).toBeVisible()
    await page.evaluate(() => window.editorHarness.setRemoteEntry('offline edit', '3'))
    await compare.click()

    await expect(page.locator('.editor-save-status')).toHaveText('Saved to Drive')
    await expect(page.locator('.conflict-panel')).toHaveCount(0)
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([])
  })

  test('focuses Undo after keyboard activation and restores local edits and conflict state', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'local base', version: '1', saveReject: 'conflict', autoSave: false, token: 'tok' })

    await page.fill('textarea.editor-textarea', 'local edits')
    await page.locator('button.btn-save').click()
    await page.waitForSelector('.conflict-panel')

    const loadLatest = page.getByRole('button', { name: 'Load latest' })
    await loadLatest.focus()
    await page.keyboard.press('Enter')
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('remote content')
    await expect(page.locator('.conflict-panel')).toHaveCount(0)
    await expect(page.locator('.discard-undo-toast')).toContainText('Loaded latest version — local edits discarded.')

    const undo = page.locator('.discard-undo-toast').getByRole('button', { name: 'Undo' })
    await expect(undo).toBeFocused()
    await page.keyboard.press('Space')
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('local edits')
    await expect(page.locator('textarea.editor-textarea')).toBeFocused()
    await expect(page.locator('.conflict-panel')).toBeVisible()
    await expect(page.locator('.conflict-comparison')).toContainText('remote content')
    await expect.poll(() => getDrafts(page)).toMatchObject([{ content: 'local edits', conflicted: true }])
  })

  test('preserves the original undo snapshot when Load latest is activated twice', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'local base', version: '1', saveReject: 'conflict', autoSave: false })

    const textarea = page.locator('textarea.editor-textarea')
    await textarea.fill('local edits')
    await page.locator('button.btn-save').click()
    await page.getByRole('button', { name: 'Load latest' }).evaluate(async button => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
      await Promise.resolve()
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
    })

    await expect(textarea).toHaveValue('remote content')
    await page.locator('.discard-undo-toast').getByRole('button', { name: 'Undo' }).click()
    await expect(textarea).toHaveValue('local edits')
  })

  test('expires the Load latest undo as soon as editing resumes', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'local base', version: '1', saveReject: 'conflict', autoSave: false, token: 'tok' })

    const textarea = page.locator('textarea.editor-textarea')
    await textarea.fill('local edits')
    await page.locator('button.btn-save').click()
    await page.getByRole('button', { name: 'Load latest' }).click()
    const toast = page.locator('.discard-undo-toast')
    await expect(toast).toBeVisible()

    await textarea.fill('remote content with new edits')
    await expect(toast).toHaveCount(0, { timeout: 3000 })
    await expect(textarea).toHaveValue('remote content with new edits')
    await expect.poll(() => getDrafts(page)).toMatchObject([{ content: 'remote content with new edits', baseVersion: '99' }])
  })

  test('expires the Load latest undo when a refresh changes the saved version without changing the text', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'local base', version: '1', saveReject: 'conflict', autoSave: false })

    const textarea = page.locator('textarea.editor-textarea')
    await textarea.fill('local edits')
    await page.locator('button.btn-save').click()
    await page.getByRole('button', { name: 'Load latest' }).click()
    const toast = page.locator('.discard-undo-toast')
    await expect(toast).toBeVisible()

    await page.evaluate(() => {
      window.editorHarness.setRemoteEntry('remote content', '100')
      window.editorHarness.setRefreshSignal(1)
    })
    await expect(toast).toHaveCount(0, { timeout: 3000 })
    await expect(textarea).toHaveValue('remote content')
  })

  test('runs a lightweight freshness check on the first edit and surfaces remote update banner', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false, token: 'tok' })
    await page.evaluate(() => {
      window.editorHarness.setRemoteEntry('updated remotely', '2')
      window.editorHarness.setFreshnessChanged(true)
    })

    await page.fill('textarea.editor-textarea', 'original plus edit')
    await expect(page.getByText('A newer version is available.')).toBeVisible()
  })

  test('clears conflicted flag on draft after Combine both and Keep local', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'Morning walk at 8am.', version: '1', saveReject: 'conflict', autoSave: false, token: 'tok' })
    await page.evaluate(() => window.editorHarness.setConflictRemote('Morning walk at 9am.', '99'))

    await page.fill('textarea.editor-textarea', 'Morning walk at 7am.')
    await page.locator('button.btn-save').click()
    await page.waitForSelector('.conflict-panel')
    await expect.poll(() => getDrafts(page)).toMatchObject([{ content: 'Morning walk at 7am.', conflicted: true }])
    await expect(page.locator('.conflict-diff-inline')).toHaveCount(2)

    await page.getByRole('button', { name: 'Combine both' }).click()
    await expect(page.locator('.conflict-panel')).toHaveCount(0)
    await expect.poll(() => getDrafts(page)).toMatchObject([{ content: 'Morning walk at 9am.\n\n---\n\nMorning walk at 7am.' }])
    expect((await getDrafts(page))[0].conflicted).toBeFalsy()

    await renderEditor(page, { date: '2026-05-01', initialContent: 'Morning walk at 8am.', version: '1', saveReject: 'conflict', autoSave: false, token: 'tok' })
    await page.evaluate(() => window.editorHarness.setConflictRemote('Morning walk at 10am.', '100'))
    await page.fill('textarea.editor-textarea', 'Morning walk at 6am.')
    await page.locator('button.btn-save').click()
    await page.waitForSelector('.conflict-panel')
    await expect.poll(() => getDrafts(page)).toMatchObject([{ content: 'Morning walk at 6am.', conflicted: true }])

    await page.getByRole('button', { name: 'Keep local' }).click()
    await expect(page.locator('.conflict-panel')).toHaveCount(0)
    await expect.poll(() => getDrafts(page).then(ds => ds[0]?.conflicted ?? false)).toBe(false)
  })

})

test.describe('EntryEditor — delete confirmation', () => {
  test('keeps the deletion target captured when confirmation opened if another tab updates the entry', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false })
    await page.getByRole('button', { name: 'More options' }).click()
    await page.locator('.more-menu-delete').click()
    await expect(page.locator('.delete-dialog')).toBeVisible()
    await page.evaluate(() => {
      window.editorHarness.setRemoteEntry('updated on another device', '2')
      window.editorHarness.setRefreshSignal(1)
    })
    await expect(page.getByText('A newer version is available.')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('original')
    await page.locator('.delete-modal-input').fill('confirm')
    await page.locator('.delete-modal-actions .btn-delete').click()
    await expect(page.locator('.delete-dialog')).toHaveCount(0)
    expect(await page.evaluate(() => window.editorHarness.deleteCallsWithTarget())).toEqual([
      { date: '2026-05-01', fileId: 'file-1', baseVersion: '1' },
    ])
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('original')
    await expect(page.locator('.conflict-panel')).toBeVisible()
    await expect(page.locator('.conflict-comparison')).toContainText('updated on another device')
  })

  test('requires confirm before deleting an existing entry', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    await page.getByRole('button', { name: 'More options' }).click()
    await expect(page.locator('.more-menu')).toBeVisible()
    await page.locator('.more-menu-delete').click()
    await expect(page.getByRole('heading', { name: 'Delete entry?' })).toBeVisible()
    await expect(page.locator('.delete-modal-actions .btn-delete')).toBeDisabled()

    await page.locator('.delete-modal-input').fill('nope')
    await expect(page.locator('.delete-modal-actions .btn-delete')).toBeDisabled()
    expect(await page.evaluate(() => window.editorHarness.deleteCalls())).toEqual([])

    await page.locator('.delete-modal-input').fill('confirm')
    await page.locator('.delete-modal-actions .btn-delete').click()

    await expect(page.locator('.delete-dialog')).toHaveCount(0)
    expect(await page.evaluate(() => window.editorHarness.deleteCalls())).toEqual([
      { date: '2026-05-01' },
    ])
  })

  test('clears editor content after deletion', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    await expect(page.locator('textarea.editor-textarea')).toHaveValue('saved content')

    await page.getByRole('button', { name: 'More options' }).click()
    await page.locator('.more-menu-delete').click()
    await page.locator('.delete-modal-input').fill('confirm')
    await page.locator('.delete-modal-actions .btn-delete').click()

    await expect(page.locator('.delete-dialog')).toHaveCount(0)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('')
  })

  test('shows error status and preserves content when deletion fails', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', deleteReject: 'error' })

    await page.getByRole('button', { name: 'More options' }).click()
    await page.locator('.more-menu-delete').click()
    await page.locator('.delete-modal-input').fill('confirm')
    await page.locator('.delete-modal-actions .btn-delete').click()

    await expect(page.locator('.delete-dialog')).toHaveCount(0)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('saved content')
    await expect(page.locator('.editor-status-line')).toHaveText('Delete failed.')
  })
})

test.describe('EntryEditor — unsaved navigation save', () => {
  test('saves and continues pending navigation when banner save succeeds', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'saved content',
      version: '1',
      pendingNavDate: '2026-05-02',
      autoSave: false,
    })

    await page.fill('textarea.editor-textarea', 'changed content')
    await page.locator('.unsaved-nav-banner').getByRole('button', { name: 'Save' }).click()

    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'changed content', baseVersion: '1' },
    ])
    expect(await page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([
      { date: '2026-05-02' },
    ])
    expect(await page.evaluate(() => window.editorHarness.cancelNavigationCalls())).toEqual([])
    await expect(page.locator('.unsaved-nav-banner')).toHaveCount(0)
  })

  test('cancels pending navigation when banner save fails', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'saved content',
      version: '1',
      saveReject: 'error',
      pendingNavDate: '2026-05-02',
      autoSave: false,
    })

    await page.fill('textarea.editor-textarea', 'changed content')
    await page.locator('.unsaved-nav-banner').getByRole('button', { name: 'Save' }).click()

    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'changed content', baseVersion: '1' },
    ])
    expect(await page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([])
    expect(await page.evaluate(() => window.editorHarness.cancelNavigationCalls())).toEqual([
      { date: '2026-05-02' },
    ])
    await expect(page.locator('.unsaved-nav-banner')).toHaveCount(0)
  })

  test('saves edits made during a manual navigation save before leaving', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false })
    await page.fill('textarea.editor-textarea', 'first edit')
    await page.evaluate(() => {
      window.editorHarness.blockSave()
      window.editorHarness.setPendingNavDate('2026-05-02')
    })
    await page.locator('.unsaved-nav-banner').getByRole('button', { name: 'Save' }).click()
    await page.fill('textarea.editor-textarea', 'later edit')
    expect(await page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([])
    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'first edit', baseVersion: '1' },
      { date: '2026-05-01', content: 'later edit', baseVersion: '2' },
    ])
  })

  test('does not apply an old save result to a newly displayed date', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: true })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'second day', '5')
      window.editorHarness.blockSave()
    })
    await page.fill('textarea.editor-textarea', 'first day edit')
    await page.locator('textarea.editor-textarea').blur()
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day')
    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls().length)).toBe(1)
    await expect(page.locator('.editor-save-status')).toHaveClass(/sr-only/)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day')
  })

  test('auto-save mode persists and continues navigation without showing the banner', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'saved content',
      version: '1',
      autoSave: true,
    })

    // Make the entry dirty, then request a day switch via the harness.
    await page.fill('textarea.editor-textarea', 'changed content')
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))

    // The banner never appears; the edits are saved and navigation proceeds.
    await expect(page.locator('.unsaved-nav-banner')).toHaveCount(0)
    await page.waitForFunction(() => window.editorHarness.pendingNavigateCalls().length > 0)

    expect(await page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([
      { date: '2026-05-02' },
    ])
    const saveCalls = await page.evaluate(() => window.editorHarness.saveCalls())
    expect(saveCalls.at(-1)).toMatchObject({ date: '2026-05-01', content: 'changed content', baseVersion: '1' })
    expect(await page.evaluate(() => window.editorHarness.cancelNavigationCalls())).toEqual([])
  })

  test('navigates immediately in auto-save mode while completing in-flight and later edits in the background', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: true })
    await page.evaluate(() => window.editorHarness.blockSave())
    await page.fill('textarea.editor-textarea', 'first edit')
    await page.locator('textarea.editor-textarea').blur()
    await page.fill('textarea.editor-textarea', 'later edit')
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))

    await expect(page.locator('.unsaved-nav-banner')).toHaveCount(0)
    await expect(page.getByRole('status').filter({ hasText: 'Saving changes before switching dates…' })).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    expect(await page.evaluate(() => window.editorHarness.isBackgroundSaving())).toBe(true)

    await page.evaluate(() => {
      window.editorHarness.setDate('2026-05-02')
      window.editorHarness.unblockSave()
    })
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'first edit', baseVersion: '1' },
      { date: '2026-05-01', content: 'later edit', baseVersion: '2' },
    ])
    await expect.poll(() => page.evaluate(() => window.editorHarness.isBackgroundSaving())).toBe(false)
  })

  test('auto-save mode navigates immediately and reports background conflict when the save fails', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'saved content',
      version: '1',
      saveReject: 'conflict',
      autoSave: true,
    })

    await page.evaluate(() => window.editorHarness.blockSave())
    await page.fill('textarea.editor-textarea', 'changed content')
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))

    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    await expect(page.locator('.unsaved-nav-banner')).toHaveCount(0)
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await page.evaluate(() => window.editorHarness.unblockSave())

    await expect.poll(() => page.evaluate(() => window.editorHarness.backgroundSaveErrors())).toEqual([
      { date: '2026-05-01', kind: 'conflict' },
    ])
    await expect.poll(() => page.evaluate(() => window.editorHarness.isBackgroundSaving())).toBe(false)
  })

  test('auto-save mode still blocks navigation with the banner when a conflict is already open', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'saved content',
      version: '1',
      saveReject: 'conflict',
      autoSave: true,
    })

    await page.fill('textarea.editor-textarea', 'changed content')
    await page.locator('textarea.editor-textarea').blur()
    await expect(page.locator('.conflict-comparison')).toBeVisible()

    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))
    await expect(page.locator('.unsaved-nav-banner')).toBeVisible()
    expect(await page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([])
  })

  test('editing and saving a new date works while a previous date saves in the background', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: true })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'second day', '5')
      window.editorHarness.blockSave()
    })

    await page.fill('textarea.editor-textarea', 'first day edit')
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])

    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day')
    await page.fill('textarea.editor-textarea', 'second day edit')
    await page.locator('textarea.editor-textarea').blur()

    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'first day edit', baseVersion: '1' },
      { date: '2026-05-02', content: 'second day edit', baseVersion: '5' },
    ])
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day edit')
    await expect.poll(() => page.evaluate(() => window.editorHarness.isBackgroundSaving())).toBe(false)
  })

  test('returning to a date with an in-flight background save renders immediately without a skeleton', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: true })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'second day', '5')
      window.editorHarness.blockSave()
    })

    await page.fill('textarea.editor-textarea', 'first day edit')
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day')

    // Return to 2026-05-01 while its save is still blocked — should render immediately without a skeleton.
    await page.evaluate(() => {
      window.editorHarness.clearCalls()
      window.editorHarness.setDate('2026-05-01')
    })
    await expect(page.locator('.entry-skeleton')).toHaveCount(0)
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('first day edit')
    expect(await page.evaluate(() => window.editorHarness.getContentCalls())).toEqual([])

    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-01', 'first day edit', '2')
      window.editorHarness.unblockSave()
    })
    await expect.poll(() => page.evaluate(() => window.editorHarness.isBackgroundSaving())).toBe(false)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('first day edit')
    expect(await page.evaluate(() => window.editorHarness.getContentCalls())).toEqual([])
  })

  test('returning to a brand-new date with an in-flight background save renders immediately without a skeleton', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: '',
      version: null,
      knownDates: ['2026-05-02'],
      diaryListLoaded: true,
      autoSave: true,
    })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'second day', '5')
      window.editorHarness.blockSave()
    })

    await page.fill('textarea.editor-textarea', 'brand new entry')
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day')

    // Return to 2026-05-01 while knownDates has not been updated yet and save is still blocked.
    await page.evaluate(() => {
      window.editorHarness.clearCalls()
      window.editorHarness.setDate('2026-05-01')
    })
    await expect(page.locator('.entry-skeleton')).toHaveCount(0)
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('brand new entry')
    expect(await page.evaluate(() => window.editorHarness.getContentCalls())).toEqual([])

    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-01', 'brand new entry', '2')
      window.editorHarness.unblockSave()
    })
    await expect.poll(() => page.evaluate(() => window.editorHarness.isBackgroundSaving())).toBe(false)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('brand new entry')
    expect(await page.evaluate(() => window.editorHarness.getContentCalls())).toEqual([])
  })

  test('returning to a date during an in-flight background save preserves edits typed before the save finishes', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: true })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'second day', '5')
      window.editorHarness.blockSave()
    })

    await page.fill('textarea.editor-textarea', 'first edit')
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day')

    // Return immediately and keep typing before the background save settles.
    await page.evaluate(() => window.editorHarness.setDate('2026-05-01'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('first edit')
    await page.fill('textarea.editor-textarea', 'first edit + more')

    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-01', 'first edit', '2')
      window.editorHarness.unblockSave()
    })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('first edit + more')
    await page.locator('textarea.editor-textarea').blur()
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'first edit', baseVersion: '1' },
      { date: '2026-05-01', content: 'first edit + more', baseVersion: '2' },
    ])
  })

  test('ignores AbortError during a background save instead of reporting an error alert', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'original',
      version: '1',
      saveReject: 'abort',
      autoSave: true,
    })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'second day', '5')
      window.editorHarness.blockSave()
    })

    await page.fill('textarea.editor-textarea', 'changed content')
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)

    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect.poll(() => page.evaluate(() => window.editorHarness.isBackgroundSaving())).toBe(false)
    expect(await page.evaluate(() => window.editorHarness.backgroundSaveErrors())).toEqual([])
  })

  test('explicit save completes the progress bar when navigating away while in flight', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'second day', '5')
      window.editorHarness.blockSave()
    })

    await page.fill('textarea.editor-textarea', 'explicit edit')
    await page.locator('button.btn-save').click()
    await expect(page.locator('.save-progress-bar')).toBeVisible()

    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))
    await page.locator('.unsaved-nav-banner').getByRole('button', { name: 'Discard' }).click()
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day')

    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect(page.locator('.save-progress-bar')).toHaveCount(0)
  })

  test('returning to a date with an in-flight background save does not show Updated from another device when refreshSignal was previously raised', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: true })
    await page.evaluate(() => {
      window.editorHarness.setRefreshSignal(1)
      window.editorHarness.setContentForDate('2026-05-02', 'second day', '5')
      window.editorHarness.blockSave()
    })
    await expect.poll(() => page.evaluate(() => window.editorHarness.getContentCalls().length)).toBe(2)
    await expect(page.getByText('Updated from another device')).toHaveCount(0)

    await page.fill('textarea.editor-textarea', 'first day edit')
    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day')

    // Return to 2026-05-01 while its save is still blocked and a refreshSignal update arrives while saving.
    await page.evaluate(() => {
      window.editorHarness.clearCalls()
      window.editorHarness.setDate('2026-05-01')
      window.editorHarness.setRefreshSignal(2)
    })
    await expect(page.locator('.entry-skeleton')).toHaveCount(0)
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('first day edit')
    expect(await page.evaluate(() => window.editorHarness.getContentCalls())).toEqual([])

    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-01', 'first day edit', '2')
      window.editorHarness.unblockSave()
    })
    await expect.poll(() => page.evaluate(() => window.editorHarness.isBackgroundSaving())).toBe(false)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('first day edit')
    await expect(page.getByText('Updated from another device')).toHaveCount(0)
  })

  test('does not transiently flash any navigation banner when navigating away during an active auto-save', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: true })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'second day', '5')
      window.editorHarness.blockSave()
    })

    await page.fill('textarea.editor-textarea', 'first day edit')
    await page.locator('textarea.editor-textarea').blur()
    await expect(page.locator('.editor-save-status')).toHaveAttribute('data-phase', 'saving')

    await page.evaluate(() => {
      const seen: string[] = []
      const recordMatches = () => {
        if (document.querySelector('.editor-nav-banner')) seen.push('editor-nav-banner')
        if (document.querySelector('.auto-nav-status')) seen.push('auto-nav-status')
        if (document.querySelector('.unsaved-nav-banner')) seen.push('unsaved-nav-banner')
        if (document.body.textContent?.includes('Saving changes before switching dates…')) {
          seen.push('saving-before-navigation-text')
        }
      }
      recordMatches()
      const observer = new MutationObserver(() => recordMatches())
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class'],
      })
      ;(window as unknown as { __navBannerCheck?: { seen: string[]; observer: MutationObserver } }).__navBannerCheck = { seen, observer }
      window.editorHarness.setPendingNavDate('2026-05-02')
    })

    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day')

    const seenBanners = await page.evaluate(() => {
      const state = (window as unknown as { __navBannerCheck?: { seen: string[]; observer: MutationObserver } }).__navBannerCheck
      state?.observer.disconnect()
      return state?.seen ?? []
    })
    expect(seenBanners).toEqual([])

    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toEqual([
      { date: '2026-05-01', content: 'first day edit', baseVersion: '1' },
    ])
    await expect.poll(() => page.evaluate(() => window.editorHarness.isBackgroundSaving())).toBe(false)
  })
})

test.describe('EntryEditor — Open in Drive', () => {
  test('shows Open in Drive in more menu when token and fileId exist', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    // Set token via harness
    await page.evaluate(() => {
      window.editorHarness.render({
        date: '2026-05-01',
        initialContent: 'saved content',
        version: '1',
        token: 'mock-token',
      })
    })
    await page.waitForSelector('textarea.editor-textarea')

    await page.getByRole('button', { name: 'More options' }).click()
    await expect(page.locator('.more-menu')).toBeVisible()
    await expect(page.getByText('Open in Drive')).toBeVisible()
  })

  test('opens Drive URL when clicking Open in Drive', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({
        date: '2026-05-01',
        initialContent: 'saved content',
        version: '1',
        token: 'mock-token',
      })
    })
    await page.waitForSelector('textarea.editor-textarea')

    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByText('Open in Drive').click()

    const openCalls = await page.evaluate(() => window.editorHarness.windowOpenCalls())
    expect(openCalls).toHaveLength(1)
    expect(openCalls[0].url).toBe('https://drive.google.com/file/d/file-1/view')
    expect(openCalls[0].target).toBe('_blank')
  })

  test('does not show Open in Drive when token is null', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    // Default harness renders with token: null
    await page.getByRole('button', { name: 'More options' }).click()
    await expect(page.locator('.more-menu')).toBeVisible()
    await expect(page.getByText('Open in Drive')).toHaveCount(0)
  })

  test('does not show Open in Drive when fileId is null (no saved entry)', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({
        date: '2026-05-01',
        initialContent: '',
        version: null,
        token: 'mock-token',
      })
    })
    await page.waitForSelector('textarea.editor-textarea')

    // More options button should exist but Open in Drive should not be in the menu
    await page.getByRole('button', { name: 'More options' }).click()
    await expect(page.getByText('Open in Drive')).toHaveCount(0)
    await expect(page.getByText('History')).toHaveCount(0)
  })
})

test.describe('EntryEditor — Share Entry', () => {
  test('more menu keeps the compact popup style', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({
        date: '2026-05-01',
        initialContent: 'saved content',
        version: '1',
        token: 'mock-token',
      })
    })
    await page.waitForSelector('textarea.editor-textarea')

    await page.getByRole('button', { name: 'More options' }).click()
    const menu = page.locator('.more-menu')
    await expect(menu).toBeVisible()

    const metrics = await menu.evaluate(el => {
      const styles = getComputedStyle(el)
      return {
        width: el.getBoundingClientRect().width,
        background: styles.backgroundColor,
        borderWidth: styles.borderTopWidth,
        borderRadius: styles.borderTopLeftRadius,
        padding: styles.paddingTop,
        shadow: styles.boxShadow,
        itemCount: el.querySelectorAll('.more-menu-item').length,
      }
    })

    expect(metrics.width).toBeGreaterThanOrEqual(120)
    expect(metrics.width).toBeLessThan(180)
    expect(metrics.background).toBe('rgb(248, 246, 241)')
    expect(parseFloat(metrics.borderWidth)).toBeGreaterThanOrEqual(1)
    expect(metrics.borderRadius).toBe('8px')
    expect(metrics.padding).toBe('4px')
    expect(metrics.shadow).not.toBe('none')
    expect(metrics.itemCount).toBe(4)
  })

  test('more button stays visually quiet while menu is open', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'saved content',
      version: '1',
      token: 'mock-token',
    })

    const moreButton = page.locator('button.btn-more')
    await moreButton.click()
    await expect(page.locator('.more-menu')).toBeVisible()

    const styles = await moreButton.evaluate(el => {
      const buttonStyles = getComputedStyle(el)
      const icon = el.querySelector('.btn-icon')
      return {
        borderColor: buttonStyles.borderTopColor,
        boxShadow: buttonStyles.boxShadow,
        color: buttonStyles.color,
        iconColor: icon ? getComputedStyle(icon).color : '',
      }
    })

    expect(styles.borderColor).toBe('rgba(0, 0, 0, 0)')
    expect(styles.boxShadow).toBe('none')
    expect(styles.iconColor).toBe(styles.color)
  })

  test('delete menu icon keeps the danger color while hovered and pressed', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'saved content',
      version: '1',
      token: 'mock-token',
    })

    await page.getByRole('button', { name: 'More options' }).click()
    const deleteItem = page.locator('.more-menu-delete')
    await deleteItem.hover()

    const hovered = await deleteItem.evaluate(el => {
      const probe = document.createElement('span')
      probe.style.color = getComputedStyle(document.documentElement).getPropertyValue('--danger')
      document.body.appendChild(probe)
      const danger = getComputedStyle(probe).color
      probe.remove()
      const icon = el.querySelector('.btn-icon')

      return {
        danger,
        item: getComputedStyle(el).color,
        icon: icon ? getComputedStyle(icon).color : '',
      }
    })
    expect(hovered.item).toBe(hovered.danger)
    expect(hovered.icon).toBe(hovered.danger)

    await page.mouse.down()
    const pressed = await deleteItem.evaluate(el => {
      const icon = el.querySelector('.btn-icon')
      return {
        item: getComputedStyle(el).color,
        icon: icon ? getComputedStyle(icon).color : '',
      }
    })
    await page.mouse.up()

    expect(pressed.item).toBe(hovered.danger)
    expect(pressed.icon).toBe(hovered.danger)
  })

  test('Share Entry is disabled when no saved entry exists', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: '', version: null })

    await page.getByRole('button', { name: 'More options' }).click()
    await expect(page.locator('.more-menu')).toBeVisible()
    await expect(page.getByText('Share Entry')).toHaveClass(/more-menu-item-disabled/)
  })

  test('Share Entry is enabled when a saved entry exists', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    await page.getByRole('button', { name: 'More options' }).click()
    await expect(page.locator('.more-menu')).toBeVisible()
    await expect(page.getByText('Share Entry')).not.toHaveClass(/more-menu-item-disabled/)
  })
})

test.describe('EntryEditor — save progress', () => {
  test('shows inline saving state and progress bar on explicit save button click', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({
        date: '2026-05-01',
        initialContent: 'saved content',
        version: '1',
        autoSave: false,
      })
    })
    await page.waitForSelector('textarea.editor-textarea')

    await page.fill('textarea.editor-textarea', 'new content')
    await page.evaluate(() => window.editorHarness.blockSave())
    await page.locator('button.btn-save').click()

    await expect(page.locator('button.btn-save')).toHaveCount(0)
    await expect(page.locator('.editor-save-status')).toHaveAttribute('data-phase', 'saving')
    await expect(page.locator('.editor-save-status')).toHaveText('Saving to Drive…')
    await expect(page.locator('.editor-save-status .editor-save-spinner')).toBeVisible()
    await expect(page.locator('.save-progress-bar')).toHaveCount(1)
    await expect(page.locator('.saving-overlay')).toHaveCount(0)

    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
    await expect(page.locator('.editor-save-status')).toHaveAttribute('data-phase', 'saved')
    await expect(page.locator('.editor-save-status')).toHaveClass(/sr-only/)
  })

  test('shows inline saving state and progress bar on Ctrl+S save', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({
        date: '2026-05-01',
        initialContent: 'saved content',
        version: '1',
        autoSave: false,
      })
    })
    await page.waitForSelector('textarea.editor-textarea')

    await page.fill('textarea.editor-textarea', 'keyboard save')
    await expect(page.locator('button.btn-save')).toBeEnabled()

    await page.evaluate(() => window.editorHarness.blockSave())
    await page.keyboard.press('Control+S')

    await expect(page.locator('button.btn-save')).toHaveCount(0)
    await expect(page.locator('.editor-save-status')).toHaveAttribute('data-phase', 'saving')
    await expect(page.locator('.editor-save-status')).toHaveText('Saving to Drive…')
    await expect(page.locator('.editor-save-status .editor-save-spinner')).toBeVisible()
    await expect(page.locator('.save-progress-bar')).toHaveCount(1)
    await expect(page.locator('.saving-overlay')).toHaveCount(0)

    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect(page.locator('button.btn-save')).toHaveCount(0)
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
  })

  test('does not show saving progress or overlay on auto-save', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({
        date: '2026-05-01',
        initialContent: 'saved content',
        version: '1',
        autoSave: true,
        saveDelayMs: 500,
      })
    })
    await page.waitForSelector('textarea.editor-textarea')

    await page.fill('textarea.editor-textarea', 'auto-save content')
    // Ensure React registers the timer
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)))

    // Advance past auto-save threshold
    await page.clock.fastForward(2501)
    await page.waitForFunction(() => window.editorHarness.saveCalls().length > 0)

    // Visual save progress should stay quiet during auto-save.
    await expect(page.locator('.save-progress-bar')).toHaveCount(0)
    await expect(page.locator('.saving-overlay')).toHaveCount(0)

    const saveCalls = await page.evaluate(() => window.editorHarness.saveCalls())
    expect(saveCalls).toHaveLength(1)
    expect(saveCalls[0].content).toBe('auto-save content')
  })
})

test.describe('EntryEditor — token expiry', () => {
  test('keeps a failed entry load out of edit mode and prevents saving', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({ getContentReject: 'error', date: '2026-05-01', token: 'mock-token' })
    })
    await expect(page.locator('.entry-load-error')).toBeVisible()

    await expect(page.locator('.entry-load-error')).toContainText('Failed to load entry.')
    await expect(page.locator('textarea.editor-textarea')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Save now' })).toHaveCount(0)

    await page.keyboard.press('Control+S')
    const saveCalls = await page.evaluate(() => window.editorHarness.saveCalls())
    expect(saveCalls).toHaveLength(0)
  })

  test('does not show failed to load message when getContent throws TokenExpiredError', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({ getContentReject: 'tokenExpired', date: '2026-05-01' })
    })
    await page.waitForSelector('textarea.editor-textarea')

    await expect(page.locator('.editor-status-line')).toHaveCount(0)
    await expect(page.locator('.entry-load-error')).toHaveCount(0)

    const calls = await page.evaluate(() => window.editorHarness.getContentCalls())
    expect(calls.length).toBe(1)
  })

  test('reloads entry automatically after re-authentication following token expiry', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.editorHarness.render({ getContentReject: 'tokenExpired', date: '2026-05-01', token: null })
    })
    await page.waitForSelector('textarea.editor-textarea')

    const initialValue = await page.locator('textarea.editor-textarea').inputValue()
    expect(initialValue).toBe('')

    await page.evaluate(() => {
      window.editorHarness.clearCalls()
      window.editorHarness.setRemoteEntry('recovered content', '1')
      window.editorHarness.setToken('new-token')
    })

    await expect.poll(() => page.evaluate(() => window.editorHarness.getContentCalls().length)).toBeGreaterThan(0)

    await expect(page.locator('textarea.editor-textarea')).toHaveValue('recovered content')
  })
})

test.describe('EntryEditor — silent refresh race condition', () => {
  test('silently applies remote updates when the editor is clean', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('original')
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-01', 'updated elsewhere', '2')
      window.editorHarness.setRefreshSignal(1)
    })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('updated elsewhere')
    await expect(page.getByText('A newer version is available.')).toHaveCount(0)
    await expect(page.getByText('Updated from another device')).toBeVisible()
  })

  test('preserves edits and offers Compare versions instead of overwriting while dirty', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'original', version: '1', autoSave: false })
    await page.locator('textarea.editor-textarea').fill('local edits')
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-01', 'updated elsewhere', '2')
      window.editorHarness.setRefreshSignal(1)
    })
    await expect(page.getByText('A newer version is available.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Load latest' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Compare versions' })).toBeEnabled()
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('local edits')
  })
  test('does not overwrite user typing with in-flight silent refreshSignal fetch', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('saved content')

    // Block subsequent getContent for this date before triggering a refresh
    await page.evaluate(() => {
      window.editorHarness.blockGetContent('2026-05-01')
    })

    // Increment refreshSignal — loadFreshEntry fires and hangs (blocked)
    await page.evaluate(() => window.editorHarness.setRefreshSignal(1))

    // Wait until the blocked getContent call is in-flight
    await expect.poll(() =>
      page.evaluate(() => window.editorHarness.getContentCalls().length)
    ).toBeGreaterThanOrEqual(2)

    // User types new content while the fetch is still in-flight
    // Click to focus and move cursor to end before typing
    await page.locator('textarea.editor-textarea').click()
    await page.keyboard.press('Control+End')
    await page.locator('textarea.editor-textarea').pressSequentially('\nuser typed here')

    // Resolve the in-flight fetch — the trailing assertion retries until stable
    await page.evaluate(() => window.editorHarness.unblockGetContent())
    // Typed content must NOT be overwritten by the silent refresh result
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('saved content\nuser typed here')
  })
})

test.describe('EntryEditor — date switch cancellation', () => {
  test('does not overwrite new date content with stale in-flight refreshSignal fetch', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'date A content', version: '1' })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('date A content')

    // Set up date B content and block any subsequent fetch for date A
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'date B content', '2')
      window.editorHarness.blockGetContent('2026-05-01')
    })

    // Increment refreshSignal — loadFreshEntry fires for date A and hangs (blocked)
    await page.evaluate(() => window.editorHarness.setRefreshSignal(1))

    // Wait until the blocked getContent call for date A is in-flight
    await expect.poll(() =>
      page.evaluate(() => window.editorHarness.getContentCalls().length)
    ).toBeGreaterThanOrEqual(2)

    // Switch to date B while date A's fetch is still in-flight.
    // AnimatePresence keeps date A's exiting motion.div mounted during the
    // transition, so two textareas briefly coexist — wait for the exit
    // animation to settle back to a single textarea before asserting.
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect.poll(() => page.locator('textarea.editor-textarea').count()).toBe(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('date B content')

    // Resolve the stale date A fetch — the trailing assertion retries until stable
    await page.evaluate(() => window.editorHarness.unblockGetContent())

    // Date B content must still be shown — not overwritten by the stale date A result
    await expect.poll(() => page.locator('textarea.editor-textarea').count()).toBe(1)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('date B content')
  })
})

test.describe('EntryEditor — editor meta info', () => {
  test('drags desktop milestones in both directions without opening an entry', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 })
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-01-01',
      milestones: [
        { id: 'one', label: 'A memorable first milestone for desktop', date: '2026-01-02' },
        { id: 'two', label: 'A memorable second milestone for desktop', date: '2026-01-03' },
        { id: 'three', label: 'A memorable third milestone for desktop', date: '2026-01-04' },
      ],
    })

    const scroller = page.locator('.editor-meta-milestones')
    await expect(scroller).toHaveClass(/has-more-end/)
    const first = scroller.getByRole('button').first()
    const box = await first.boundingBox()
    const x = box!.x + box!.width / 2
    const y = box!.y + box!.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x - 100, y, { steps: 5 })
    await page.mouse.up()
    await expect(scroller).toHaveClass(/has-more-start/)
    await page.mouse.down()
    await page.mouse.move(x, y, { steps: 5 })
    await page.mouse.up()
    await expect(scroller).not.toHaveClass(/has-more-start/)
    expect(await page.evaluate(() => window.editorHarness.selectedDateCalls())).toEqual([])

    await first.click()
    expect(await page.evaluate(() => window.editorHarness.selectedDateCalls())).toEqual(['2026-01-02'])
  })

  test('shows mobile milestone fades only where more content can be scrolled', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-01-01',
      milestones: [
        { id: 'one', label: 'A memorable first milestone', date: '2026-01-01' },
        { id: 'two', label: 'A memorable second milestone', date: '2026-01-02' },
        { id: 'three', label: 'A memorable third milestone', date: '2026-01-03' },
      ],
    })

    const scroller = page.locator('.editor-meta-milestones')
    await expect(scroller).toHaveClass(/has-more-end/)
    await expect(scroller).not.toHaveClass(/has-more-start/)
    await scroller.evaluate(element => { element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2 })
    await expect(scroller).toHaveClass(/has-more-start/)
    await expect(scroller).toHaveClass(/has-more-end/)
    await scroller.evaluate(element => { element.scrollLeft = element.scrollWidth })
    await expect(scroller).toHaveClass(/has-more-start/)
    await expect(scroller).not.toHaveClass(/has-more-end/)

    await renderEditor(page, { date: '2026-01-01', milestones: [{ id: 'short', label: 'A', date: '2026-01-01' }] })
    await expect(scroller).not.toHaveClass(/has-more-start|has-more-end/)
  })

  test('shows enabled milestones regardless of distance from the selected date', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-01-01',
      milestones: [
        { id: 'birthday', label: 'Birthday', date: '2000-05-10' },
        { id: 'hidden', label: 'Hidden', date: '2000-05-11', showBadge: false },
      ],
    })

    const milestone = page.locator('.editor-meta-milestone')
    await expect(milestone).toHaveCount(1)
    await expect(milestone).toHaveText('🎀 Birthday (Year 26) in 129d')
  })

  test('opens the milestone entry by click or keyboard', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-01-01',
      milestones: [
        { id: 'birthday', label: 'Birthday', date: '2020-05-10' },
      ],
    })

    const anniversary = page.getByRole('button', { name: 'Open Birthday entry for 2026-05-10' })
    await anniversary.click()
    await anniversary.focus()
    await anniversary.press('Enter')

    expect(await page.evaluate(() => window.editorHarness.selectedDateCalls())).toEqual([
      '2026-05-10',
      '2026-05-10',
    ])
  })

  test('styles matching milestone badges as contained and other dates as outlined', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2020-05-10',
      milestones: [
        { id: 'birthday', label: 'Birthday', date: '2020-05-10' },
        { id: 'graduation', label: 'Graduation', date: '2020-05-11' },
      ],
    })

    const contained = page.getByRole('button', { name: 'Open Birthday entry for 2020-05-10' })
    const outlined = page.getByRole('button', { name: 'Open Graduation entry for 2020-05-11' })
    const containedStyles = await contained.evaluate(element => {
      const computed = getComputedStyle(element)
      return {
        backgroundColor: computed.backgroundColor,
        borderColor: computed.borderColor,
        borderWidth: computed.borderWidth,
        color: computed.color,
      }
    })
    const outlinedStyles = await outlined.evaluate(element => {
      const computed = getComputedStyle(element)
      return {
        backgroundColor: computed.backgroundColor,
        borderColor: computed.borderColor,
        borderWidth: computed.borderWidth,
        boxShadow: computed.boxShadow,
        cursor: computed.cursor,
      }
    })
    expect(containedStyles).toEqual({
      backgroundColor: 'rgb(38, 65, 94)',
      borderColor: 'rgb(38, 65, 94)',
      borderWidth: '1px',
      color: 'rgb(252, 251, 248)',
    })
    expect(outlinedStyles).toEqual({
      backgroundColor: 'rgba(0, 0, 0, 0)',
      borderColor: 'rgb(38, 65, 94)',
      borderWidth: '1px',
      boxShadow: 'none',
      cursor: 'pointer',
    })

    await outlined.hover()
    await expect.poll(() => outlined.evaluate(element => getComputedStyle(element).transform))
      .not.toBe('none')
  })

  test('shows at most five milestone badges at once', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-01-01',
      milestones: [
        { id: 'one', label: 'One', date: '2025-12-31' },
        { id: 'two', label: 'Two', date: '2026-01-01' },
        { id: 'three', label: 'Three', date: '2026-01-02' },
        { id: 'four', label: 'Four', date: '2026-02-01' },
        { id: 'five', label: 'Five', date: '2026-03-01' },
        { id: 'six', label: 'Six', date: '2026-04-01' },
      ],
    })

    await expect(page.locator('.editor-meta-milestone')).toHaveCount(5)
    await expect(page.locator('.editor-meta')).not.toContainText('Six')
  })

  test('shows days ago for saved past entries', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    const meta = page.locator('.editor-meta')
    await expect(meta).toBeVisible()
    await expect(meta).toContainText('days ago')
  })

  test('shows Today label for today with no content', async ({ page }) => {
    await loadHarness(page)
    const today = await page.evaluate(() => {
      const d = new Date()
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    await renderEditor(page, { date: today, initialContent: '', version: null })

    const meta = page.locator('.editor-meta')
    await expect(meta).toBeVisible()
    await expect(meta).toHaveText('Today')
  })

  test('shows Today label for today with content', async ({ page }) => {
    await loadHarness(page)
    const today = await page.evaluate(() => {
      const d = new Date()
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    await renderEditor(page, { date: today, initialContent: 'saved content', version: '1' })

    const meta = page.locator('.editor-meta')
    await expect(meta).toBeVisible()
    await expect(meta).toContainText('Today')
  })

  test('renders the Today label as an accent pill', async ({ page }) => {
    await loadHarness(page)
    const today = await page.evaluate(() => {
      const d = new Date()
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    await renderEditor(page, { date: today, initialContent: '', version: null })

    const pill = page.locator('.editor-meta-today')
    await expect(pill).toBeVisible()
    await expect(pill).toHaveText('Today')
    // Past/future labels stay plain text, so the pill must not appear for them
    await renderEditor(page, { date: '2026-04-15', initialContent: '', version: null })
    await expect(page.locator('.editor-meta-today')).toHaveCount(0)
  })

  test('shows days ago for past dates with content', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-04-15', initialContent: 'past content', version: '1' })

    const meta = page.locator('.editor-meta')
    await expect(meta).toBeVisible()
    await expect(meta).toContainText('days ago')
    await expect(meta).not.toContainText('Today')
  })

  test('shows days ago for past dates with no content', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-04-15', initialContent: '', version: null })

    const meta = page.locator('.editor-meta')
    await expect(meta).toBeVisible()
    await expect(meta).toContainText('days ago')
  })

  test('shows 1 day ago for yesterday with no content', async ({ page }) => {
    await loadHarness(page)
    const yesterday = await page.evaluate(() => {
      const d = new Date()
      d.setDate(d.getDate() - 1)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    await renderEditor(page, { date: yesterday, initialContent: '', version: null })

    const meta = page.locator('.editor-meta')
    await expect(meta).toBeVisible()
    await expect(meta).toHaveText('1 day ago')
  })

  test('shows 1 day ago for yesterday with content', async ({ page }) => {
    await loadHarness(page)
    const yesterday = await page.evaluate(() => {
      const d = new Date()
      d.setDate(d.getDate() - 1)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    await renderEditor(page, { date: yesterday, initialContent: 'yesterday content', version: '1' })

    const meta = page.locator('.editor-meta')
    await expect(meta).toBeVisible()
    await expect(meta).toContainText('1 day ago')
  })

  test('past dates beyond yesterday show days ago, not 1 day ago', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-04-14', initialContent: 'old content', version: '1' })

    const meta = page.locator('.editor-meta')
    await expect(meta).toBeVisible()
    await expect(meta).not.toHaveText('1 day ago')
    await expect(meta).toContainText('days ago')
  })

  test('shows days from now for future dates with no content', async ({ page }) => {
    await loadHarness(page)
    const tomorrow = await page.evaluate(() => {
      const d = new Date()
      d.setDate(d.getDate() + 1)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    await renderEditor(page, { date: tomorrow, initialContent: '', version: null })

    const meta = page.locator('.editor-meta')
    await expect(meta).toBeVisible()
    await expect(meta).toHaveText('1 day from now')
  })

  test('shows days from now for future dates with content', async ({ page }) => {
    await loadHarness(page)
    const tomorrow = await page.evaluate(() => {
      const d = new Date()
      d.setDate(d.getDate() + 1)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    await renderEditor(page, { date: tomorrow, initialContent: 'future content', version: '1' })

    const meta = page.locator('.editor-meta')
    await expect(meta).toBeVisible()
    await expect(meta).toContainText('1 day from now')
  })
})

test.describe('EntryEditor — Drive/S3 sync status badges', () => {
  type Page = import('@playwright/test').Page

  function routeS3Status(page: Page, status: 'disabled' | 'pending' | 'synced' | 'failed' | 'backfilling' | 'unconfirmed') {
    return page.route('**/fixtures/s3/entry-status', async route => {
      await route.fulfill({ json: { status } })
    })
  }

  test('shows the Google Drive badge for an already-saved entry', async ({ page }) => {
    await loadHarness(page)
    await routeS3Status(page, 'disabled')
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    const badge = page.getByTitle('Saved to Google Drive')
    await expect(badge).toBeVisible()
    await expect(badge).toHaveClass(/editor-meta-badge--synced/)
  })

  test('hides the Google Drive badge for a brand-new unsaved entry', async ({ page }) => {
    await loadHarness(page)
    await routeS3Status(page, 'disabled')
    await renderEditor(page, { date: '2026-05-02', initialContent: '', version: null })

    await expect(page.getByTitle('Saved to Google Drive')).toHaveCount(0)
  })

  test('shows no S3 badge when S3 backup is not configured', async ({ page }) => {
    await loadHarness(page)
    await routeS3Status(page, 'disabled')
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    await expect(page.getByTitle('Saved to Google Drive')).toBeVisible()
    // No S3-specific title (Syncing/Backed up/failed) or empty S3 slot ever
    // remains — only the Drive badge renders in .editor-meta-sync when S3 backup is disabled.
    await expect(page.locator('.editor-meta-sync .editor-meta-badge')).toHaveCount(1)
    await expect(page.locator('.editor-meta-s3-slot')).toHaveCount(0)
  })

  test('shows a pending S3 badge while the mirror status is inconclusive', async ({ page }) => {
    await loadHarness(page)
    await routeS3Status(page, 'pending')
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    const badge = page.getByTitle('Checking AWS backup status…')
    await expect(badge).toBeVisible()
    await expect(badge).toHaveClass(/editor-meta-badge--pending/)
    await expect(badge.locator('.editor-meta-badge-status')).toHaveClass(/editor-meta-badge-status--read/)
  })

  test('keeps the sync badges in place while the S3 status loads', async ({ page }) => {
    let releaseStatus!: () => void
    const statusReady = new Promise<void>(resolve => { releaseStatus = resolve })
    await loadHarness(page)
    await page.route('**/fixtures/s3/entry-status', async route => {
      await statusReady
      await route.fulfill({ json: { status: 'synced' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', s3BackupEnabled: true })

    const drive = page.getByTitle('Saved to Google Drive')
    await expect(drive).toBeVisible()
    await expect(page.getByTitle('Checking AWS backup status…')).toBeVisible()
    await expect.poll(() => page.locator('.editor-meta-drive-slot').evaluate(el => getComputedStyle(el).transform)).toBe('none')
    const before = await drive.boundingBox()
    const syncBefore = await page.locator('.editor-meta-sync').boundingBox()
    releaseStatus()
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()
    const after = await drive.boundingBox()
    const syncAfter = await page.locator('.editor-meta-sync').boundingBox()
    expect(after).toEqual(before)
    expect(syncAfter).toEqual(syncBefore)
  })

  test('does not shift the Google Drive badge or textarea when S3 resolves to disabled or while editing and saving', async ({ page }) => {
    let releaseStatus!: () => void
    const statusReady = new Promise<void>(resolve => { releaseStatus = resolve })
    await loadHarness(page)
    await page.route('**/fixtures/s3/entry-status', async route => {
      await statusReady
      await route.fulfill({ json: { status: 'disabled' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    const drive = page.getByTitle('Saved to Google Drive')
    const textarea = page.locator('textarea.editor-textarea')
    await expect(drive).toBeVisible()
    await expect(page.locator('.editor-meta-s3-slot')).toHaveCount(0)
    await expect.poll(() => page.locator('.editor-meta-drive-slot').evaluate(el => getComputedStyle(el).transform)).toBe('none')
    await expect.poll(() => textarea.evaluate(el => getComputedStyle(el).transform)).toBe('none')

    const driveBefore = await drive.boundingBox()
    const textareaBefore = await textarea.boundingBox()

    releaseStatus()
    await expect(page.locator('.editor-meta-s3-slot')).toHaveCount(0)

    const driveAfterDisabled = await drive.boundingBox()
    const textareaAfterDisabled = await textarea.boundingBox()
    expect(driveAfterDisabled).toEqual(driveBefore)
    expect(textareaAfterDisabled?.y).toBe(textareaBefore?.y)

    await textarea.fill('edited content')
    await expect(page.locator('.editor-save-status')).toBeVisible()
    await expect(page.locator('.editor-save-status')).toHaveAttribute('data-phase', 'waiting')
    const textareaWhileDirty = await textarea.boundingBox()
    expect(textareaWhileDirty?.y).toBe(textareaBefore?.y)

    await page.locator('button.btn-save').click()
    await expect(drive).toBeVisible()
    await expect.poll(() => page.locator('.editor-meta-drive-slot').evaluate(el => getComputedStyle(el).transform)).toBe('none')
    await expect.poll(() => page.locator('.editor-drive-status').evaluate(el =>
      el.getAnimations().length === 0 && getComputedStyle(el).opacity === '1'
    )).toBe(true)
    expect(await drive.boundingBox()).toEqual(driveBefore)
    const textareaAfterSave = await textarea.boundingBox()
    expect(textareaAfterSave?.y).toBe(textareaBefore?.y)
  })

  test('clears the synced S3 badge after deleting the entry', async ({ page }) => {
    // Regression test: confirmDelete cleared baseVersion (hiding the Drive badge)
    // but never touched s3Status, so a synced badge for the now-deleted entry kept
    // rendering — the S3 badge (unlike the Drive one) had no guard tying it to
    // baseVersion, and nothing reset it on delete.
    await loadHarness(page)
    await routeS3Status(page, 'synced')
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()

    await page.getByRole('button', { name: 'More options' }).click()
    await page.locator('.more-menu-delete').click()
    await page.locator('.delete-modal-input').fill('confirm')
    await page.locator('.delete-modal-actions .btn-delete').click()
    await expect(page.locator('.delete-dialog')).toHaveCount(0)

    await expect(page.getByTitle('Backed up to AWS')).toHaveCount(0)
    await expect(page.locator('.editor-meta-badge--synced')).toHaveCount(0)
  })

  test('re-polls S3 status for freshly-pulled content after a cross-tab refresh, instead of keeping the old version badge', async ({ page }) => {
    // Regression test: loadFreshEntry (the silent refresh triggered by another tab's
    // save, via refreshSignal) swapped in the new version's content/baseVersion but
    // never touched s3Status, so the badge kept showing the *previous* version's
    // status (e.g. still 'synced') even though the freshly-pulled version had never
    // actually been checked.
    await loadHarness(page)
    await page.route('**/fixtures/s3/entry-status', async route => {
      const version = (route.request().postDataJSON() as { version?: string } | null)?.version ?? null
      await route.fulfill({ json: { status: version === '1' ? 'synced' : 'pending' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()

    // Simulate another tab saving a newer version of this same date, then the
    // DIARY_UPDATED-driven silent refresh this tab would run in response.
    await page.evaluate(() => window.editorHarness.setContentForDate('2026-05-01', 'updated elsewhere', '2'))
    await page.evaluate(() => window.editorHarness.setRefreshSignal(1))

    await expect(page.locator('textarea.editor-textarea')).toHaveValue('updated elsewhere')
    await expect(page.getByTitle('Checking AWS backup status…')).toBeVisible()
    await expect(page.getByTitle('Backed up to AWS')).toHaveCount(0)
  })

  test('re-polls S3 status for the new version after auto-merging a conflicting remote entry', async ({ page }) => {
    await loadHarness(page)
    await page.route('**/fixtures/s3/entry-status', async route => {
      const version = (route.request().postDataJSON() as { version?: string } | null)?.version ?? null
      await route.fulfill({ json: { status: version === '1' ? 'synced' : 'pending' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'base', version: '1', saveReject: 'conflict', autoSave: false })
    await page.evaluate(() => window.editorHarness.setConflictRemote('base\nremote edit', '99'))
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()

    await page.fill('textarea.editor-textarea', 'base\nlocal edit')
    await page.locator('button.btn-save').click()
    await expect(page.getByText('Merged changes from another device')).toBeVisible()

    // The harness's onSave mock always returns version '2' regardless of input.
    await expect(page.getByTitle('Syncing to AWS…')).toBeVisible()
    await expect(page.getByTitle('Backed up to AWS')).toHaveCount(0)
  })

  test('re-polls S3 status for the new version after a reauth-triggered retry save lands', async ({ page }) => {
    // Regression test: the reauth effect (fires when a save that failed on session
    // expiry is retried and lands via reauthSaveResult) updated baseVersion/savedText
    // but never re-polled S3 status, so the badge kept describing the pre-reauth
    // version even though a brand-new mirror had just been scheduled server-side.
    await loadHarness(page)
    await page.route('**/fixtures/s3/entry-status', async route => {
      const version = (route.request().postDataJSON() as { version?: string } | null)?.version ?? null
      await route.fulfill({ json: { status: version === '1' ? 'synced' : 'pending' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()

    await page.evaluate(() => window.editorHarness.setReauthSaveResult({
      entry: { date: '2026-05-01', content: 'saved content' },
      meta: { id: 'file-1', name: 'diary-2026-05-01.txt', version: '2' },
    }))

    await expect(page.getByTitle('Syncing to AWS…')).toBeVisible()
    await expect(page.getByTitle('Backed up to AWS')).toHaveCount(0)
  })

  test('shows a synced S3 badge once the mirror catches up after a save', async ({ page }) => {
    await loadHarness(page)
    // No initial poll fires (no baseVersion yet), so this only governs the
    // post-save check — see the s3DisabledRef short-circuit in EntryEditor.tsx.
    await routeS3Status(page, 'synced')
    await renderEditor(page, { date: '2026-05-01', initialContent: 'draft', version: null, autoSave: false })

    await page.fill('textarea.editor-textarea', 'draft saved to s3')
    await page.keyboard.press('Control+S')
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)

    const badge = page.getByTitle('Backed up to AWS')
    await expect(badge).toBeVisible()
    await expect(badge).toHaveClass(/editor-meta-badge--synced/)
  })

  test('anchors the save-scoped poll\'s `since` to the server-reported modifiedTime, not the local clock (immune to client clock skew)', async ({ page }) => {
    // Regression test: attemptStartedAt used to be captured via new Date().toISOString()
    // right after the Drive save resolved — a client clock reading. If the browser's
    // clock is skewed relative to the server (a real-world occurrence, not hypothetical),
    // `since` would be anchored to the wrong instant, throwing off both the
    // PENDING_GRACE_MS window and freshSaveError's timestamp comparison on the server
    // (functions/api/s3/entry-status/[date].ts). saved.meta.modifiedTime is stamped by
    // Drive itself server-side, so anchoring `since` to it instead is immune to
    // whatever the browser's own clock happens to read.
    await page.clock.install({ time: new Date('2030-01-01T00:00:00.000Z') })
    await loadHarness(page)

    const sinceValues: (string | null)[] = []
    await page.route('**/fixtures/s3/entry-status', async route => {
      sinceValues.push((route.request().postDataJSON() as { since?: string } | null)?.since ?? null)
      await route.fulfill({ json: { status: 'pending' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'draft', version: null, autoSave: false })
    await page.evaluate(() => window.editorHarness.setSaveModifiedTime('2020-06-15T09:30:00.000Z'))

    await page.fill('textarea.editor-textarea', 'draft saved under a skewed client clock')
    await page.keyboard.press('Control+S')
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)
    await expect.poll(() => sinceValues.length).toBeGreaterThan(0)

    expect(sinceValues[0]).toBe('2020-06-15T09:30:00.000Z')
  })

  test('does not clobber the save-scoped poll with a false unconfirmed badge when knownDates updates right after saving a brand-new date', async ({ page }) => {
    // Regression test: saving a date not yet in knownDates (e.g. the first save
    // of a brand-new entry) causes the parent's knownDates set to gain that date
    // moments later, which used to re-run EntryEditor's load effect for the same
    // date (dateKnownAbsent flips false→true→false) — invalidating the good
    // `since`-scoped poll started by save() and replacing it with a since-less
    // one, which the server answers with an immediate 'unconfirmed' regardless
    // of how recently the mirror was kicked off.
    await loadHarness(page)
    let requestCount = 0
    await page.route('**/fixtures/s3/entry-status', async route => {
      requestCount++
      const since = (route.request().postDataJSON() as { since?: string } | null)?.since ?? null
      await route.fulfill({ json: { status: since ? 'pending' : 'unconfirmed' } })
    })
    await renderEditor(page, {
      date: '2026-05-01', initialContent: '', version: null, autoSave: false,
      knownDates: [], diaryListLoaded: true,
    })

    await page.fill('textarea.editor-textarea', 'brand new entry')
    await page.keyboard.press('Control+S')
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)
    await expect.poll(() => requestCount).toBeGreaterThan(0)

    // Simulate the parent's knownDates set updating for this date right after
    // save, as it would once the cache reflects the newly-saved entry.
    await page.evaluate(d => window.editorHarness.setKnownDates([d]), '2026-05-01')
    // Give any (buggy) re-triggered poll a moment to land — asserting only
    // toBeVisible right after the flip is racy, since Playwright's auto-retry
    // would pass on transiently observing the correct badge before a later
    // request flips it to unconfirmed. Long enough to outlast pollS3Status's
    // one-soft-retry grace for a since-less 'unconfirmed' (one extra ~1s round
    // trip — see S3_POLL_DELAYS_MS[0]) so a reintroduced regression would still
    // be caught here rather than being masked by that grace window.
    await page.waitForTimeout(1600)

    const badge = page.getByTitle('Syncing to AWS…')
    await expect(badge).toBeVisible()
    await expect(badge).toHaveClass(/editor-meta-badge--pending/)
    await expect(badge.locator('.editor-meta-badge-status')).toHaveClass(/editor-meta-badge-status--write/)
    await expect(page.locator('.editor-meta-badge--unconfirmed')).toHaveCount(0)
  })

  test('shows a failed S3 badge when the mirror reports a sync error', async ({ page }) => {
    await loadHarness(page)
    await routeS3Status(page, 'failed')
    await renderEditor(page, { date: '2026-05-01', initialContent: 'draft', version: null, autoSave: false })

    await page.fill('textarea.editor-textarea', 'draft that fails to mirror')
    await page.keyboard.press('Control+S')
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)

    const badge = page.getByTitle('AWS backup failed — tap to retry')
    await expect(badge).toBeVisible()
    await expect(badge).toHaveClass(/editor-meta-badge--failed/)
  })

  test('clicking the failed S3 badge shows a spinner while retrying, then refreshes to synced', async ({ page }) => {
    await loadHarness(page)
    let resyncRequests = 0
    let backedUp = false
    let resolveResync: (() => void) | undefined
    const resyncGate = new Promise<void>(resolve => { resolveResync = resolve })
    await page.route('**/fixtures/s3/entry-status', async route => {
      await route.fulfill({ json: { status: backedUp ? 'synced' : 'failed', error: backedUp ? undefined : 'boom' } })
    })
    await page.route('**/fixtures/s3/entry-resync', async route => {
      expect(route.request().method()).toBe('POST')
      resyncRequests++
      await resyncGate
      backedUp = true
      await route.fulfill({ json: { ok: true } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    // Class-based locator, not title-based: the title changes to the
    // 'retrying' label once busy, which would leave a getByTitle locator
    // pointed at a selector that no longer matches anything.
    const badge = page.locator('.editor-meta-badge--failed')
    await expect(badge).toHaveAttribute('title', 'AWS backup failed — tap to retry')
    await badge.click()

    await expect(badge).toHaveAttribute('aria-busy', 'true')
    await expect(badge).toHaveAttribute('title', 'Retrying backup…')
    await expect(badge.locator('.btn-saving-spinner')).toBeVisible()

    resolveResync!()
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()
    expect(resyncRequests).toBe(1)
  })

  test('navigating away mid-retry does not leave the new date busy or get its badge stomped once the old retry lands', async ({ page }) => {
    await loadHarness(page)
    const statusRequestDates: string[] = []
    let resolveResync: (() => void) | undefined
    const resyncGate = new Promise<void>(resolve => { resolveResync = resolve })
    let resyncDate: string | null = null

    await page.route('**/fixtures/s3/entry-status', async route => {
      const date = (route.request().postDataJSON() as { date?: string } | null)?.date
      statusRequestDates.push(date ?? '')
      // 05-01 is mid-retry throughout; 05-02 is already synced.
      await route.fulfill({ json: { status: date === '2026-05-02' ? 'synced' : 'failed' } })
    })
    await page.route('**/fixtures/s3/entry-resync', async route => {
      resyncDate = (route.request().postDataJSON() as { date?: string } | null)?.date ?? null
      await resyncGate
      await route.fulfill({ json: { ok: true } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    const badgeA = page.locator('.editor-meta-badge--failed')
    await expect(badgeA).toBeVisible()
    await badgeA.click()
    await expect(badgeA).toHaveAttribute('aria-busy', 'true')
    await expect.poll(() => resyncDate).toBe('2026-05-01')

    // Navigate to a second, already-synced date while the 05-01 retry is
    // still pending (resyncGate not yet resolved).
    await page.evaluate(() => window.editorHarness.setContentForDate('2026-05-02', 'other content', '5'))
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))

    const syncedBadge = page.getByTitle('Backed up to AWS')
    await expect(syncedBadge).toBeVisible()
    await expect(syncedBadge).not.toHaveAttribute('aria-busy', 'true')
    await expect(page.locator('.btn-saving-spinner')).toHaveCount(0)

    const statusRequestsBeforeLanding = statusRequestDates.length

    // Let the stale 05-01 retry finally land — it must not re-poll (and thus
    // must not overwrite) the now-open 05-02 badge.
    resolveResync!()
    await page.waitForTimeout(200)
    await expect(syncedBadge).toBeVisible()
    expect(statusRequestDates.length).toBe(statusRequestsBeforeLanding)
  })

  test('shows a backfilling S3 badge (visually a spinner, like pending) while a backfill is actively working toward this date', async ({ page }) => {
    await loadHarness(page)
    await routeS3Status(page, 'backfilling')
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    // Shares the "Syncing to AWS…" title with 'pending' — only the badge class
    // differs — because both mean "keep waiting", just via different retry logic.
    const badge = page.getByTitle('Syncing to AWS…')
    await expect(badge).toBeVisible()
    await expect(badge).toHaveClass(/editor-meta-badge--backfilling/)
  })

  test('keeps polling on a slow cadence while backfilling, well past the old bounded pending retry cutoff, until it resolves', async ({ page }) => {
    // Regression test: entry-status used to return a blind 'pending' while a
    // backfill was still working toward this date, and the editor gave up
    // polling after ~16.5s total (S3_POLL_DELAYS_MS: 1500+3000+5000+7000),
    // stranding the badge on a spinner forever. 'backfilling' now keeps the
    // editor polling with increasing delays while the worker is active.
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    let requestCount = 0
    await page.route('**/fixtures/s3/entry-status', async route => {
      requestCount++
      await route.fulfill({ json: { status: requestCount < 4 ? 'backfilling' : 'synced' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    await expect(page.locator('.editor-meta-badge--backfilling')).toBeVisible()
    await expect.poll(() => requestCount).toBe(1)

    await page.clock.fastForward(8000)
    await expect.poll(() => requestCount).toBe(2)
    await expect(page.locator('.editor-meta-badge--backfilling')).toBeVisible()

    await page.clock.fastForward(15000)
    await expect.poll(() => requestCount).toBe(3)
    await expect(page.locator('.editor-meta-badge--backfilling')).toBeVisible()

    await page.clock.fastForward(30000)
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()
  })

  test('reaches a retryable unconfirmed state instead of a stuck spinner when the mirror outlasts the old poll cutoff', async ({ page }) => {
    // Regression test: S3_POLL_DELAYS_MS used to sum to ~16.5s while the server's
    // PENDING_GRACE_MS grace window is ~20s (functions/api/s3/entry-status/[date].ts)
    // — a fast save's last poll could land inside the still-active grace window,
    // see 'pending', and give up (pending offers no tap-to-retry), stranding the
    // badge on a spinner forever. The client schedule now outlasts the server's
    // grace window (~27s total) so it always reaches a retryable terminal state.
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    let requestCount = 0
    let resyncRequests = 0
    let resolveResync: (() => void) | undefined
    const resyncGate = new Promise<void>(resolve => { resolveResync = resolve })
    await page.route('**/fixtures/s3/entry-resync', async route => {
      resyncRequests++
      await resyncGate
      await route.fulfill({ json: { ok: true } })
    })
    await page.route('**/fixtures/s3/entry-status', async route => {
      requestCount++
      // The old schedule's 5th (and final) request landed at t=16500ms, still
      // inside the grace window — simulate that by staying 'pending' through
      // the 5th request and only flipping once a later request (only reachable
      // under the new, longer schedule) arrives.
      await route.fulfill({ json: { status: requestCount <= 5 ? 'pending' : 'unconfirmed' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    await expect.poll(() => requestCount).toBe(1)
    await page.clock.fastForward(1000)
    await expect.poll(() => requestCount).toBe(2)
    await page.clock.fastForward(2000)
    await expect.poll(() => requestCount).toBe(3)
    await page.clock.fastForward(3000)
    await expect.poll(() => requestCount).toBe(4)
    await page.clock.fastForward(5000)
    await expect.poll(() => requestCount).toBe(5)
    // Matches the old cutoff exactly — under the old schedule, polling would
    // have already stopped here, forever.
    await expect(page.locator('.editor-meta-badge--pending')).toBeVisible()

    await page.clock.fastForward(7000)
    await expect.poll(() => requestCount).toBe(6)
    // A since-less check reporting a real 'unconfirmed' gets one soft retry
    // before it's treated as terminal (see pollS3Status) — still 'pending'
    // (not yet the tappable 'unconfirmed' badge) until that retry lands too.
    await expect(page.locator('.editor-meta-badge--pending')).toBeVisible()

    await page.clock.fastForward(1000)
    await expect.poll(() => requestCount).toBe(7)
    await expect.poll(() => resyncRequests).toBe(1)
    await expect(page.locator('.editor-meta-badge--pending')).toBeVisible()

    // After the automatic re-mirror, the new since-less check gets its own
    // soft retry before reporting that the backup is still unconfirmed.
    resolveResync?.()
    await expect.poll(() => requestCount).toBe(8)
    await page.clock.fastForward(1000)
    await expect(page.locator('.editor-meta-badge--unconfirmed')).toBeVisible()
    expect(requestCount).toBe(9)
  })

  test('a since-less open check recovers to synced if a single unconfirmed answer was just a transient blip', async ({ page }) => {
    // A plain open has no grace window to fall back on server-side (unlike a
    // save), so a genuine but momentarily-wrong 'unconfirmed' read would
    // otherwise turn into a permanent, alarming badge on nothing more than one
    // read's bad luck. pollS3Status gives it one more check before treating it
    // as terminal.
    await loadHarness(page)
    let requestCount = 0
    await page.route('**/fixtures/s3/entry-status', async route => {
      requestCount++
      await route.fulfill({ json: { status: requestCount === 1 ? 'unconfirmed' : 'synced' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()
    await expect(page.locator('.editor-meta-badge--unconfirmed')).toHaveCount(0)
    expect(requestCount).toBe(2)
  })

  test('a since-less open check still lands on a terminal unconfirmed badge after its one retry also comes back unconfirmed', async ({ page }) => {
    await loadHarness(page)
    let requestCount = 0
    await page.route('**/fixtures/s3/entry-status', async route => {
      requestCount++
      await route.fulfill({ json: { status: 'unconfirmed' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    const badge = page.getByTitle('Not backed up yet — tap to retry')
    await expect(badge).toBeVisible()
    await expect(badge).toHaveClass(/editor-meta-badge--unconfirmed/)
    expect(requestCount).toBe(4)
  })

  test('shows an unconfirmed S3 badge when nothing is actively working toward backing up this date', async ({ page }) => {
    await loadHarness(page)
    await routeS3Status(page, 'unconfirmed')
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    const badge = page.getByTitle('Not backed up yet — tap to retry')
    await expect(badge).toBeVisible()
    await expect(badge).toHaveClass(/editor-meta-badge--unconfirmed/)
  })

  test('clicking the unconfirmed S3 badge shows a spinner while retrying, then refreshes to synced', async ({ page }) => {
    await loadHarness(page)
    let resyncRequests = 0
    let backedUp = false
    let resolveResync: (() => void) | undefined
    const resyncGate = new Promise<void>(resolve => { resolveResync = resolve })
    await page.route('**/fixtures/s3/entry-status', async route => {
      await route.fulfill({ json: { status: backedUp ? 'synced' : 'unconfirmed' } })
    })
    await page.route('**/fixtures/s3/entry-resync', async route => {
      expect(route.request().method()).toBe('POST')
      resyncRequests++
      if (resyncRequests === 1) {
        await route.fulfill({ status: 502, json: { error: 'Temporary failure' } })
        return
      }
      await resyncGate
      backedUp = true
      await route.fulfill({ json: { ok: true } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    // Class-based locator, not title-based: the title changes to the
    // 'retrying' label once busy, which would leave a getByTitle locator
    // pointed at a selector that no longer matches anything.
    const badge = page.locator('.editor-meta-badge--unconfirmed')
    await expect(badge).toHaveAttribute('title', 'Not backed up yet — tap to retry')
    await badge.click()

    await expect(badge).toHaveAttribute('aria-busy', 'true')
    await expect(badge).toHaveAttribute('title', 'Retrying backup…')
    await expect(badge.locator('.btn-saving-spinner')).toBeVisible()

    resolveResync!()
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()
    expect(resyncRequests).toBe(2)
  })

  test('automatically backs up an unconfirmed entry when it is opened', async ({ page }) => {
    await loadHarness(page)
    let backedUp = false
    let retries = 0
    await page.route('**/fixtures/s3/entry-status', async route => {
      await route.fulfill({ json: { status: backedUp ? 'synced' : 'unconfirmed' } })
    })
    await page.route('**/fixtures/s3/entry-resync', async route => {
      retries++
      backedUp = true
      await route.fulfill({ json: { ok: true } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()
    expect(retries).toBe(1)
  })

  test('automatically retries once, without any user interaction, when a save-scoped check comes back unconfirmed', async ({ page }) => {
    await loadHarness(page)
    let resyncRequests = 0
    let backedUp = false
    let resolveResync: (() => void) | undefined
    const resyncGate = new Promise<void>(resolve => { resolveResync = resolve })
    await page.route('**/fixtures/s3/entry-status', async route => {
      await route.fulfill({ json: { status: backedUp ? 'synced' : 'unconfirmed' } })
    })
    await page.route('**/fixtures/s3/entry-resync', async route => {
      expect(route.request().method()).toBe('POST')
      resyncRequests++
      await resyncGate
      backedUp = true
      await route.fulfill({ json: { ok: true } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await page.fill('textarea.editor-textarea', 'edited content')
    await page.keyboard.press('Control+S')
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)

    // The retry fires on its own — nothing in this test ever clicks a badge —
    // and while it's gated open the badge must not show the terminal,
    // tappable 'unconfirmed' state; that would defeat the point of retrying
    // silently before ever nagging the user.
    await expect.poll(() => resyncRequests).toBe(1)
    await expect(page.locator('.editor-meta-badge--unconfirmed')).toHaveCount(0)

    resolveResync!()
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()
    expect(resyncRequests).toBe(1)
  })

  test('does not fire a second automatic retry for a save that resolves to the same S3-mirrored version as a prior save', async ({ page }) => {
    await loadHarness(page)
    let resyncRequests = 0
    await page.route('**/fixtures/s3/entry-status', async route => {
      await route.fulfill({ json: { status: 'unconfirmed' } })
    })
    await page.route('**/fixtures/s3/entry-resync', async route => {
      resyncRequests++
      await route.fulfill({ json: { ok: true } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await page.fill('textarea.editor-textarea', 'first edit')
    await page.keyboard.press('Control+S')
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)
    await expect(page.getByTitle('Not backed up yet — tap to retry')).toBeVisible()
    expect(resyncRequests).toBe(1)

    // The harness's onSave always resolves to version '2' regardless of call
    // count (see entryEditorHarness.tsx) — so this second save lands on the
    // exact same Drive version the first save's auto-retry already covered,
    // and must not spend a second automatic attempt on it.
    await page.fill('textarea.editor-textarea', 'second edit')
    await page.keyboard.press('Control+S')
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(2)
    await expect(page.getByTitle('Not backed up yet — tap to retry')).toBeVisible()
    expect(resyncRequests).toBe(1)
  })

  test('a failed automatic retry after a save does not fire a plain-open stale-entry signal', async ({ page }) => {
    // Regression test: the since-less re-poll issued right after the automatic
    // retry (itself triggered by the save-scoped poll coming back unconfirmed)
    // looks identical — no `since` — to a genuine plain-open poll. Without the
    // pollS3Status `staleDetect` guard, a *failed* retry landing on
    // 'unconfirmed' here would wrongly fire the account-wide auto-resync
    // signal meant only for entries that were simply opened and never had any
    // save/retry attempt at all.
    await loadHarness(page)
    let resyncRequests = 0
    await page.route('**/fixtures/s3/entry-status', async route => {
      const since = (route.request().postDataJSON() as { since?: string } | null)?.since ?? null
      await route.fulfill({ json: { status: since || resyncRequests > 0 ? 'unconfirmed' : 'synced' } })
    })
    await page.route('**/fixtures/s3/entry-resync', async route => {
      resyncRequests++
      await route.fulfill({ status: 502, json: { ok: false, error: 'Temporary failure' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    // Keep the initial open synced so only the save triggers an automatic retry.
    await expect(page.getByTitle('Backed up to AWS')).toBeVisible()

    await page.fill('textarea.editor-textarea', 'edited content')
    await page.keyboard.press('Control+S')
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(1)
    await expect(page.getByTitle('Not backed up yet — tap to retry')).toBeVisible()

    expect(resyncRequests).toBe(1)
  })

  test('a failed manual retry does not fire a plain-open stale-entry signal either', async ({ page }) => {
    await loadHarness(page)
    let statusRequests = 0
    await page.route('**/fixtures/s3/entry-status', async route => {
      statusRequests++
      await route.fulfill({ json: { status: 'unconfirmed' } })
    })
    let resyncRequests = 0
    let resolveResync!: () => void
    const resyncGate = new Promise<void>(resolve => { resolveResync = resolve })
    await page.route('**/fixtures/s3/entry-resync', async route => {
      resyncRequests++
      if (resyncRequests === 2) await resyncGate
      await route.fulfill({ status: 502, json: { ok: false, error: 'Temporary failure' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    const badge = page.locator('.editor-meta-badge--unconfirmed')
    await expect(badge).toBeVisible()
    // The open-path automatic retry finishes before the manual retry is offered.
    expect(resyncRequests).toBe(1)

    await badge.click()
    await expect(badge).toHaveAttribute('aria-busy', 'true')
    await expect.poll(() => resyncRequests).toBe(2)
    resolveResync()
    await expect.poll(() => statusRequests).toBe(6)
    await expect(badge).toBeVisible()
    await expect(badge).not.toHaveAttribute('aria-busy', 'true')
  })

  test('does not report a stale entry after the automatic retry on open fails', async ({ page }) => {
    await loadHarness(page)
    await routeS3Status(page, 'unconfirmed')
    let resyncRequests = 0
    await page.route('**/fixtures/s3/entry-resync', async route => {
      resyncRequests++
      await route.fulfill({ status: 502, json: { ok: false, error: 'Temporary failure' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    const badge = page.getByTitle('Not backed up yet — tap to retry')
    await expect(badge).toBeVisible()
    expect(resyncRequests).toBe(1)
  })

  test('does not report a stale entry on client-side poll exhaustion', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    let requestCount = 0
    await page.route('**/fixtures/s3/entry-status', async route => {
      requestCount++
      // Genuinely, persistently 'pending' — the server never actually says
      // 'unconfirmed'; only the client's own bounded schedule gives up.
      await route.fulfill({ json: { status: 'pending' } })
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1' })

    await expect.poll(() => requestCount).toBe(1)
    await page.clock.fastForward(1000)
    await expect.poll(() => requestCount).toBe(2)
    await page.clock.fastForward(2000)
    await expect.poll(() => requestCount).toBe(3)
    await page.clock.fastForward(3000)
    await expect.poll(() => requestCount).toBe(4)
    await page.clock.fastForward(5000)
    await expect.poll(() => requestCount).toBe(5)
    await page.clock.fastForward(7000)
    await expect.poll(() => requestCount).toBe(6)
    await expect(page.locator('.editor-meta-badge--pending')).toBeVisible()

    // The 7th attempt (i=6) is where S3_POLL_DELAYS_MS's schedule is finally
    // exhausted, synthesizing 'unverified' locally for the badge.
    await page.clock.fastForward(9000)
    await expect.poll(() => requestCount).toBe(7)
    await expect(page.locator('.editor-meta-badge--unverified')).toBeVisible()
  })
})

test.describe('EntryEditor — unsaved indicator', () => {
  test('unsaved label is absent when content is clean', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await expect(page.locator('.editor-save-status')).toHaveClass(/sr-only/)
  })

  test('unsaved label appears when user types unsaved changes', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await page.fill('textarea.editor-textarea', 'edited content')

    const status = page.locator('.editor-save-status')
    await expect(status).toBeVisible()
    await expect(status).toHaveAttribute('data-phase', 'waiting')
    await expect(status).toHaveText('Editing')
    await expect(status.locator('.editor-save-dot--waiting')).toBeVisible()
  })

  test('auto-save shows editing without a manual save button while waiting', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: true })

    await page.fill('textarea.editor-textarea', 'edited content')

    const status = page.locator('.editor-save-status')
    await expect(status).toHaveAttribute('data-phase', 'waiting')
    await expect(status).toBeVisible()
    await expect(status).toHaveText('Editing')
    await expect(page.getByRole('button', { name: 'Save now' })).toHaveCount(0)
  })

  test('auto-save stays on Editing instead of flipping to Saved on device only while waiting to sync', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await clearDraftDb(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: true, token: 'tok' })

    await page.fill('textarea.editor-textarea', 'edited content')
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)))
    await page.clock.fastForward(1600)

    await expect.poll(() => getDrafts(page)).toMatchObject([
      { owner: 'test@example.com', date: '2026-05-01', content: 'edited content' },
    ])
    const status = page.locator('.editor-save-status')
    await expect(status).toHaveAttribute('data-phase', 'waiting')
    await expect(status).toHaveText('Editing')
  })

  test('manual mode keeps Editing during brief pauses while still persisting the recovery draft, then settles to Saved on device only', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await clearDraftDb(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false, token: 'tok' })

    const textarea = page.locator('textarea.editor-textarea')
    const status = page.locator('.editor-save-status')

    await textarea.fill('first pause')
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)))
    await page.clock.fastForward(600)

    await expect.poll(() => getDrafts(page)).toMatchObject([
      { owner: 'test@example.com', date: '2026-05-01', content: 'first pause' },
    ])
    await expect(status).toHaveAttribute('data-phase', 'waiting')
    await expect(status).toHaveText('Editing')

    await page.clock.fastForward(1000)
    await expect(status).toHaveAttribute('data-phase', 'local')
    await expect(status).toHaveText('Draft saved (not synced)')
  })

  test('unsaved label disappears after saving', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await page.fill('textarea.editor-textarea', 'edited content')
    await expect(page.locator('.editor-save-status')).toBeVisible()

    await page.locator('button.btn-save').click()
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()

    await expect(page.locator('.editor-save-status')).toHaveClass(/sr-only/)
  })

  test('manual save shows inline save failure and retry action in editor-save-status without duplicating editor-status-line', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false, saveReject: 'error' })

    await page.fill('textarea.editor-textarea', 'edited content')
    await page.locator('button.btn-save').click()

    const status = page.locator('.editor-save-status')
    await expect(status).toBeVisible()
    await expect(status).toHaveAttribute('data-phase', 'error')
    await expect(status).toHaveText('Save failed.')
    await expect(page.locator('.editor-meta').getByRole('button', { name: 'Retry' })).toBeVisible()
    await expect(page.locator('.editor-status-line')).toHaveCount(0)
  })
})

const TRANSPARENT = 'rgba(0, 0, 0, 0)'

test.describe('EntryEditor — save button appearance', () => {
  test('mobile leaves room for milestones through local and Drive saves', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await page.addInitScript(() => localStorage.setItem('linger_language', 'ja'))
    await loadHarness(page)
    await renderEditor(page, {
      token: 'tok', autoSave: false,
      milestones: [{ id: 'one', label: '記念日', date: '2026-05-01' }],
    })
    const status = page.locator('.editor-save-status')
    const milestones = page.locator('.editor-meta-milestones')
    const checkSpace = async () => {
      const rect = await milestones.boundingBox()
      const end = await page.locator('.editor-meta-end').boundingBox()
      expect(rect!.width).toBeGreaterThanOrEqual(120)
      expect(rect!.x + rect!.width).toBeLessThanOrEqual(end!.x)
      expect(end!.y).toBeLessThan(rect!.y + rect!.height)
    }

    await page.locator('textarea.editor-textarea').fill('下書き')
    await expect(status).toHaveText('下書き保存済（未同期）')
    await expect(status.locator('.editor-save-device')).toHaveCSS('width', '19px')
    await checkSpace()
    await page.evaluate(() => window.editorHarness.blockSave())
    await page.locator('button.btn-save').click()
    await expect(status).toHaveText('端末に保存済み')
    await expect(status.locator('.editor-save-device')).toBeVisible()
    await expect(page.getByLabel('Google Drive に同期中…')).toBeVisible()
    await checkSpace()
    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect(page.getByLabel('Google Drive に保存済み')).toBeVisible()
    await expect(page.locator('.editor-drive-status')).toBeHidden()
    await checkSpace()
  })

  test('mobile keeps the Japanese local draft label on one line as saving starts', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await page.addInitScript(() => localStorage.setItem('linger_language', 'ja'))
    await loadHarness(page)
    await renderEditor(page, { token: 'tok', autoSave: false })
    await page.locator('textarea.editor-textarea').fill('下書き')
    const status = page.locator('.editor-save-status')
    await expect(status).toHaveText('下書き保存済（未同期）')

    // Capture the outgoing label before its short fade finishes.
    const sizes = await status.locator('.editor-save-status-slot').evaluate(async slot => {
      await document.fonts.ready
      window.editorHarness.blockSave()
      const before = slot.getBoundingClientRect()
      const exiting = new Promise<DOMRect>(resolve => {
        const observer = new MutationObserver(() => {
          if (!slot.classList.contains('editor-save-status-slot--exiting')) return
          observer.disconnect()
          resolve(slot.getBoundingClientRect())
        })
        observer.observe(slot, { attributes: true, attributeFilter: ['class'] })
      })
      document.querySelector<HTMLButtonElement>('button.btn-save')!.click()
      const after = await exiting
      return { before: [before.width, before.height], after: [after.width, after.height] }
    })
    expect(sizes.after).toEqual(sizes.before)
    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect(status).toHaveAttribute('data-phase', 'saved')
  })

  test('mobile reveals and hides local save label when icon-only status is tapped', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await page.addInitScript(() => localStorage.setItem('linger_language', 'ja'))
    await loadHarness(page)
    await renderEditor(page, {
      token: 'tok',
      autoSave: false,
      milestones: [{ id: 'one', label: '記念日', date: '2026-05-01' }],
    })
    await page.locator('textarea.editor-textarea').fill('下書き')
    const status = page.locator('.editor-save-status')
    await expect(status).toHaveText('下書き保存済（未同期）')

    const summary = status.locator('.editor-save-summary')
    const toggle = status.locator('button.editor-save-status-inner')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect((await summary.boundingBox())!.width).toBeLessThanOrEqual(2)

    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect((await summary.boundingBox())!.width).toBeGreaterThan(20)

    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect((await summary.boundingBox())!.width).toBeLessThanOrEqual(2)
  })

  test('save button is hidden when clean and appears as a solid accent pill in the meta row when dirty (desktop)', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    const save = page.locator('.editor-meta button.btn-save')
    await expect(save).toHaveCount(0)

    await page.fill('textarea.editor-textarea', 'edited content')
    await expect(save).toBeVisible()
    await expect(save).toHaveText('Save')
    await expect.poll(() => save.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(TRANSPARENT)

    await save.click()
    await expect(save).toHaveCount(0)
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
  })

  for (const viewport of [
    { name: 'desktop', width: 900, height: 700 },
    { name: 'mobile', width: 320, height: 700 },
  ]) {
    test(`manual save status and save button are right-aligned without milestones (${viewport.name})`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await loadHarness(page)
      await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

      const save = page.locator('.editor-meta button.btn-save')
      const status = page.locator('.editor-save-status')
      await expect(save).toHaveCount(0)
      await expect.poll(() => page.locator('textarea.editor-textarea').evaluate(el => getComputedStyle(el).transform)).toBe('none')

      const before = await page.evaluate(() => {
        const meta = document.querySelector('.editor-meta')?.getBoundingClientRect()
        const textarea = document.querySelector('textarea.editor-textarea')?.getBoundingClientRect()
        if (!meta || !textarea) throw new Error('missing editor elements')
        return { metaHeight: meta.height, textareaTop: textarea.top }
      })

      await page.fill('textarea.editor-textarea', 'edited content')
      await expect(status).toBeVisible()
      await expect(status).toHaveText('Editing')
      await expect(save).toBeVisible()
      await expect.poll(() => save.evaluate(el => getComputedStyle(el).transform)).toBe('none')
      await expect.poll(() => page.locator('.editor-save-status-inner').evaluate(el => getComputedStyle(el).transform)).toBe('none')

      const dirty = await page.evaluate(() => {
        const meta = document.querySelector('.editor-meta')?.getBoundingClientRect()
        const time = document.querySelector('.editor-meta-time')?.getBoundingClientRect()
        const statusRect = document.querySelector('.editor-save-status')?.getBoundingClientRect()
        const saveRect = document.querySelector('.editor-meta button.btn-save')?.getBoundingClientRect()
        const textarea = document.querySelector('textarea.editor-textarea')?.getBoundingClientRect()
        if (!meta || !time || !statusRect || !saveRect || !textarea) throw new Error('missing dirty editor elements')
        return {
          metaHeight: meta.height,
          metaRight: meta.right,
          timeRight: time.right,
          statusLeft: statusRect.left,
          statusRight: statusRect.right,
          saveLeft: saveRect.left,
          saveRight: saveRect.right,
          textareaTop: textarea.top,
        }
      })

      expect(Math.abs(dirty.metaRight - dirty.saveRight)).toBeLessThanOrEqual(2)
      expect(dirty.statusRight).toBeLessThanOrEqual(dirty.saveLeft)
      expect(dirty.saveLeft - dirty.statusRight).toBeLessThanOrEqual(12)
      expect(dirty.statusLeft).toBeGreaterThan(dirty.timeRight + 20)
      expect(Math.abs(dirty.metaHeight - before.metaHeight)).toBeLessThanOrEqual(1)
      expect(Math.abs(dirty.textareaTop - before.textareaTop)).toBeLessThanOrEqual(1)
    })
  }

  test('desktop save button stays on the same row as wide milestones without layout shift', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 })
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'saved content',
      version: '1',
      autoSave: false,
      milestones: [
        { id: 'one', label: 'A very long first milestone label for desktop', date: '2026-05-01' },
        { id: 'two', label: 'Another wide second milestone label for desktop', date: '2026-05-02' },
        { id: 'three', label: 'A third wide milestone label for desktop', date: '2026-05-03' },
      ],
    })

    const save = page.locator('.editor-meta button.btn-save')
    await expect(save).toHaveCount(0)
    await expect.poll(() => page.locator('textarea.editor-textarea').evaluate(el => getComputedStyle(el).transform)).toBe('none')

    const before = await page.evaluate(() => {
      const meta = document.querySelector('.editor-meta')?.getBoundingClientRect()
      const textarea = document.querySelector('textarea.editor-textarea')?.getBoundingClientRect()
      if (!meta || !textarea) throw new Error('missing editor elements')
      return { metaHeight: meta.height, textareaTop: textarea.top }
    })

    await page.fill('textarea.editor-textarea', 'edited content')
    await expect(save).toBeVisible()
    await expect(page.locator('.editor-meta-drive-slot')).toHaveCount(0)
    await expect(page.locator('.editor-meta-milestones')).toHaveClass(/has-more-end/)

    const dirty = await page.evaluate(() => {
      const meta = document.querySelector('.editor-meta')?.getBoundingClientRect()
      const time = document.querySelector('.editor-meta-time')?.getBoundingClientRect()
      const status = document.querySelector('.editor-save-status')?.getBoundingClientRect()
      const saveRect = document.querySelector('.editor-meta button.btn-save')?.getBoundingClientRect()
      const textarea = document.querySelector('textarea.editor-textarea')?.getBoundingClientRect()
      if (!meta || !time || !status || !saveRect || !textarea) throw new Error('missing dirty editor elements')
      return {
        metaHeight: meta.height,
        metaRight: meta.right,
        textareaTop: textarea.top,
        timeCenterY: time.top + time.height / 2,
        statusCenterY: status.top + status.height / 2,
        saveCenterY: saveRect.top + saveRect.height / 2,
        saveRight: saveRect.right,
      }
    })

    expect(Math.abs(dirty.metaHeight - before.metaHeight)).toBeLessThanOrEqual(1)
    expect(Math.abs(dirty.textareaTop - before.textareaTop)).toBeLessThanOrEqual(1)
    expect(Math.abs(dirty.saveCenterY - dirty.timeCenterY)).toBeLessThanOrEqual(4)
    expect(Math.abs(dirty.statusCenterY - dirty.timeCenterY)).toBeLessThanOrEqual(4)
    expect(dirty.saveRight).toBeLessThanOrEqual(dirty.metaRight + 1)
    expect(dirty.metaRight - dirty.saveRight).toBeLessThanOrEqual(2)

    await save.click()
    await expect(save).toHaveCount(0)
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()

    const after = await page.evaluate(() => {
      const meta = document.querySelector('.editor-meta')?.getBoundingClientRect()
      const textarea = document.querySelector('textarea.editor-textarea')?.getBoundingClientRect()
      if (!meta || !textarea) throw new Error('missing editor elements after save')
      return { metaHeight: meta.height, textareaTop: textarea.top }
    })

    expect(Math.abs(after.metaHeight - before.metaHeight)).toBeLessThanOrEqual(1)
    expect(Math.abs(after.textareaTop - before.textareaTop)).toBeLessThanOrEqual(1)
  })

  test('mobile save button uses the same inline meta-row pill as desktop', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    const save = page.locator('.editor-meta button.btn-save')
    await expect(save).toHaveCount(0)

    await page.locator('textarea').fill('modified content')
    await expect(save).toBeVisible()
    await expect(save).toHaveText('Save')
    expect(await save.evaluate(el => getComputedStyle(el).position)).toBe('relative')
  })

  test('save button appears and disappears without snapping horizontally or colliding with neighbors', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved content', version: '1', autoSave: false })

    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
    await expect.poll(() => page.locator('.editor-meta-drive-slot').evaluate(el => getComputedStyle(el).transform)).toBe('none')

    // Record animation frames across clean -> dirty (save button appears).
    await page.evaluate(() => {
      const samples: Array<{ saveCenterX: number | null; saveOpacity: number; driveOpacity: number; overlap: boolean }> = []
      ;(window as unknown as { __animSamples?: typeof samples; __animStop?: boolean }).__animSamples = samples
      ;(window as unknown as { __animStop?: boolean }).__animStop = false
      const rectsOverlap = (a: DOMRect, b: DOMRect) =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
      const step = () => {
        const save = document.querySelector('.editor-meta button.btn-save')
        const drive = document.querySelector('.editor-meta-drive-slot')
        const saveRect = save?.getBoundingClientRect() ?? null
        const driveRect = drive?.getBoundingClientRect() ?? null
        const saveOpacity = save ? parseFloat(getComputedStyle(save).opacity) : 0
        const driveOpacity = drive ? parseFloat(getComputedStyle(drive).opacity) : 0
        samples.push({
          saveCenterX: saveRect ? (saveRect.left + saveRect.right) / 2 : null,
          saveOpacity,
          driveOpacity,
          overlap: !!(saveRect && driveRect && rectsOverlap(saveRect, driveRect)),
        })
        if (!(window as unknown as { __animStop?: boolean }).__animStop) requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })

    await page.locator('textarea.editor-textarea').fill('edited content')
    await expect(page.locator('.editor-meta button.btn-save')).toBeVisible()
    await expect.poll(() => page.locator('.editor-meta button.btn-save').evaluate(el => getComputedStyle(el).transform)).toBe('none')
    await expect(page.locator('.editor-meta-drive-slot')).toHaveCount(0)

    const settledSaveCenterX = await page.evaluate(() => {
      const rect = document.querySelector('.editor-meta button.btn-save')?.getBoundingClientRect()
      if (!rect) throw new Error('missing save button')
      return (rect.left + rect.right) / 2
    })

    const enterSamples = await page.evaluate(() => {
      ;(window as unknown as { __animStop?: boolean }).__animStop = true
      return (window as unknown as { __animSamples: Array<{ saveCenterX: number | null; saveOpacity: number; driveOpacity: number; overlap: boolean }> }).__animSamples
    })

    expect(enterSamples.some(s => s.saveCenterX !== null)).toBe(true)
    for (const s of enterSamples) {
      if (s.saveCenterX !== null) {
        expect(Math.abs(s.saveCenterX - settledSaveCenterX)).toBeLessThanOrEqual(2)
      }
      if (s.overlap) {
        expect(Math.min(s.saveOpacity, s.driveOpacity)).toBeLessThanOrEqual(0.35)
      }
    }

    // Record animation frames across dirty -> saving (save button disappears).
    await page.evaluate(() => window.editorHarness.blockSave())
    await page.evaluate(() => {
      const samples: Array<{ saveCenterX: number | null; saveOpacity: number; statusOpacity: number; overlap: boolean }> = []
      ;(window as unknown as { __exitSamples?: typeof samples; __exitStop?: boolean }).__exitSamples = samples
      ;(window as unknown as { __exitStop?: boolean }).__exitStop = false
      const rectsOverlap = (a: DOMRect, b: DOMRect) =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
      const step = () => {
        const save = document.querySelector('.editor-meta button.btn-save')
        const statusInner = document.querySelector('.editor-save-status[data-phase="saving"] .editor-save-status-inner')
        const saveRect = save?.getBoundingClientRect() ?? null
        const statusRect = statusInner?.getBoundingClientRect() ?? null
        const saveOpacity = save ? parseFloat(getComputedStyle(save).opacity) : 0
        const statusOpacity = statusInner ? parseFloat(getComputedStyle(statusInner).opacity) : 0
        samples.push({
          saveCenterX: saveRect ? (saveRect.left + saveRect.right) / 2 : null,
          saveOpacity,
          statusOpacity,
          overlap: !!(saveRect && statusRect && rectsOverlap(saveRect, statusRect)),
        })
        if (!(window as unknown as { __exitStop?: boolean }).__exitStop) requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })

    await page.locator('.editor-meta button.btn-save').click()
    await expect(page.locator('.editor-meta button.btn-save')).toHaveCount(0)
    await expect(page.locator('.editor-save-status')).toHaveAttribute('data-phase', 'saving')
    await expect.poll(() => page.locator('.editor-save-status-inner').evaluate(el => getComputedStyle(el).transform)).toBe('none')

    const exitSamples = await page.evaluate(() => {
      ;(window as unknown as { __exitStop?: boolean }).__exitStop = true
      return (window as unknown as { __exitSamples: Array<{ saveCenterX: number | null; saveOpacity: number; statusOpacity: number; overlap: boolean }> }).__exitSamples
    })

    expect(exitSamples.some(s => s.saveCenterX !== null)).toBe(true)
    for (const s of exitSamples) {
      if (s.saveCenterX !== null) {
        expect(Math.abs(s.saveCenterX - settledSaveCenterX)).toBeLessThanOrEqual(2)
      }
      if (s.overlap) {
        expect(Math.min(s.saveOpacity, s.statusOpacity)).toBeLessThanOrEqual(0.35)
      }
    }

    await page.evaluate(() => window.editorHarness.unblockSave())
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
  })

  for (const autoSave of [true, false]) {
    test(`Google Drive and S3 badges fade out in place without jumping when disappearing (autoSave=${autoSave})`, async ({ page }) => {
      await page.setViewportSize({ width: 900, height: 700 })
      await loadHarness(page)
      await page.route('**/fixtures/s3/entry-status', route => route.fulfill({ json: { status: 'synced' } }))
      await renderEditor(page, {
        date: '2026-05-01',
        initialContent: 'saved content',
        version: '1',
        autoSave,
        s3BackupEnabled: true,
      })

      await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
      await expect(page.getByTitle('Backed up to AWS')).toBeVisible()
      await expect.poll(() => page.locator('.editor-meta-drive-slot').evaluate(el => getComputedStyle(el).transform)).toBe('none')
      await expect.poll(() => page.locator('.editor-meta-s3-slot').evaluate(el => getComputedStyle(el).transform)).toBe('none')

      const settled = await page.evaluate(() => {
        const drive = document.querySelector('.editor-meta-drive-slot')?.getBoundingClientRect()
        const s3 = document.querySelector('.editor-meta-s3-slot')?.getBoundingClientRect()
        if (!drive || !s3) throw new Error('missing sync badges')
        return {
          driveX: (drive.left + drive.right) / 2,
          driveY: (drive.top + drive.bottom) / 2,
          s3X: (s3.left + s3.right) / 2,
          s3Y: (s3.top + s3.bottom) / 2,
        }
      })

      await page.evaluate(() => {
        const samples: Array<{
          driveX: number | null
          driveY: number | null
          s3X: number | null
          s3Y: number | null
        }> = []
        ;(window as unknown as { __badgeExitSamples?: typeof samples; __badgeExitStop?: boolean }).__badgeExitSamples = samples
        ;(window as unknown as { __badgeExitStop?: boolean }).__badgeExitStop = false
        const step = () => {
          const drive = document.querySelector('.editor-meta-drive-slot')?.getBoundingClientRect() ?? null
          const s3 = document.querySelector('.editor-meta-s3-slot')?.getBoundingClientRect() ?? null
          samples.push({
            driveX: drive ? (drive.left + drive.right) / 2 : null,
            driveY: drive ? (drive.top + drive.bottom) / 2 : null,
            s3X: s3 ? (s3.left + s3.right) / 2 : null,
            s3Y: s3 ? (s3.top + s3.bottom) / 2 : null,
          })
          if (!(window as unknown as { __badgeExitStop?: boolean }).__badgeExitStop) requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      })

      await page.locator('textarea.editor-textarea').fill('edited content')
      await expect(page.locator('.editor-meta-drive-slot')).toHaveCount(0)
      await expect(page.locator('.editor-meta-s3-slot')).toHaveCount(0)

      const samples = await page.evaluate(() => {
        ;(window as unknown as { __badgeExitStop?: boolean }).__badgeExitStop = true
        return (window as unknown as { __badgeExitSamples: Array<{ driveX: number | null; driveY: number | null; s3X: number | null; s3Y: number | null }> }).__badgeExitSamples
      })

      for (const s of samples) {
        if (s.driveX !== null && s.driveY !== null) {
          expect(Math.abs(s.driveX - settled.driveX)).toBeLessThanOrEqual(1)
          // Exit animates y from 0 to -2px; it must never jump downward or > 2.5px
          expect(s.driveY - settled.driveY).toBeLessThanOrEqual(1)
          expect(settled.driveY - s.driveY).toBeLessThanOrEqual(2.5)
        }
        if (s.s3X !== null && s.s3Y !== null) {
          expect(Math.abs(s.s3X - settled.s3X)).toBeLessThanOrEqual(1)
          expect(s.s3Y - settled.s3Y).toBeLessThanOrEqual(1)
          expect(settled.s3Y - s.s3Y).toBeLessThanOrEqual(2.5)
        }
      }
    })
  }
})

test.describe('EntryEditor — Today FAB', () => {
  test('keeps the mobile Today button and character count row steady across saved, loading and empty days', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.clock.setFixedTime(new Date('2026-05-10T12:00:00Z'))
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01', initialContent: 'Hello', version: '1',
      diaryListLoaded: true, knownDates: ['2026-05-01', '2026-05-02', '2026-05-04'],
    })
    const count = page.locator('.editor-charcount')
    const today = page.locator('.btn-today-fab')
    await expect(count).toHaveText('5 chars')
    await expect(today).toHaveCSS('transform', 'none')
    const sample = await page.evaluateHandle(() => {
      const button = document.querySelector('.btn-today-fab')!
      const top = button.getBoundingClientRect().top
      let shift = 0
      let id: number
      const measure = () => {
        shift = Math.max(shift, Math.abs(button.getBoundingClientRect().top - top))
        id = requestAnimationFrame(measure)
      }
      measure()
      return () => { cancelAnimationFrame(id); return shift }
    })

    await page.evaluate(() => {
      const h = window.editorHarness
      h.setContentForDate('2026-05-02', 'Next entry', '2')
      h.blockGetContent('2026-05-02')
      h.setDate('2026-05-02')
    })
    await expect(page.locator('.entry-skeleton')).toBeVisible()
    await expect(count).toHaveText('10 chars')
    await page.evaluate(() => window.editorHarness.unblockGetContent())
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('Next entry')
    await expect(count).toHaveText('10 chars')

    await page.evaluate(() => window.editorHarness.setDate('2026-05-03'))
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('')
    await expect(count).toBeHidden()
    await page.evaluate(() => {
      const h = window.editorHarness
      h.blockGetContent('2026-05-04')
      h.setDate('2026-05-04')
    })
    await expect(page.locator('.entry-skeleton')).toBeVisible()
    await expect(count).toHaveText('— chars')
    await page.evaluate(() => window.editorHarness.unblockGetContent())
    await expect(count).toHaveText('5 chars')
    await expect(today).toBeVisible()
    expect(await sample.evaluate(stop => stop())).toBeLessThanOrEqual(0.5)
  })

  test('btn-today-fab is not in the DOM when viewing today', async ({ page }) => {
    await loadHarness(page)
    const today = await page.evaluate(() => {
      const d = new Date()
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await renderEditor(page, { date: today, initialContent: '' })
    const field = page.locator('textarea.editor-textarea')
    const clock = page.locator('.btn-timestamp')
    await expect(clock).toBeHidden()
    await field.focus()
    await expect(clock).toBeVisible()
    await field.blur()
    await expect(clock).toBeHidden()
    await expect(page.locator('button.btn-today-fab')).toHaveCount(0)
  })

  test('btn-today-fab is hidden on desktop viewport', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'content', version: '1' })

    const fab = page.locator('button.btn-today-fab')
    await expect(fab).toHaveCount(1)
    expect(await fab.evaluate(el => getComputedStyle(el).display)).toBe('none')
    await expect(page.locator('.btn-timestamp')).toBeVisible()
  })

  test('btn-today-fab is visible on mobile viewport', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'content', version: '1' })

    await expect(page.locator('button.btn-today-fab')).toBeVisible()
  })

  test('mobile editor textarea clears btn-today-fab and its tap target without double-padding above a virtual keyboard', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)
    const longEntry = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of this journal entry.`).join('\n')
    await renderEditor(page, { date: '2026-05-01', initialContent: longEntry, version: '1' })

    const textarea = page.locator('textarea.editor-textarea')
    const fab = page.locator('button.btn-today-fab')
    await expect(fab).toBeVisible()

    const clock = page.locator('.btn-timestamp')
    const right = await fab.evaluate(el => el.getBoundingClientRect().right)
    const checkClearance = async (editing: boolean) => {
      const bounds = await (editing ? clock : fab).boundingBox()
      if (!bounds) throw new Error('Missing floating action')
      if (editing) {
        expect(bounds.width).toBe(44)
        expect(bounds.height).toBe(44)
        expect(await clock.evaluate(el => getComputedStyle(el, '::before').width)).toBe('36px')
      }
      const textEnd = await textarea.evaluate(el =>
        el.getBoundingClientRect().bottom - parseFloat(getComputedStyle(el).paddingBottom))
      expect(textEnd).toBeLessThanOrEqual(bounds.y - (editing ? 3.5 : 6))
      expect(bounds.x + bounds.width).toBeCloseTo(right, 0)
      return bounds.y
    }
    await expect(textarea).toHaveCSS('padding-bottom', '16px')
    await textarea.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(textarea).toHaveCSS('padding-bottom', '60px')
    await checkClearance(false)
    await textarea.focus()
    const toEnd = async () => {
      await textarea.evaluate(el => { el.scrollTop = el.scrollHeight })
      await expect(textarea).toHaveCSS('padding-bottom', '60px')
    }
    await toEnd()
    await expect(fab).toBeHidden()
    const before = await checkClearance(true)
    const offset = await clock.evaluate(el => {
      const style = getComputedStyle(el)
      return parseFloat(style.bottom) - parseFloat(style.getPropertyValue('--editor-footer-inset') || '0')
    })
    expect(offset).toBeCloseTo(20, 0)
    // The header animates on focus, so compare the last line to the visible
    // bottom edge independently of any changes at the top of the textarea.
    const visibleGap = (inset: number) => textarea.evaluate((el, keyboard) =>
      window.innerHeight - keyboard - el.getBoundingClientRect().bottom
        + parseFloat(getComputedStyle(el).paddingBottom), inset)
    const closed = await visibleGap(0)
    await expect(page.locator('.editor')).toHaveCSS('padding-bottom', '8px')
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--mobile-keyboard-inset-bottom', '300px')
    })
    await toEnd()
    expect(await checkClearance(true)).toBeCloseTo(before - (300 - 8), 0)
    expect(await visibleGap(300)).toBeCloseTo(closed - 8, 0)
    await page.evaluate(() => document.documentElement.style.setProperty('--mobile-keyboard-inset-bottom', '0px'))
    await toEnd()
    await expect(textarea).toBeFocused()
    expect(await checkClearance(true)).toBeCloseTo(before, 0)
    expect(await visibleGap(0)).toBeCloseTo(closed, 0)
    await textarea.evaluate(el => { el.scrollTop = 0 })
    await expect(textarea).toHaveCSS('padding-bottom', '16px')
  })

  test('btn-today-fab click triggers onGoToToday', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 })
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'content', version: '1' })

    await page.locator('button.btn-today-fab').click()
    const count = await page.evaluate(() => window.editorHarness.goToTodayCount())
    expect(count).toBe(1)
  })

  test('vibrates on tap day navigation, jump buttons, and Today FAB', async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __vibrations: unknown[] }
      w.__vibrations = []
      Object.defineProperty(Navigator.prototype, 'vibrate', {
        configurable: true,
        value: (pattern: unknown) => { w.__vibrations.push(pattern); return true },
      })
    })
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-10',
      initialContent: 'mid',
      version: '1',
      knownDates: ['2026-05-01', '2026-05-10', '2026-05-20'],
      diaryListLoaded: true,
    })

    const dayNavButtons = page.locator('.editor-date-group button.btn-day-nav:not(.btn-day-jump)')
    await dayNavButtons.first().click()
    await dayNavButtons.nth(1).click()
    const jumpButtons = page.locator('.editor-date-group button.btn-day-jump')
    await jumpButtons.first().click()
    await jumpButtons.nth(1).click()
    // Jump buttons are hidden at mobile width and the Today FAB only appears
    // there, so narrow the viewport for the last tap.
    await page.setViewportSize({ width: 320, height: 700 })
    await page.locator('button.btn-today-fab').click()

    expect(await page.evaluate(() => (window as unknown as { __vibrations: unknown[] }).__vibrations)).toEqual([20, 20, 20, 20, 20])
  })
})

type TestDraft = {
  owner?: string
  date: string
  content: string
  baseVersion: string | null
  baseContent: string | null
  savedAt: number
  conflicted?: boolean
}

async function clearDraftDb(page: import('@playwright/test').Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('linger_diary_cache')
    req.onsuccess = () => resolve()
    req.onerror = () => resolve()
  }))
}

async function seedDraft(page: import('@playwright/test').Page, draft: TestDraft) {
  await page.evaluate((d) => new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('linger_diary_cache', 3)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { keyPath: 'date' })
      if (!db.objectStoreNames.contains('drafts')) db.createObjectStore('drafts', { keyPath: 'date' })
      if (!db.objectStoreNames.contains('accountDrafts')) db.createObjectStore('accountDrafts', { keyPath: 'key' })
    }
    req.onsuccess = () => {
      const db = req.result
      const value = { ...d, owner: d.owner ?? 'test@example.com', key: `${d.owner ?? 'test@example.com'}\u0000${d.date}` }
      const put = db.transaction('accountDrafts', 'readwrite').objectStore('accountDrafts').put(value)
      put.onsuccess = () => { db.close(); resolve() }
      put.onerror = () => { db.close(); reject(put.error) }
    }
    req.onerror = () => reject(req.error)
  }), draft)
}

async function getDrafts(page: import('@playwright/test').Page): Promise<TestDraft[]> {
  return page.evaluate(async () => {
    const path = '/src/lib/draftStorage.ts'
    return (await import(/* @vite-ignore */ path)).getAllDrafts('test@example.com') as Promise<TestDraft[]>
  })
}

test.describe('EntryEditor — offline drafts', () => {
  test('restores a persisted draft as unsaved changes and saves with the draft base', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await seedDraft(page, {
      date: '2026-05-01',
      content: 'draft text written offline',
      baseVersion: '1',
      baseContent: 'saved text',
      savedAt: Date.now(),
    })
    await renderEditor(page, { initialContent: 'saved text', version: '1', token: 'tok', autoSave: false })

    await expect(page.locator('textarea.editor-textarea')).toHaveValue('draft text written offline')
    await expect(page.locator('.editor-save-status')).toBeVisible()
    await expect(page.locator('.editor-save-status')).toHaveText('Draft saved (not synced)')
    await expect(page.locator('.editor-status-line')).toHaveText('Restored edits saved only on this device (not yet in Google Drive).')

    await page.locator('button.btn-save').click()
    await expect.poll(() => page.evaluate(() => window.editorHarness.saveCallsWithBaseContent())).toMatchObject([
      { date: '2026-05-01', content: 'draft text written offline', baseVersion: '1', baseContent: 'saved text' },
    ])
  })

  test('deletes a restored draft when discarding from the unsaved navigation banner and does not restore it on return', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await seedDraft(page, {
      date: '2026-05-01',
      content: 'restored draft to discard',
      baseVersion: '1',
      baseContent: 'saved text',
      savedAt: Date.now(),
    })
    await renderEditor(page, { date: '2026-05-01', initialContent: 'saved text', version: '1', token: 'tok', autoSave: false })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'second day', '2')
    })

    await expect(page.locator('textarea.editor-textarea')).toHaveValue('restored draft to discard')
    await expect(page.locator('.editor-status-line')).toHaveText('Restored edits saved only on this device (not yet in Google Drive).')

    await page.evaluate(() => window.editorHarness.setPendingNavDate('2026-05-02'))
    await page.locator('.unsaved-nav-banner').getByRole('button', { name: 'Discard' }).click()
    await expect.poll(() => page.evaluate(() => window.editorHarness.pendingNavigateCalls())).toEqual([{ date: '2026-05-02' }])
    await expect.poll(() => getDrafts(page)).toEqual([])

    await page.evaluate(() => {
      window.editorHarness.setPendingNavDate(null)
      window.editorHarness.setDate('2026-05-02')
    })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('second day')

    await page.evaluate(() => window.editorHarness.setDate('2026-05-01'))
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('saved text')
    await expect(page.locator('.editor-status-line')).toHaveCount(0)
  })

  test('persists current typing and restores it after a page reload under the same account', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await renderEditor(page, { initialContent: 'saved text', version: '1', token: 'tok', autoSave: false })
    await page.locator('textarea.editor-textarea').fill('typing that must survive reload')
    await expect.poll(() => getDrafts(page)).toMatchObject([
      { owner: 'test@example.com', date: '2026-05-01', content: 'typing that must survive reload', recoveryOnly: true },
    ])

    await page.reload()
    await page.waitForLoadState('domcontentloaded')
    await renderEditor(page, { initialContent: 'saved text', version: '1', token: 'tok', autoSave: false })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('typing that must survive reload')
    await page.evaluate(() => window.editorHarness.setOnline(false))
    await expect(page.locator('.editor-save-status')).toHaveText('Saved on device only · Drive save is manual')
    await page.evaluate(() => window.editorHarness.setOnline(true))
    await expect(page.locator('.editor-save-status')).toHaveText('Draft saved (not synced)')
    expect(await page.evaluate(() => window.editorHarness.saveCalls())).toHaveLength(0)
  })

  test('flushes the local recovery draft immediately on pagehide before the 350ms debounce fires', async ({ page }) => {
    await page.clock.install({ time: 0 })
    await loadHarness(page)
    await clearDraftDb(page)
    await renderEditor(page, { initialContent: 'saved text', version: '1', token: 'tok', autoSave: false })

    await page.locator('textarea.editor-textarea').fill('last second keystrokes')
    // Do NOT advance timers past 350ms — fire pagehide immediately.
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))

    await expect.poll(() => getDrafts(page)).toMatchObject([
      { owner: 'test@example.com', date: '2026-05-01', content: 'last second keystrokes' },
    ])
  })

  test('does not restore another account’s draft for the same date', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await seedDraft(page, {
      owner: 'different@example.com',
      date: '2026-05-01',
      content: 'private to another account',
      baseVersion: '1',
      baseContent: 'saved text',
      savedAt: Date.now(),
    })
    await renderEditor(page, { initialContent: 'saved text', version: '1', token: 'tok', autoSave: false })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('saved text')
  })

  test('drops a stale draft that matches the loaded content', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await seedDraft(page, {
      date: '2026-05-01',
      content: 'same text',
      baseVersion: '1',
      baseContent: 'older text',
      savedAt: Date.now(),
    })
    await renderEditor(page, { initialContent: 'same text', version: '2', token: 'tok', autoSave: false })

    await expect(page.locator('textarea.editor-textarea')).toHaveValue('same text')
    await expect(page.locator('.editor-save-status')).toHaveClass(/sr-only/)
    await expect.poll(() => getDrafts(page)).toEqual([])
  })

  test('discarding restored draft edits removes the draft and reloads the saved entry', async ({ page }) => {
    await loadHarness(page)
    await clearDraftDb(page)
    await seedDraft(page, {
      date: '2026-05-01',
      content: 'draft to discard',
      baseVersion: '1',
      baseContent: 'saved text',
      savedAt: Date.now(),
    })
    await renderEditor(page, { initialContent: 'saved text', version: '1', token: 'tok', autoSave: false })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('draft to discard')

    await page.locator('button.btn-more').click()
    await page.locator('.more-menu-discard').click()

    await expect(page.locator('textarea.editor-textarea')).toHaveValue('saved text')
    await expect.poll(() => getDrafts(page)).toEqual([])
  })
})

test.describe('EntryEditor — swipe day navigation', () => {
  // Browsers without touch support (desktop WebKit) can't construct real
  // TouchEvents, so fabricate plain events carrying the touches/changedTouches
  // shape useSwipeNav reads. Gesture thresholds themselves are covered by the
  // useSwipeNav unit tests; these verify the wiring to onPrevDay/onNextDay.
  async function dispatchTouchSequence(
    page: import('@playwright/test').Page,
    steps: { type: string; x: number; y: number; timeStamp?: number }[],
    selector = 'textarea.editor-textarea',
  ) {
    await page.locator(selector).evaluate((el, steps) => {
      for (const s of steps) {
        const e = new Event(s.type, { bubbles: true, cancelable: true })
        if (s.timeStamp !== undefined) Object.defineProperty(e, 'timeStamp', { value: s.timeStamp })
        const point = { clientX: s.x, clientY: s.y }
        Object.defineProperty(e, 'touches', { value: s.type === 'touchend' ? [] : [point] })
        Object.defineProperty(e, 'changedTouches', { value: [point] })
        el.dispatchEvent(e)
      }
    }, steps)
  }

  test('holds only the Drive logo until a draft is checked without a date list', async ({ page }) => {
    await loadHarness(page)
    await seedDraft(page, { date: '2026-05-02', content: 'local draft', baseVersion: '2', baseContent: 'Second', savedAt: Date.now() })
    await page.evaluate(() => {
      const h = window.editorHarness
      h.render({ date: '2026-05-01', initialContent: 'First', version: '1', token: 'tok', autoSave: false })
      h.setContentForDate('2026-05-02', 'Second', '2')
      h.blockGetContent('2026-05-02')
    })
    const slot = page.locator('.editor-meta-drive-slot')
    await expect(slot).toHaveCSS('opacity', '1')
    await expect(slot.locator('.editor-meta-badge-status--synced')).toBeVisible()
    const logo = await slot.locator('.editor-meta-badge-icon-slot svg').elementHandle()
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('.entry-skeleton')).toBeVisible()
    await expect(slot.locator('[aria-label="Loading entry"]')).toBeVisible()
    await expect(slot.locator('.editor-meta-badge-status, .editor-drive-status')).toHaveCount(0)
    expect(await logo!.evaluate(el => el.isConnected)).toBe(true)
    await page.evaluate(() => window.editorHarness.unblockGetContent())
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('local draft')
    await expect(slot).toHaveCount(0)
  })

  test('does not carry a recent Drive confirmation to another saved day', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'First', version: '1', autoSave: false })
    await page.evaluate(() => window.editorHarness.setContentForDate('2026-05-02', 'Second', '2'))
    await page.fill('textarea.editor-textarea', 'First edited')
    await page.locator('button.btn-save').click()
    await expect(page.locator('.editor-drive-status')).toHaveText('Saved to Drive')
    await page.evaluate(() => window.editorHarness.setDate('2026-05-02'))
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('Second')
    await expect(page.getByLabel('Saved to Google Drive')).toBeVisible()
    await expect(page.locator('.editor-drive-status')).toHaveCount(0)
    await expect(page.locator('.editor-save-status')).toHaveAttribute('aria-live', 'off')
  })

  test('keeps the Drive check steady on quick saved-day switches without announcing a save', async ({ page }) => {
    await page.clock.install()
    await loadHarness(page)
    await page.evaluate(() => {
      const h = window.editorHarness
      h.render({
        date: '2026-05-01', initialContent: 'First', version: '1', s3BackupEnabled: false,
        knownDates: ['2026-05-01', '2026-05-02'], diaryListLoaded: true,
      })
      h.setContentForDate('2026-05-02', 'Second', '2')
    })
    const drive = page.locator('.editor-meta-drive-slot')
    const check = drive.locator('.editor-meta-badge-status svg')
    await expect(check).toBeVisible()
    const original = await check.elementHandle()
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)))
    await page.evaluate(() => {
      window.editorHarness.blockGetContent('2026-05-02')
      window.editorHarness.setDate('2026-05-02')
    })
    await expect(drive.getByLabel('Loading entry')).toHaveCount(1)
    await page.clock.runFor(32)
    await expect(check).toBeVisible()
    await expect(drive.locator('.editor-drive-status')).toHaveCount(0)
    await page.evaluate(() => window.editorHarness.unblockGetContent())
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('Second')
    await expect(drive.getByLabel('Saved to Google Drive')).toHaveCount(1)
    expect(await original!.evaluate(icon => icon.isConnected)).toBe(true)
    await expect(check).toHaveCSS('animation-name', 'none')
  })

  test('keeps the Drive icon mounted and opaque across slow saved-day navigation', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      const h = window.editorHarness
      h.render({
        date: '2026-05-01', initialContent: 'First', version: '1',
        knownDates: ['2026-05-01', '2026-05-02'], diaryListLoaded: true, getContentDelayMs: 400,
      })
      h.setContentForDate('2026-05-02', 'Second', '2')
    })
    const drive = page.locator('.editor-meta-drive-slot')
    await expect(drive).toHaveCSS('opacity', '1')
    await expect(drive.locator('.editor-drive-status')).toHaveCount(0)
    const monitor = await drive.evaluateHandle(slot => {
      const icon = slot.querySelector('svg')!
      let id: number
      let stable = true
      const sample = () => {
        stable &&= icon.isConnected && getComputedStyle(slot).opacity === '1' &&
          !slot.closest('[data-exiting]')
        id = requestAnimationFrame(sample)
      }
      sample()
      return () => { cancelAnimationFrame(id); return stable }
    })
    for (const [date, body] of [['2026-05-02', 'Second'], ['2026-05-01', 'First']]) {
      await page.evaluate(day => window.editorHarness.setDate(day), date)
      await expect(page.locator('textarea.editor-textarea')).toHaveValue(body)
      await expect(drive.locator('.editor-drive-status')).toHaveCount(0)
      await expect(drive).toHaveCSS('opacity', '1')
    }
    // A slow read drops the old check even when the date is listed.
    await page.evaluate(() => {
      window.editorHarness.blockGetContent('2026-05-02')
      window.editorHarness.setDate('2026-05-02')
    })
    await expect(page.locator('.entry-skeleton')).toBeVisible()
    await expect(drive.locator('.editor-meta-badge-status')).toHaveCSS('opacity', '0')
    await page.evaluate(() => {
      window.editorHarness.setDate('2026-05-01')
      window.editorHarness.unblockGetContent()
    })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('First')
    expect(await monitor.evaluate(stop => stop())).toBe(true)
    await page.evaluate(() => window.editorHarness.setDate('2026-05-03'))
    await expect(drive).toHaveCount(0)
  })

  for (const [width, s3BackupEnabled] of [[350, true], [390, false]] as const) {
    test(`keeps Drive anchored while swiping across related, unrelated and empty days (${width}px)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 })
      await page.addInitScript(() => localStorage.setItem('linger_language', 'ja'))
      await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
      await loadHarness(page)
      await page.route('**/fixtures/s3/entry-status', route => route.fulfill({ json: { status: 'synced' } }))
      await page.evaluate(s3BackupEnabled => {
        const h = window.editorHarness
        h.render({
          date: '2026-05-01', initialContent: 'First', version: '1', s3BackupEnabled,
          knownDates: ['2025-05-01', '2026-05-01', '2026-05-02'], diaryListLoaded: true, getContentDelayMs: 30,
        })
        h.setContentForDate('2026-05-02', 'Second', '2')
      }, s3BackupEnabled)
      const memory = page.locator('.editor-mobile-memory')
      const drive = page.locator('.editor-meta-drive-slot')
      await expect(memory).toHaveText('関連する日記')
      await expect(drive).toHaveCSS('opacity', '1')
      if (s3BackupEnabled) await expect(page.locator('.editor-meta-s3-slot')).toBeVisible()

      // Sample the actual logo, including frames where it is leaving layout.
      const recording = await page.evaluateHandle(() => {
        const frames: { x?: number; y?: number; bottom: number }[] = []
        let id: number
        const sample = () => {
          const icon = document.querySelector('.editor-meta-drive-slot svg')?.getBoundingClientRect()
          const meta = document.querySelector('.editor-meta')!.getBoundingClientRect()
          frames.push({ x: icon?.x, y: icon?.y, bottom: meta.bottom })
          id = requestAnimationFrame(sample)
        }
        sample()
        return () => { cancelAnimationFrame(id); return frames }
      })
      const swipe = async (date: string, direction: 1 | -1) => {
        await dispatchTouchSequence(page, [
          { type: 'touchstart', x: 180, y: 240 },
          { type: 'touchmove', x: 180 - direction * 60, y: 240 },
          { type: 'touchend', x: 180 - direction * 100, y: 240 },
        ])
        await page.evaluate(date => window.editorHarness.setDate(date), date)
      }
      await swipe('2026-05-02', 1)
      await expect(page.locator('textarea.editor-textarea')).toHaveValue('Second')
      await expect(memory).toHaveCount(0)
      await expect(drive).toHaveCSS('opacity', '1')
      await swipe('2026-05-03', 1)
      await expect(memory).toHaveText('ふりかえり')
      await expect(drive).toHaveCount(0)
      await swipe('2026-05-02', -1)
      await expect(drive).toHaveCSS('opacity', '1')
      await swipe('2026-05-01', -1)
      await expect(memory).toHaveText('関連する日記')
      await expect(drive).toHaveCSS('opacity', '1')
      const frames = await recording.evaluate(stop => stop())
      for (const frame of frames) {
        if (frame.x !== undefined) {
          expect(frame.x).toBeCloseTo(frames[0].x!, 0)
          expect(frame.y).toBeCloseTo(frames[0].y!, 0)
        }
        expect(frame.bottom).toBeCloseTo(frames[0].bottom, 0)
      }
    })
  }

  test('swiping left on the entry body navigates to the next day', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'hello', version: '1' })

    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 320, y: 240 },
      { type: 'touchmove', x: 260, y: 240 },
      { type: 'touchend', x: 200, y: 240 },
    ])

    await expect.poll(() => page.evaluate(() => window.editorHarness.nextDayCount())).toBe(1)
    expect(await page.evaluate(() => window.editorHarness.prevDayCount())).toBe(0)
  })

  test('swiping right on the entry body navigates to the previous day', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'hello', version: '1' })

    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 200, y: 240 },
      { type: 'touchmove', x: 260, y: 240 },
      { type: 'touchend', x: 320, y: 240 },
    ])

    await expect.poll(() => page.evaluate(() => window.editorHarness.prevDayCount())).toBe(1)
    expect(await page.evaluate(() => window.editorHarness.nextDayCount())).toBe(0)
  })

  async function recordVibrations(page: import('@playwright/test').Page) {
    await page.addInitScript(() => {
      const w = window as unknown as { __vibrations: unknown[] }
      w.__vibrations = []
      Object.defineProperty(Navigator.prototype, 'vibrate', {
        configurable: true,
        value: (pattern: unknown) => { w.__vibrations.push(pattern); return true },
      })
    })
    return () => page.evaluate(() => (window as unknown as { __vibrations: unknown[] }).__vibrations)
  }

  test('vibrates once on swipe release, not mid-drag or on cancelled drags', async ({ page }) => {
    const vibrations = await recordVibrations(page)
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'hello', version: '1' })

    // Drag right past the threshold and hold: no vibration until release.
    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 200, y: 240 },
      { type: 'touchmove', x: 300, y: 240 },
    ])
    await expect(page.locator('.editor-swipe-peek')).toHaveClass(/is-reached/)
    expect(await vibrations()).toEqual([])

    await dispatchTouchSequence(page, [{ type: 'touchend', x: 300, y: 240 }])
    await expect.poll(() => page.evaluate(() => window.editorHarness.prevDayCount())).toBe(1)
    expect(await vibrations()).toEqual([20])

    // Pulling back before release cancels the swipe: no extra vibration.
    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 200, y: 240 },
      { type: 'touchmove', x: 300, y: 240 },
      { type: 'touchmove', x: 240, y: 240 },
      { type: 'touchend', x: 240, y: 240 },
    ])
    await expect.poll(() => page.evaluate(() => window.editorHarness.prevDayCount())).toBe(1)
    expect(await vibrations()).toEqual([20])
  })

  test('deep swipe vibrates twice only when jumping over empty days', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const vibrations = await recordVibrations(page)
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-10',
      initialContent: 'hello',
      version: '1',
      knownDates: ['2026-05-01', '2026-05-10', '2026-05-11'],
      diaryListLoaded: true,
    })

    const dragBody = (startX: number, endX: number) => dispatchTouchSequence(page, [
      { type: 'touchstart', x: startX, y: 240, timeStamp: 0 },
      { type: 'touchmove', x: endX, y: 240, timeStamp: 180 },
    ])
    const releaseBody = (x: number) => dispatchTouchSequence(page, [
      { type: 'touchend', x, y: 240, timeStamp: 200 },
    ])

    // Right swipe (prev): 2026-05-09 has no entry -> deep swipe to 2026-05-01
    await dragBody(100, 260)
    const peek = page.locator('.editor-swipe-peek')
    await expect(peek).toHaveClass(/is-deep-reached/)
    await expect(peek).toContainText('May 1')
    expect(await vibrations()).toEqual([])
    await releaseBody(260)
    expect(await vibrations()).toEqual([[15, 50, 15]])

    await expect.poll(() => page.evaluate(() => window.editorHarness.selectedDateCalls())).toEqual(['2026-05-01'])
    expect(await page.evaluate(() => window.editorHarness.prevDayCount())).toBe(0)

    // Left swipe (next): 2026-05-11 already has an entry -> normal next-day swipe
    await dragBody(300, 140)
    await expect(peek).toHaveClass(/is-reached/)
    await expect(peek).not.toHaveClass(/is-deep-reached/)
    await releaseBody(140)

    await expect.poll(() => page.evaluate(() => window.editorHarness.nextDayCount())).toBe(1)
    expect(await vibrations()).toEqual([[15, 50, 15], 20])

    // One skipped day gives the same pulse as a longer jump. Pulling back cancels it.
    await page.evaluate(() => window.editorHarness.setKnownDates(['2026-05-10', '2026-05-12']))
    await dragBody(300, 140)
    await expect(peek).toHaveClass(/is-deep-reached/)
    await releaseBody(240)
    expect(await vibrations()).toEqual([[15, 50, 15], 20])

    await dragBody(300, 140)
    await releaseBody(140)
    expect(await page.evaluate(() => window.editorHarness.selectedDateCalls())).toEqual(['2026-05-01', '2026-05-12'])
    expect(await vibrations()).toEqual([[15, 50, 15], 20, [15, 50, 15]])
  })

  test('dragging horizontally shows the adjacent date peek pill with entry dot and hides on release', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'hello',
      version: '1',
      knownDates: ['2026-04-30', '2026-05-01'],
      diaryListLoaded: true,
    })

    // Drag right (prev day: Apr 30) below threshold -> peek visible, not reached
    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 200, y: 240 },
      { type: 'touchmove', x: 250, y: 240 },
    ])
    const peek = page.locator('.editor-swipe-peek')
    await expect(peek).toBeVisible()
    await expect(peek).toHaveClass(/editor-swipe-peek--prev/)
    await expect(peek).not.toHaveClass(/is-reached/)
    await expect(peek).toContainText('Apr 30')
    await expect(peek.locator('.editor-swipe-peek-dot')).toBeVisible()

    // Drag past threshold -> is-reached class applied
    await dispatchTouchSequence(page, [
      { type: 'touchmove', x: 300, y: 240 },
    ])
    await expect(peek).toHaveClass(/is-reached/)

    // Release -> navigates and peek disappears
    await dispatchTouchSequence(page, [
      { type: 'touchend', x: 300, y: 240 },
    ])
    await expect(peek).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window.editorHarness.prevDayCount())).toBe(1)
  })

  test('pulling back before release cancels navigation and hides the peek pill', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'hello', version: '1' })

    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 320, y: 240 },
      { type: 'touchmove', x: 200, y: 240 },
      { type: 'touchmove', x: 230, y: 240 },
      { type: 'touchend', x: 230, y: 240 },
    ])

    await expect(page.locator('.editor-swipe-peek')).toHaveCount(0)
    expect(await page.evaluate(() => window.editorHarness.nextDayCount())).toBe(0)
  })

  test('swiping on the date header navigates between days', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'hello', version: '1' })

    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 240, y: 24 },
      { type: 'touchmove', x: 180, y: 24 },
      { type: 'touchend', x: 120, y: 24 },
    ], '.editor-date-group')
    await expect.poll(() => page.evaluate(() => window.editorHarness.nextDayCount())).toBe(1)

    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 120, y: 24 },
      { type: 'touchmove', x: 180, y: 24 },
      { type: 'touchend', x: 240, y: 24 },
    ], '.editor-date-group')
    await expect.poll(() => page.evaluate(() => window.editorHarness.prevDayCount())).toBe(1)
  })

  test('ignores swipes during IME composition and while pending navigation banner is open', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', initialContent: 'hello', version: '1', autoSave: false })

    await page.locator('textarea.editor-textarea').evaluate(el => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    })
    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 320, y: 240 },
      { type: 'touchmove', x: 260, y: 240 },
      { type: 'touchend', x: 200, y: 240 },
    ])
    expect(await page.evaluate(() => window.editorHarness.nextDayCount())).toBe(0)

    await page.locator('textarea.editor-textarea').evaluate(el => {
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })

    // Show pendingNavDate banner
    await page.evaluate(() => {
      window.editorHarness.setPendingNavDate('2026-05-02')
    })
    await expect(page.locator('.editor-nav-banner')).toBeVisible()
    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 320, y: 240 },
      { type: 'touchmove', x: 260, y: 240 },
      { type: 'touchend', x: 200, y: 240 },
    ])
    expect(await page.evaluate(() => window.editorHarness.nextDayCount())).toBe(0)
  })

  test('a vertical scroll gesture does not navigate', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'hello', version: '1' })

    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 300, y: 150 },
      { type: 'touchmove', x: 305, y: 250 },
      { type: 'touchend', x: 220, y: 400 },
    ])

    expect(await page.evaluate(() => window.editorHarness.prevDayCount())).toBe(0)
    expect(await page.evaluate(() => window.editorHarness.nextDayCount())).toBe(0)
  })

  test('a swipe while text is selected does not navigate', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { initialContent: 'hello world', version: '1' })

    await page.evaluate(() => {
      const ta = document.querySelector('textarea.editor-textarea') as HTMLTextAreaElement
      ta.setSelectionRange(0, 5)
    })
    await dispatchTouchSequence(page, [
      { type: 'touchstart', x: 320, y: 240 },
      { type: 'touchmove', x: 260, y: 240 },
      { type: 'touchend', x: 200, y: 240 },
    ])

    expect(await page.evaluate(() => window.editorHarness.nextDayCount())).toBe(0)
  })

  test.describe('touch input', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

    test('scrollable textarea preserves vertical scroll and vibrates via pointerup on horizontal swipe', async ({ page }) => {
      await page.addInitScript(() => {
        const w = window as unknown as {
          __vibrateCalls: Array<{ pattern: unknown; ok: boolean }>
          __pointerEvents: string[]
          __scrollPrevented: boolean[]
        }
        w.__vibrateCalls = []
        w.__pointerEvents = []
        w.__scrollPrevented = []
        const original = Navigator.prototype.vibrate
        if (typeof original === 'function') {
          Object.defineProperty(Navigator.prototype, 'vibrate', {
            configurable: true,
            value(this: Navigator, pattern: VibratePattern) {
              const ok = (original as (p: VibratePattern) => boolean).call(this, pattern)
              w.__vibrateCalls.push({ pattern, ok })
              return ok
            },
          })
        }
        const track = (e: PointerEvent) => {
          if (e.target instanceof HTMLElement && e.target.closest('.editor-scroll-wrap')) {
            w.__pointerEvents.push(e.type)
          }
        }
        window.addEventListener('pointerup', track, true)
        window.addEventListener('pointercancel', track, true)
        document.addEventListener('touchmove', e => {
          if (e.target instanceof HTMLElement && e.target.closest('.editor-scroll-wrap')) {
            w.__scrollPrevented.push(e.defaultPrevented)
          }
        }, { passive: true })
      })
      await loadHarness(page)
      const longContent = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} with enough content`).join('\n')
      await renderEditor(page, { initialContent: longContent, version: '1' })

      const textarea = page.locator('textarea.editor-textarea')
      const metrics = await textarea.evaluate(el => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }))
      expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight)

      const box = await textarea.boundingBox()
      if (!box) throw new Error('missing textarea bounding box')
      const midX = Math.round(box.x + box.width * 0.5)
      const midY = Math.round(box.y + box.height * 0.5)

      const cdp = await page.context().newCDPSession(page)
      try {
        // Vertical touch drag over the overflowing textarea must still scroll natively without navigating or vibrating.
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x: midX, y: midY + 80, id: 1 }],
        })
        for (let i = 1; i <= 5; i++) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: midX, y: midY + 80 - i * 30, id: 1 }],
          })
        }
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        })
        await expect.poll(() => textarea.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
        expect(await page.evaluate(() => window.editorHarness.prevDayCount())).toBe(0)
        expect(await page.evaluate(() => window.editorHarness.nextDayCount())).toBe(0)
        expect(await page.evaluate(() => (window as unknown as { __vibrateCalls: unknown[] }).__vibrateCalls)).toEqual([])
        const verticalMoves = await page.evaluate(() => (window as unknown as { __scrollPrevented: boolean[] }).__scrollPrevented)
        expect(verticalMoves.length).toBeGreaterThan(0)
        expect(verticalMoves).not.toContain(true)

        await page.evaluate(() => {
          const w = window as unknown as { __pointerEvents: string[]; __scrollPrevented: boolean[] }
          w.__pointerEvents = []
          w.__scrollPrevented = []
        })

        // Horizontal swipe over the scrollable textarea must end with pointerup (not pointercancel) and vibrate.
        const startX = Math.round(box.x + box.width * 0.25)
        const endX = Math.round(box.x + box.width * 0.75)
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x: startX, y: midY, id: 2 }],
        })
        for (let i = 1; i <= 5; i++) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: Math.round(startX + ((endX - startX) * i) / 5), y: midY - i * 6, id: 2 }],
          })
        }
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        })

        await expect.poll(() => page.evaluate(() => window.editorHarness.prevDayCount())).toBe(1)
        expect(await page.evaluate(() => (window as unknown as { __pointerEvents: string[] }).__pointerEvents)).toEqual(['pointerup'])
        expect(await page.evaluate(() => (window as unknown as { __vibrateCalls: unknown[] }).__vibrateCalls)).toEqual([{ pattern: 20, ok: true }])
        const horizontalMoves = await page.evaluate(() => (window as unknown as { __scrollPrevented: boolean[] }).__scrollPrevented)
        expect(horizontalMoves[0]).toBe(true)
        const more = page.getByRole('button', { name: 'More options' })
        await more.tap()
        await expect(more).toHaveAttribute('aria-expanded', 'true')
      } finally {
        await cdp.detach()
      }
    })
  })
})

test.describe('EntryEditor — fast-forward entry navigation', () => {
  test('jump buttons navigate to adjacent entries and disable at boundaries', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-10',
      initialContent: 'mid',
      version: '1',
      knownDates: ['2026-05-01', '2026-05-10', '2026-05-20'],
      diaryListLoaded: true,
    })

    const jumpButtons = page.locator('.editor-date-group button.btn-day-jump')
    const prevJump = jumpButtons.nth(0)
    const nextJump = jumpButtons.nth(1)

    await expect(prevJump).toBeEnabled()
    await expect(nextJump).toBeEnabled()
    await prevJump.click()
    await nextJump.click()
    expect(await page.evaluate(() => window.editorHarness.selectedDateCalls())).toEqual(['2026-05-01', '2026-05-20'])

    await page.evaluate(() => {
      window.editorHarness.clearCalls()
      window.editorHarness.setDate('2026-05-01')
    })
    await expect(prevJump).toBeDisabled()
    await expect(nextJump).toBeEnabled()

    await page.evaluate(() => window.editorHarness.setDate('2026-05-20'))
    await expect(prevJump).toBeEnabled()
    await expect(nextJump).toBeDisabled()
  })

  test('long-pressing prev day button does not double-navigate after date updates before release', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-10',
      initialContent: 'mid',
      version: '1',
      knownDates: ['2026-04-20', '2026-05-10'],
      diaryListLoaded: true,
    })

    const prevBtn = page.locator('.editor-date-group button.btn-day-nav:not(.btn-day-jump)').first()
    const box = await prevBtn.boundingBox()
    if (!box) throw new Error('missing prev day button bounding box')

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await expect.poll(() => page.evaluate(() => window.editorHarness.selectedDateCalls())).toEqual(['2026-04-20'])

    // Simulate parent updating date prop immediately before pointer release
    await page.evaluate(() => window.editorHarness.setDate('2026-04-20'))
    await expect(page.locator('.entry-date-text')).toContainText('April 20')

    await page.mouse.up()
    expect(await page.evaluate(() => window.editorHarness.prevDayCount())).toBe(0)
  })

  test.describe('touch input', () => {
    test.use({ hasTouch: true })

    test('touch long-pressing prev day button does not double-navigate on release', async ({ page }) => {
      await loadHarness(page)
      await renderEditor(page, {
        date: '2026-05-10',
        initialContent: 'mid',
        version: '1',
        knownDates: ['2026-04-20', '2026-05-10'],
        diaryListLoaded: true,
      })

      const prevBtn = page.locator('.editor-date-group button.btn-day-nav:not(.btn-day-jump)').first()
      const box = await prevBtn.boundingBox()
      if (!box) throw new Error('missing prev day button bounding box')
      const x = Math.round(box.x + box.width / 2)
      const y = Math.round(box.y + box.height / 2)

      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y, id: 1 }],
      })
      await expect.poll(() => page.evaluate(() => window.editorHarness.selectedDateCalls())).toEqual(['2026-04-20'])

      // Simulate parent updating date prop immediately before finger release
      await page.evaluate(() => window.editorHarness.setDate('2026-04-20'))
      await expect(page.locator('.entry-date-text')).toContainText('April 20')

      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await page.waitForTimeout(50)
      expect(await page.evaluate(() => window.editorHarness.prevDayCount())).toBe(0)

      // Subsequent quick touch tap should still trigger normal day navigation
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y, id: 1 }],
      })
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await expect.poll(() => page.evaluate(() => window.editorHarness.prevDayCount())).toBe(1)
    })
  })
})

test.describe('EntryEditor — Add as Milestone', () => {
  test('shows "Add as Milestone" in more menu when onMilestoneAdd is provided', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', enableMilestoneAdd: true })

    await page.getByRole('button', { name: 'More options' }).click()
    await expect(page.getByText('Add as Milestone')).toBeVisible()
  })

  test('hides "Add as Milestone" when onMilestoneAdd is not provided', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01' })

    await page.getByRole('button', { name: 'More options' }).click()
    await expect(page.getByText('Add as Milestone')).toHaveCount(0)
  })

  test('clicking "Add as Milestone" opens a modal dialog with the entry date pre-filled', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-06-14', enableMilestoneAdd: true })

    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByText('Add as Milestone').click()

    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await expect(dialog).toBeVisible()
    await expect(page.locator('.more-menu')).toHaveCount(0)
    // Date picker button has accessible name "Date" (from label) but shows the pre-filled date as text
    await expect(dialog.getByRole('button', { name: 'Date' })).toContainText('2026-06-14')
    await expect(dialog.getByLabel('Name (e.g. Birthday)')).toBeVisible()
  })

  test('shows yearly/one-time toggle in the inline form', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', enableMilestoneAdd: true })

    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByText('Add as Milestone').click()

    await expect(page.getByRole('button', { name: 'Yearly' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'One-time' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Yearly' })).toHaveClass(/active/)
  })

  test('keeps dialog visible and prevents save when label is empty', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', enableMilestoneAdd: true })

    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByText('Add as Milestone').click()
    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await expect(dialog).toBeVisible()
    // Click Add without filling label — native or custom validation keeps dialog open
    await dialog.getByRole('button', { name: 'Add' }).click()

    await expect(dialog).toBeVisible()
    const calls = await page.evaluate(() => window.editorHarness.milestoneAddCalls())
    expect(calls).toHaveLength(0)
  })

  test('calls onMilestoneAdd with label, date, and recurring=true by default', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-06-14', enableMilestoneAdd: true })

    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByText('Add as Milestone').click()
    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await dialog.getByLabel('Name (e.g. Birthday)').fill('Wedding Anniversary')
    await dialog.getByRole('button', { name: 'Add' }).click()

    const calls = await page.evaluate(() => window.editorHarness.milestoneAddCalls())
    expect(calls).toHaveLength(1)
    expect(calls[0].label).toBe('Wedding Anniversary')
    expect(calls[0].date).toBe('2026-06-14')
    expect(calls[0].recurring).toBe(true)
  })

  test('calls onMilestoneAdd with recurring=false when One-time is selected', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', enableMilestoneAdd: true })

    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByText('Add as Milestone').click()
    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await dialog.getByLabel('Name (e.g. Birthday)').fill('Concert')
    await dialog.getByRole('button', { name: 'One-time' }).click()
    await dialog.getByRole('button', { name: 'Add' }).click()

    const calls = await page.evaluate(() => window.editorHarness.milestoneAddCalls())
    expect(calls[0].recurring).toBe(false)
  })

  test('closes modal after successful add', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', enableMilestoneAdd: true })

    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByText('Add as Milestone').click()
    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await dialog.getByLabel('Name (e.g. Birthday)').fill('Birthday')
    await dialog.getByRole('button', { name: 'Add' }).click()

    await expect(dialog).toBeHidden()
    await expect(page.locator('.more-menu')).toHaveCount(0)
  })

  test('cancel button closes the modal', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, { date: '2026-05-01', enableMilestoneAdd: true })

    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByText('Add as Milestone').click()
    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await expect(dialog).toBeVisible()
    await expect(page.locator('.more-menu')).toHaveCount(0)

    await dialog.getByRole('button', { name: 'Cancel' }).click()

    await expect(dialog).toBeHidden()
    await expect(page.locator('.more-menu')).toHaveCount(0)
  })

  test('"Add as Milestone" is disabled when at 50-milestone limit', async ({ page }) => {
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      enableMilestoneAdd: true,
      milestones: Array.from({ length: 50 }, (_, i) => ({
        id: `m${i}`,
        label: `Milestone ${i}`,
        date: `2020-${String((i % 12) + 1).padStart(2, '0')}-01`,
      })),
    })

    await page.getByRole('button', { name: 'More options' }).click()
    await expect(page.getByText('Add as Milestone')).toBeDisabled()
  })
})

test.describe('EntryEditor — related entries', () => {
  test('keeps the mobile memory button mounted and enabled while the next day loads', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 844 })
    await page.addInitScript(() => localStorage.setItem('linger_language', 'ja'))
    await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01', initialContent: 'First day', version: '1', s3BackupEnabled: false,
      relatedDates: ['2026-04-30'],
    })
    const button = page.locator('.editor-mobile-memory')
    await expect(button).toBeVisible()
    const bodyTop = () => page.locator('.editor-scroll-wrap').evaluate(el => el.getBoundingClientRect().top)
    await expect(page.getByLabel('Google Drive に保存済み')).toBeVisible()
    await expect(page.locator('.editor-drive-status')).toBeHidden()
    const top = await bodyTop()
    const original = await button.elementHandle()
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'Next day', '1')
      window.editorHarness.blockGetContent('2026-05-02')
      window.editorHarness.setDate('2026-05-02')
    })
    await expect(button).toBeEnabled()
    await expect(button).toBeVisible()
    await expect(page.locator('.entry-skeleton')).toBeVisible()
    await expect(button).toHaveCSS('opacity', '1')
    await expect(page.locator('.editor-related')).toHaveCount(0)
    const drive = page.locator('.editor-meta-sync .editor-meta-drive-slot')
    await expect(drive.locator('.editor-meta-badge--loading svg')).toBeVisible()
    await expect(drive.locator('.editor-meta-badge-status, .editor-drive-status')).toHaveCount(0)
    await expect(page.getByLabel('Google Drive に保存済み')).toHaveCount(0)
    expect(await bodyTop()).toBeCloseTo(top, 0)
    await page.evaluate(() => window.editorHarness.unblockGetContent())
    await expect(button).toBeEnabled()
    expect(await original!.evaluate(el => el.isConnected)).toBe(true)
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('Next day')
    await expect(page.getByLabel('Google Drive に保存済み')).toBeVisible()
    expect(await bodyTop()).toBeCloseTo(top, 0)
  })

  test('opens the mobile related preview once loading finishes when tapped immediately after switching days', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 844 })
    await page.addInitScript(() => localStorage.setItem('linger_language', 'ja'))
    await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01', initialContent: 'First day', version: '1', s3BackupEnabled: false,
      relatedDates: ['2026-04-30'],
    })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-04-30', 'Related entry body', '1')
      window.editorHarness.setContentForDate('2026-05-02', 'Next day', '1')
      window.editorHarness.blockGetContent('2026-05-02')
      window.editorHarness.setDate('2026-05-02')
    })
    const button = page.locator('.editor-mobile-memory')
    await button.click()
    const preview = page.locator('.related-preview-dialog')
    await expect(preview.locator('.entry-skeleton')).toBeVisible()

    await page.evaluate(() => window.editorHarness.unblockGetContent())
    await expect(preview).toBeVisible()
    await expect(preview.locator('.related-preview-content')).toHaveText('Related entry body')
  })

  test('opens the mobile related preview when tapped after the entry loads but before related dates arrive', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 844 })
    await page.addInitScript(() => localStorage.setItem('linger_language', 'ja'))
    await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01', initialContent: 'First day', version: '1', s3BackupEnabled: false,
      relatedDates: ['2026-04-30'],
    })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-04-30', 'Related entry body', '1')
      window.editorHarness.setContentForDate('2026-05-02', 'Next day', '1')
      window.editorHarness.blockGetContent('2026-05-02')
      window.editorHarness.setRelatedDates([], true)
      window.editorHarness.setDate('2026-05-02')
    })
    const button = page.locator('.editor-mobile-memory')
    await page.evaluate(() => window.editorHarness.unblockGetContent())
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('Next day')
    await expect(button).toBeVisible()
    await button.click()
    const preview = page.locator('.related-preview-dialog')
    await expect(preview.locator('.entry-skeleton')).toBeVisible()

    await page.evaluate(() => window.editorHarness.setRelatedDates(['2026-04-30'], false))
    await expect(preview).toBeVisible()
    await expect(preview.locator('.related-preview-content')).toHaveText('Related entry body')
  })

  test('explains when a pending mobile related tap finishes with no matches', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 844 })
    await page.addInitScript(() => localStorage.setItem('linger_language', 'ja'))
    await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01', initialContent: 'First day', version: '1', s3BackupEnabled: false,
      relatedDates: ['2026-04-30'],
    })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-05-02', 'Unique day', '1')
      window.editorHarness.blockGetContent('2026-05-02')
      window.editorHarness.setRelatedDates([], true)
      window.editorHarness.setDate('2026-05-02')
    })
    const button = page.locator('.editor-mobile-memory')
    await button.click()
    const preview = page.locator('.related-preview-dialog')
    await expect(preview.locator('.entry-skeleton')).toBeVisible()

    await page.evaluate(() => window.editorHarness.unblockGetContent())
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('Unique day')
    await page.evaluate(() => window.editorHarness.setRelatedDates([], false))
    await expect(button).toHaveCount(0)
    await expect(preview.getByRole('status')).toHaveText('関連する日記は見つかりませんでした。')
    await preview.getByRole('button', { name: '閉じる' }).click()
    await expect(preview).toBeHidden()
  })

  test('skips future and removed suggestions on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.clock.setFixedTime(new Date(2026, 4, 1, 12))
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01', initialContent: 'Today', version: '1',
      knownDates: ['2026-05-01', '2026-05-02'],
      relatedDates: ['2026-05-02', '2026-04-30'],
    })
    await expect(page.locator('textarea.editor-textarea')).toHaveValue('Today')
    await expect(page.locator('.editor-mobile-memory')).toHaveCount(0)
  })

  test('uses a past anniversary in the footer when all ranked dates are ineligible', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.clock.setFixedTime(new Date(2026, 4, 1, 12))
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-04-29', initialContent: 'Diary', version: '1',
      knownDates: ['2026-04-29', '2026-05-02', '2025-04-29'],
      relatedDates: ['2026-04-29', '2026-05-02', '2026-04-30'],
    })
    await page.evaluate(() => window.editorHarness.setContentForDate('2025-04-29', 'Last year', '1'))
    const items = page.locator('.editor-related .editor-related-item')
    await expect(items).toHaveCount(1)
    await items.click()
    await expect(page.locator('.related-preview-content')).toHaveText('Last year')
  })

  test('shows related entry pills and opens a preview', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await loadHarness(page)
    await renderEditor(page, {
      date: '2026-05-01',
      initialContent: 'An entry with related memories',
      relatedDates: ['2026-01-10', '2025-12-20'],
    })
    await page.evaluate(() => {
      window.editorHarness.setContentForDate('2026-01-10', 'A related diary entry.', '1')
    })

    await expect(page.locator('.editor-related')).toBeVisible()
    await expect(page.locator('.editor-related-item')).toHaveCount(2)
    await page.locator('.editor-related-item').first().click()
    await expect(page.locator('.related-preview-content')).toHaveText('A related diary entry.')
  })
})

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 800 }]) {
  test(`keeps the day navigation buttons in place across dates (${viewport.width}px)`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await loadHarness(page)
    const thisYear = await page.evaluate(() => new Date().getFullYear())
    // Desktop sizes current-year (no year shown) and other-year labels separately;
    // mobile pins the buttons, so both groups must match there as well.
    const groups = [
      ['05-01', '09-30', '12-23', '01-07'].map(md => `${thisYear}-${md}`),
      ['11-26', '02-01', '09-27', '05-03'].map(md => `${thisYear - 1}-${md}`),
    ]
    const all = new Set<string>()
    for (const dates of groups) {
      const positions = new Set<string>()
      for (const date of dates) {
        await renderEditor(page, { date, initialContent: '' })
        await expect(page.locator('.entry-date-text')).toBeVisible()
        const rects = await page.locator('.btn-day-nav').evaluateAll(els =>
          els.map(el => { const r = el.getBoundingClientRect(); return `${Math.round(r.left)},${Math.round(r.top)}` }).join('|'))
        positions.add(rects)
        all.add(rects)
      }
      expect([...positions]).toHaveLength(1)
    }
    if (viewport.width < 768) expect([...all]).toHaveLength(1)
  })
}
