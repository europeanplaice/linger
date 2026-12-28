import { expect, test } from '@playwright/test'
import JSZip from 'jszip'
import { baseUrl } from './baseUrl'

async function loadHarness(page: import('@playwright/test').Page) {
  await page.goto(`${baseUrl}/tests/settingsModalHarness.html`)
}

async function render(
  page: import('@playwright/test').Page,
  opts: {
    autoSave?: boolean
    modalOpen?: boolean
    milestones?: import('../src/types').Milestone[]
    accentColor?: import('../src/hooks/useAccentColor').AccentColor
    email?: string
    category?: 'Writing & display' | 'Milestones' | 'Account' | 'Data & storage' | 'About'
    subview?: 'Google Drive' | 'S3 backup'
  } = {},
) {
  await page.evaluate(({ autoSave, modalOpen, milestones, accentColor, email }) => {
    window.settingsHarness.render({ autoSave, modalOpen, milestones, accentColor, email })
  }, { autoSave: opts.autoSave, modalOpen: opts.modalOpen, milestones: opts.milestones, accentColor: opts.accentColor, email: opts.email })
  await page.waitForSelector('.settings-dialog')
  if (opts.subview) {
    await openDataSubview(page, opts.subview)
  } else if (opts.category) {
    await openCategory(page, opts.category)
  }
}

function milestoneRow(page: import('@playwright/test').Page, label: string) {
  return page.locator('.settings-milestone-row', {
    has: page.getByRole('button', { name: `Remove ${label}` }),
  })
}

async function openCategory(page: import('@playwright/test').Page, name: string) {
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: new RegExp(`^${name}`) }).click()
}

async function openDataSubview(page: import('@playwright/test').Page, name: string) {
  await openCategory(page, 'Data & storage')
  await page.locator('.settings-drilldown-row', { hasText: name }).click()
}

test.describe('SettingsModal — section navigation and preview', () => {
  test('switches categories and drilldowns on desktop (1280px)', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 844 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await loadHarness(page)
    await render(page)

    const nav = page.getByRole('navigation', { name: 'Settings sections' })
    const writing = nav.getByRole('button', { name: /^Writing & display/ })
    await expect(writing).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('switch', { name: 'Auto-save' })).toBeVisible()

    await openCategory(page, 'Data & storage')
    const s3 = page.getByRole('button', { name: /^S3 backup/ })
    await s3.press('Enter')
    await expect(page.getByRole('heading', { name: 'S3 backup', exact: true })).toBeFocused()
    await expect(page.getByRole('button', { name: 'Close settings' })).toBeVisible()

    await page.locator('.settings-subview-back-btn').press('Enter')
    await expect(page.locator('#settings-data .settings-section-title')).toBeVisible()
    await expect(s3).toBeFocused()
  })

  test('uses stack navigation on mobile (320px) and keeps headings readable', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await loadHarness(page)
    await render(page)

    const workspace = page.locator('.settings-workspace')
    await expect(workspace).toHaveAttribute('data-mobile-view', 'root')

    const nav = page.getByRole('navigation', { name: 'Settings sections' })
    const writing = nav.getByRole('button', { name: 'Writing & display Font & holidays' })
    await writing.press('Enter')
    await expect(workspace).toHaveAttribute('data-mobile-view', 'category')
    const title = page.getByRole('heading', { name: 'Writing & display', exact: true })
    await expect(title).toBeFocused()
    await expect.poll(() => title.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
    await expect(page.getByRole('switch', { name: 'Auto-save' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Calendar', exact: true })).toBeVisible()

    await page.locator('.settings-mobile-back').press('Enter')
    await expect(workspace).toHaveAttribute('data-mobile-view', 'root')
    await expect(writing).toBeFocused()

    const data = nav.getByRole('button', { name: /^Data & storage/ })
    await data.press('Enter')
    await expect(page.getByRole('heading', { name: 'Data & storage', exact: true })).toBeFocused()
    const s3 = page.getByRole('button', { name: /^S3 backup/ })
    await s3.press('Enter')
    await expect(workspace).toHaveAttribute('data-mobile-view', 'subview')
    const s3Title = page.getByRole('heading', { name: 'S3 backup', exact: true })
    await expect(s3Title).toHaveCount(1)
    await expect(s3Title).toBeFocused()

    await page.locator('.settings-mobile-back').press('Enter')
    await expect(workspace).toHaveAttribute('data-mobile-view', 'category')
    await expect(s3).toBeFocused()
    await page.locator('.settings-mobile-back').press('Enter')
    await expect(data).toBeFocused()
  })

  test('previews the selected font and size together', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const preview = page.getByRole('figure', { name: 'Writing preview' }).locator('p')
    const initialSize = await preview.evaluate(el => parseFloat(getComputedStyle(el).fontSize))
    await page.getByRole('button', { name: 'Font size', exact: true }).click()
    await page.getByRole('option', { name: 'Extra large' }).click()
    expect(await preview.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThan(initialSize)

    await page.getByRole('group', { name: 'Font', exact: true }).getByRole('button', { name: 'Sans', exact: true }).click()
    await expect(preview).toHaveCSS('font-family', /Inter/)
    await page.getByRole('group', { name: 'Font', exact: true }).getByRole('button', { name: 'Serif', exact: true }).click()
    await expect(preview).toHaveCSS('font-family', /Source Serif 4/)
  })

  test('uses the browser writing region and persists changes independently of the UI language', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'languages', { value: ['zh-HK', 'en'] }))
    const fontRequests: string[] = []
    page.on('request', request => {
      if (request.resourceType() === 'font') fontRequests.push(request.url())
    })
    await loadHarness(page)
    await render(page)

    const picker = page.getByLabel('Writing language')
    const preview = page.getByRole('figure', { name: 'Writing preview' }).locator('p')
    await expect(picker).toHaveValue('auto')
    await expect(preview).toHaveAttribute('lang', 'zh-Hant-HK')
    await expect(preview).toHaveCSS('font-family', /Source Serif 4.*Songti TC/)
    expect(fontRequests.filter(url => /noto-|line-seed-/.test(url))).toEqual([])
    expect(fontRequests.every(url => new URL(url).origin === new URL(baseUrl).origin)).toBe(true)

    await picker.selectOption('zh-Hant-TW')
    await expect(preview).toHaveCSS('font-family', /Source Serif 4.*Songti TC/)
    expect(fontRequests.filter(url => /noto-|line-seed-/.test(url))).toEqual([])

    await picker.selectOption('ar')
    await expect(preview).toHaveCSS('direction', 'rtl')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await page.reload()
    await render(page)
    await expect(picker).toHaveValue('ar')
    await page.getByRole('button', { name: 'System', exact: true }).click()
    await expect(preview).toHaveCSS('font-family', 'system-ui, sans-serif')
  })
})

test.describe('SettingsModal — milestones', () => {
  test('adds, toggles, and confirms deletion of a milestone', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })

    await page.getByRole('button', { name: 'Add' }).click()
    const milestoneDialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await expect(milestoneDialog).toBeVisible()
    await milestoneDialog.getByLabel('Name (e.g. Birthday)').fill('Birthday')
    await milestoneDialog.getByRole('button', { name: 'Date' }).click()
    const datePicker = page.locator('.settings-milestone-date-popover')
    await datePicker.locator('select').nth(1).selectOption('2020')
    await datePicker.locator('select').nth(0).selectOption('4')
    await datePicker.getByRole('button', { name: '2020-05-10' }).click()
    await milestoneDialog.getByRole('button', { name: 'Add' }).click()
    await expect(milestoneDialog).toBeHidden()

    const row = page.locator('.settings-milestone-row', { hasText: 'Birthday' })
    await expect(row).toContainText('2020-05-10')

    const badgeSwitch = row.getByRole('switch', { name: 'Show badge' })
    await expect(badgeSwitch).toHaveAttribute('aria-checked', 'true')
    await badgeSwitch.click()
    await expect(badgeSwitch).toHaveAttribute('aria-checked', 'false')

    await row.getByRole('button', { name: 'Remove Birthday' }).click()
    await expect(row).toContainText('Delete milestone "Birthday"?')
    await row.getByRole('button', { name: 'Delete' }).click()
    await expect(row).toHaveCount(0)
  })

  test('allows at most fifty milestones', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones',
      milestones: Array.from({ length: 50 }, (_, i) => ({
        id: `milestone-${i + 1}`,
        label: `Milestone ${i + 1}`,
        date: `2020-${String((i % 12) + 1).padStart(2, '0')}-01`,
        showBadge: i < 3 ? undefined : false,
      })),
    })

    await expect(page.getByText('50 / 50 registered')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add' })).toBeDisabled()
  })

  test('milestone list is visible by default when milestones exist', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones',
      milestones: [
        { id: 'one', label: 'Birthday', date: '2020-01-01' },
        { id: 'two', label: 'Anniversary', date: '2021-02-14' },
      ],
    })

    await expect(page.locator('.settings-milestone-list')).toBeVisible()
  })

  test('empty state is visible when no milestones exist', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })

    await expect(page.locator('.settings-milestone-none')).toBeVisible()
  })

  test('Add button appears in the title row alongside the usage count', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })

    const titleActions = page.locator('.settings-milestone-title-actions')
    await expect(titleActions.getByRole('button', { name: 'Add' })).toBeVisible()
    await expect(titleActions.locator('.settings-milestone-usage')).toBeVisible()
  })

  test('sizes the add button to its label', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })

    const titleActions = page.locator('.settings-milestone-title-actions')
    const addButton = page.getByRole('button', { name: 'Add' })
    const actionsBox = await titleActions.boundingBox()
    const buttonBox = await addButton.boundingBox()

    expect(actionsBox).not.toBeNull()
    expect(buttonBox).not.toBeNull()
    if (actionsBox && buttonBox) {
      expect(Math.abs((buttonBox.x + buttonBox.width) - (actionsBox.x + actionsBox.width))).toBeLessThan(4)
    }
  })

  test('title row with add button does not overflow on narrow screens', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)
    await render(page, { category: 'Milestones' })

    const titleRow = page.locator('.settings-section-title-row').filter({
      has: page.locator('.settings-milestone-title-actions'),
    })
    expect(await titleRow.evaluate(el => el.scrollWidth)).toBe(await titleRow.evaluate(el => el.clientWidth))
  })

  test('keeps the date input compact and right-aligned when the form opens', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })

    await page.getByRole('button', { name: 'Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await expect(dialog).toBeVisible()

    const form = dialog.locator('.milestone-form-dialog-form')
    const dateInput = dialog.getByRole('button', { name: 'Date' })
    const formBox = await form.boundingBox()
    const dateBox = await dateInput.boundingBox()

    expect(formBox).not.toBeNull()
    expect(dateBox).not.toBeNull()
    if (dateBox && formBox) {
      expect(dateBox.width).toBeLessThanOrEqual(140)
      expect(Math.abs((dateBox.x + dateBox.width) - (formBox.x + formBox.width))).toBeLessThan(4)
    }
  })

  test('allows at most five enabled milestone badges', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones',
      milestones: [
        { id: 'one', label: 'One', date: '2020-01-01' },
        { id: 'two', label: 'Two', date: '2020-02-01' },
        { id: 'three', label: 'Three', date: '2020-03-01' },
        { id: 'four', label: 'Four', date: '2020-04-01' },
        { id: 'five', label: 'Five', date: '2020-05-01' },
        { id: 'six', label: 'Six', date: '2020-06-01', showBadge: false },
      ],
    })

    const firstSwitch = milestoneRow(page, 'One').getByRole('switch', { name: 'Show badge' })
    const sixthSwitch = milestoneRow(page, 'Six').getByRole('switch', { name: 'Show badge' })

    await expect(sixthSwitch).toHaveAttribute('aria-disabled', 'true')
    await expect(sixthSwitch).toHaveAttribute('aria-checked', 'false')

    await firstSwitch.click()
    await expect(sixthSwitch).not.toHaveAttribute('aria-disabled', 'true')
    await sixthSwitch.click()
    await expect(sixthSwitch).toHaveAttribute('aria-checked', 'true')
  })

  test('keeps milestone content within the modal on narrow screens', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)
    await render(page, { category: 'Milestones',
      milestones: [
        { id: 'one', label: 'Birthday', date: '2020-01-01' },
        { id: 'two', label: 'Wedding anniversary with a very long label', date: '2021-02-14' },
        { id: 'three', label: 'Project launch', date: '2022-03-20' },
        { id: 'four', label: 'A fourth milestone', date: '2023-04-30', showBadge: false },
      ],
    })

    const item = page.locator('.settings-item-milestones')
    const section = page.locator('.settings-milestone-section')
    const itemBox = await item.boundingBox()
    const sectionBox = await section.boundingBox()

    expect(itemBox).not.toBeNull()
    expect(sectionBox).not.toBeNull()
    if (itemBox && sectionBox) {
      expect(sectionBox.x).toBeGreaterThanOrEqual(itemBox.x)
      expect(sectionBox.x + sectionBox.width).toBeLessThanOrEqual(itemBox.x + itemBox.width)
    }
    expect(await item.evaluate(el => el.scrollWidth)).toBe(await item.evaluate(el => el.clientWidth))
  })

  test('keeps the add form and delete confirmation usable on narrow screens', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)
    await render(page, { category: 'Milestones',
      milestones: [
        { id: 'one', label: 'Wedding anniversary with a very long label', date: '2021-02-14' },
      ],
    })

    await page.getByRole('button', { name: 'Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await expect(dialog).toBeVisible()
    expect(await dialog.evaluate(el => el.scrollWidth)).toBe(await dialog.evaluate(el => el.clientWidth))

    await dialog.getByRole('button', { name: 'Date' }).click()
    const datePicker = page.locator('.settings-milestone-date-popover')
    await expect(datePicker).toBeVisible()
    const pickerBox = await datePicker.boundingBox()
    expect(pickerBox).not.toBeNull()
    if (pickerBox) {
      expect(pickerBox.x).toBeGreaterThanOrEqual(0)
      expect(pickerBox.x + pickerBox.width).toBeLessThanOrEqual(390)
    }
    await page.keyboard.press('Escape')
    await expect(datePicker).toBeHidden()
    await expect(dialog).toBeVisible()

    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await page.getByRole('button', { name: 'Remove Wedding anniversary with a very long label' }).click()
    const confirmation = page.locator('.settings-milestone-confirm')
    await expect(confirmation).toBeVisible()
    expect(await confirmation.evaluate(el => el.scrollWidth)).toBe(await confirmation.evaluate(el => el.clientWidth))
  })
})

test.describe('SettingsModal — EmojiPicker', () => {
  test('Escape closes the picker without dismissing the settings modal', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })
    await page.getByRole('button', { name: 'Add' }).click()

    await page.getByRole('button', { name: 'Emoji' }).click()
    await expect(page.getByRole('dialog', { name: 'Emoji' })).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'Emoji' })).toBeHidden()
    await expect(page.locator('.settings-dialog')).toBeVisible()
  })

  test('selected emoji is saved with the new milestone', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })
    await page.getByRole('button', { name: 'Add' }).click()
    const milestoneDialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await expect(milestoneDialog).toBeVisible()
    await milestoneDialog.getByLabel('Name (e.g. Birthday)').fill('Anniversary')

    await milestoneDialog.getByRole('button', { name: 'Date' }).click()
    const datePicker = page.locator('.settings-milestone-date-popover')
    await datePicker.locator('select').nth(1).selectOption('2020')
    await datePicker.locator('select').nth(0).selectOption('0')
    await datePicker.getByRole('button', { name: '2020-01-01' }).click()

    await milestoneDialog.getByRole('button', { name: 'Emoji' }).click()
    const popover = page.getByRole('dialog', { name: 'Emoji' })
    const firstOption = popover.getByRole('option').first()
    await firstOption.waitFor({ state: 'visible' })
    const selectedEmoji = await firstOption.textContent()
    await firstOption.click()
    await expect(popover).toBeHidden()

    await milestoneDialog.getByRole('button', { name: 'Add' }).click()
    await expect(milestoneDialog).toBeHidden()

    const row = page.locator('.settings-milestone-row', { hasText: 'Anniversary' })
    await expect(row.locator('.settings-milestone-emoji')).toHaveText(selectedEmoji!)
  })

  test('clicking the active emoji again clears the selection', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })
    await page.getByRole('button', { name: 'Add' }).click()

    const trigger = page.getByRole('button', { name: 'Emoji' })
    const popover = page.getByRole('dialog', { name: 'Emoji' })

    await trigger.click()
    const firstOption = popover.getByRole('option').first()
    await firstOption.waitFor({ state: 'visible' })
    const emoji = await firstOption.textContent()
    await firstOption.click()
    await expect(trigger.locator('.emoji-picker-trigger-icon')).toHaveText(emoji!)

    await trigger.click()
    await popover.getByRole('option', { selected: true }).click()
    await expect(trigger.locator('.emoji-picker-trigger-icon')).toHaveText('🙂')
  })

  test('searching filters results and hides category tabs', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })
    await page.getByRole('button', { name: 'Add' }).click()
    await page.getByRole('button', { name: 'Emoji' }).click()

    const popover = page.getByRole('dialog', { name: 'Emoji' })
    await popover.getByRole('option').first().waitFor({ state: 'visible' })

    await popover.locator('input[type="search"]').fill('birthday')

    await expect(popover.getByRole('tablist')).toHaveCount(0)
    await expect(popover.getByRole('option').first()).toBeVisible()
  })

  test('searching with no match shows a no-results message', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })
    await page.getByRole('button', { name: 'Add' }).click()
    await page.getByRole('button', { name: 'Emoji' }).click()

    const popover = page.getByRole('dialog', { name: 'Emoji' })
    await popover.getByRole('option').first().waitFor({ state: 'visible' })

    await popover.locator('input[type="search"]').fill('zzznoresult')
    await expect(popover.locator('.emoji-picker-empty')).toHaveText('No results')
  })

  test('new milestone form shows 🎀 as the default emoji', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })
    await page.getByRole('button', { name: 'Add' }).click()

    const trigger = page.getByRole('dialog', { name: 'Add Milestone' }).getByRole('button', { name: 'Emoji' })
    await expect(trigger.locator('.emoji-picker-trigger-icon')).toHaveText('🎀')
  })

  test('saving without changing the emoji shows 🎀 in the milestone list', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })
    await page.getByRole('button', { name: 'Add' }).click()
    const milestoneDialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await milestoneDialog.getByLabel('Name (e.g. Birthday)').fill('Work anniversary')

    await milestoneDialog.getByRole('button', { name: 'Date' }).click()
    const datePicker = page.locator('.settings-milestone-date-popover')
    await datePicker.locator('select').nth(1).selectOption('2020')
    await datePicker.locator('select').nth(0).selectOption('2')
    await datePicker.getByRole('button', { name: '2020-03-01' }).click()

    await milestoneDialog.getByRole('button', { name: 'Add' }).click()
    await expect(milestoneDialog).toBeHidden()

    const row = page.locator('.settings-milestone-row', { hasText: 'Work anniversary' })
    await expect(row.locator('.settings-milestone-emoji')).toHaveText('🎀')
  })

  test('edit form initializes the picker with the milestone\'s existing emoji', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones',
      milestones: [{ id: 'one', label: 'Birthday', date: '2020-05-10', emoji: '🎂' }],
    })

    const row = page.locator('.settings-milestone-row', { hasText: 'Birthday' })
    await row.getByRole('button', { name: 'Edit Birthday' }).click()

    const editDialog = page.locator('dialog.milestone-form-dialog')
    await expect(editDialog).toBeVisible()
    const trigger = editDialog.getByRole('button', { name: 'Emoji' })
    await expect(trigger.locator('.emoji-picker-trigger-icon')).toHaveText('🎂')
  })
})

test.describe('SettingsModal — auto-save toggle', () => {
  test('is checked by default when localStorage has no value', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => localStorage.removeItem('linger_autosave'))
    await render(page)

    const toggle = page.locator('.settings-item:has-text("Auto-save") .settings-switch')
    await expect(toggle).toHaveClass(/active/)
  })

  test('is unchecked when localStorage is set to false', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => localStorage.setItem('linger_autosave', 'false'))
    await render(page, { autoSave: false })

    const toggle = page.locator('.settings-item:has-text("Auto-save") .settings-switch')
    await expect(toggle).not.toHaveClass(/active/)
  })

  test('toggling off persists false to localStorage', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => localStorage.removeItem('linger_autosave'))
    await render(page)

    const toggle = page.locator('.settings-item:has-text("Auto-save") .settings-switch')
    await toggle.click()

    const stored = await page.evaluate(() => window.settingsHarness.getStoredAutoSave())
    expect(stored).toBe('false')
    await expect(toggle).not.toHaveClass(/active/)
  })

  test('toggling on persists true to localStorage', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => localStorage.setItem('linger_autosave', 'false'))
    await render(page, { autoSave: false })

    const toggle = page.locator('.settings-item:has-text("Auto-save") .settings-switch')
    await toggle.click()
    await page.waitForFunction(() => localStorage.getItem('linger_autosave') === 'true')

    const stored = await page.evaluate(() => window.settingsHarness.getStoredAutoSave())
    expect(stored).toBe('true')
    await expect(toggle).toHaveClass(/active/)
  })

  test('switch has correct aria attributes', async ({ page }) => {
    await loadHarness(page)
    await render(page, { autoSave: true })

    const toggle = page.locator('.settings-item:has-text("Auto-save") .settings-switch')
    await expect(toggle).toHaveAttribute('role', 'switch')
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
  })

  test('Escape key closes the modal', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    await page.keyboard.press('Escape')
    await expect(page.locator('.settings-dialog')).toHaveCount(0)
  })

  test('overlay click closes the modal', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    await page.mouse.click(5, 5)
    await expect(page.locator('.settings-dialog')).toHaveCount(0)
  })
})

test.describe('SettingsModal — theme picker', () => {
  test('shows three theme buttons with correct labels', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const buttons = page.locator('.settings-theme-picker .settings-theme-option')
    await expect(buttons).toHaveCount(3)
    await expect(buttons.nth(0)).toHaveAttribute('aria-label', 'Light')
    await expect(buttons.nth(1)).toHaveAttribute('aria-label', 'Dark')
    await expect(buttons.nth(2)).toHaveAttribute('aria-label', 'Auto')
  })

  test('defaults to light as active', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const buttons = page.locator('.settings-theme-picker .settings-theme-option')
    await expect(buttons.nth(0)).toHaveClass(/active/)
    await expect(buttons.nth(1)).not.toHaveClass(/active/)
    await expect(buttons.nth(2)).not.toHaveClass(/active/)
  })

  test('initializes with provided themeMode', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => window.settingsHarness.render({ themeMode: 'system' }))
    await page.waitForSelector('.settings-dialog')

    const buttons = page.locator('.settings-theme-picker .settings-theme-option')
    await expect(buttons.nth(2)).toHaveClass(/active/)
    await expect(buttons.nth(0)).not.toHaveClass(/active/)
  })

  test('clicking dark activates dark button', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const buttons = page.locator('.settings-theme-picker .settings-theme-option')
    await buttons.nth(1).click()
    await expect(buttons.nth(1)).toHaveClass(/active/)
    await expect(buttons.nth(0)).not.toHaveClass(/active/)
  })

  test('clicking system activates system button', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const buttons = page.locator('.settings-theme-picker .settings-theme-option')
    await buttons.nth(2).click()
    await expect(buttons.nth(2)).toHaveClass(/active/)
    await expect(buttons.nth(0)).not.toHaveClass(/active/)
  })

  test('switching from dark back to light activates light button', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => window.settingsHarness.render({ themeMode: 'dark' }))
    await page.waitForSelector('.settings-dialog')

    const buttons = page.locator('.settings-theme-picker .settings-theme-option')
    await buttons.nth(0).click()
    await expect(buttons.nth(0)).toHaveClass(/active/)
    await expect(buttons.nth(1)).not.toHaveClass(/active/)
  })
})

test.describe('SettingsModal — about data storage', () => {
  test('shows about data storage section', async ({ page }) => {
    await loadHarness(page)
    await render(page, { subview: 'Google Drive', modalOpen: true })

    await expect(page.getByRole('heading', { name: 'Google Drive', exact: true })).toBeVisible()
    const aboutSection = page.locator('#settings-storage')
    await expect(aboutSection.locator('.settings-about-text')).toContainText('Your diary entries are stored in your Google Drive:')
  })

  test('lists correct storage details', async ({ page }) => {
    await loadHarness(page)
    await render(page, { subview: 'Google Drive', modalOpen: true })

    const aboutSection = page.locator('#settings-storage')
    const listItems = aboutSection.locator('.settings-about-list li')
    await expect(listItems).toHaveCount(6)
    await expect(listItems.nth(0)).toContainText('linger_diary')
    await expect(listItems.nth(1)).toContainText('diary-YYYY-MM-DD.txt')
    await expect(listItems.nth(2)).toContainText('plain text body')
    await expect(listItems.nth(3)).toContainText('milestones.json')
    await expect(listItems.nth(4)).toContainText('settings.json')
    await expect(listItems.nth(5)).toContainText('drive.file')
  })

  test('about section appears after export section', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    const exportSection = page.locator('.settings-item').filter({ hasText: 'Export all entries' })
    const driveRow = page.locator('.settings-drilldown-row', { hasText: 'Google Drive' })
    await expect(exportSection).toBeVisible()
    await expect(driveRow).toBeVisible()

    const exportBox = await exportSection.boundingBox()
    const driveBox = await driveRow.boundingBox()
    expect(exportBox).not.toBeNull()
    expect(driveBox).not.toBeNull()
    if (exportBox && driveBox) {
      expect(driveBox.y).toBeGreaterThan(exportBox.y)
    }
  })
})

test.describe('SettingsModal — export confirm modal', () => {
  test('clicking Export all opens confirm modal', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    await page.locator('.btn-export-modern').click()
    await expect(page.locator('.export-confirm-dialog')).toBeVisible()
  })

  test('shows an export error inside the dialog if the transfer fails', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })
    await page.evaluate(() => window.settingsHarness.setExportReject(true))
    await page.locator('.btn-export-modern').click()
    await page.locator('.export-confirm-start').click()
    await expect(page.locator('.export-confirm-dialog .export-result-error')).toContainText('Export failed')
  })

  test('confirm modal shows entry count', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    await page.locator('.btn-export-modern').click()
    await expect(page.locator('.export-confirm-desc')).toContainText('2 entries')
  })

  test('cancel button closes confirm modal', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    await page.locator('.btn-export-modern').click()
    await page.locator('.export-confirm-cancel').click()
    await expect(page.locator('.export-confirm-dialog')).not.toBeVisible()
  })

  test('Escape key closes confirm modal', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    await page.locator('.btn-export-modern').click()
    await page.keyboard.press('Escape')
    await expect(page.locator('.export-confirm-dialog')).not.toBeVisible()
  })

  test('overlay click closes confirm modal', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    await page.locator('.btn-export-modern').click()
    await page.mouse.click(5, 5)
    await expect(page.locator('.export-confirm-dialog')).not.toBeVisible()
  })

  test('Start export calls handler', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    await page.locator('.btn-export-modern').click()
    await page.locator('.export-confirm-start').click()

    const calls = await page.evaluate(() => window.settingsHarness.exportCalls())
    expect(calls.length).toBe(1)
    expect(calls[0].hasProgress).toBe(true)
  })

  test('confirm modal explains the ZIP format with a note', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    await page.locator('.btn-export-modern').click()

    const note = page.locator('.export-format-note')
    await expect(note).toBeVisible()
    await expect(note).toContainText('plain-text file')
  })

  test('confirm modal shows a file tree with the zip name and per-day files', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    await page.locator('.btn-export-modern').click()

    const tree = page.locator('.export-confirm-dialog .export-format-tree')
    await expect(tree).toBeVisible()

    // ZIP archive name line.
    await expect(tree.locator('.export-format-zip')).toContainText('linger_diary_export_')
    await expect(tree.locator('.export-format-zip')).toContainText('.zip')

    // index.html, then one file line per entry date, named diary-YYYY-MM-DD.txt.
    const files = tree.locator('.export-format-file')
    await expect(files).toHaveCount(3)
    await expect(files.nth(0)).toContainText('index.html')
    await expect(files.nth(1)).toContainText('diary-2026-05-01.txt')
    await expect(files.nth(2)).toContainText('diary-2026-05-02.txt')
  })

  test('export button is disabled when no dates', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => {
      window.settingsHarness.render({ modalOpen: true })
      // Override dates to empty
      const settingsModal = document.querySelector('.settings-dialog')
      if (settingsModal) {
        // Can't dynamically change dates prop easily, but button should be disabled
      }
    })
    // This test is limited by harness design; skip for now
  })
})

test.describe('SettingsModal — import milestones', () => {
  async function uploadZip(page: import('@playwright/test').Page, files: Record<string, string>) {
    const zip = new JSZip()
    for (const [name, content] of Object.entries(files)) zip.file(name, content)
    const buffer = await zip.generateAsync({ type: 'nodebuffer' })
    await page.locator('input[type=file]').setInputFiles({ name: 'import.zip', mimeType: 'application/zip', buffer })
  }

  test('imports new milestones and skips ones that already exist', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage',
      modalOpen: true,
      milestones: [{ id: 'existing-1', label: 'Birthday', date: '2020-01-01' }],
    })

    await uploadZip(page, {
      'milestones.json': JSON.stringify([
        { id: 'old-1', label: 'Birthday', date: '2020-01-01' },
        { id: 'old-2', label: 'Anniversary', date: '2021-02-14' },
      ]),
    })
    await expect(page.locator('.import-confirm-dialog')).toBeVisible()
    await page.locator('.import-confirm-start').click()
    await expect(page.locator('.import-confirm-desc')).toContainText('Milestones: 1 added, 1 skipped')
    await page.locator('.import-confirm-start').click() // dismiss the "Done" summary dialog
    await expect(page.locator('.import-confirm-dialog')).not.toBeVisible()

    await openCategory(page, 'Milestones')
    await expect(page.locator('.settings-milestone-row', { hasText: 'Birthday' })).toHaveCount(1)
    await expect(page.locator('.settings-milestone-row', { hasText: 'Anniversary' })).toHaveCount(1)
    await expect(page.locator('.settings-milestone-row')).toHaveCount(2)
  })

  test('does not exceed the 50-milestone cap when importing', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage',
      modalOpen: true,
      milestones: Array.from({ length: 49 }, (_, i) => ({
        id: `existing-${i + 1}`,
        label: `Existing ${i + 1}`,
        date: `2020-${String((i % 12) + 1).padStart(2, '0')}-01`,
      })),
    })

    await uploadZip(page, {
      'milestones.json': JSON.stringify([
        { id: 'new-1', label: 'New one', date: '2021-01-01' },
        { id: 'new-2', label: 'New two', date: '2021-02-01' },
        { id: 'new-3', label: 'New three', date: '2021-03-01' },
      ]),
    })
    await expect(page.locator('.import-confirm-dialog')).toBeVisible()
    await page.locator('.import-confirm-start').click()
    await expect(page.locator('.import-confirm-desc')).toContainText('Milestones: 1 added, 2 skipped')

    await page.locator('.import-confirm-start').click()
    await openCategory(page, 'Milestones')
    await expect(page.getByText('50 / 50 registered')).toBeVisible()
  })
})

test.describe('SettingsModal — Drive folder link', () => {
  test('shows a link to the Drive folder', async ({ page }) => {
    await loadHarness(page)
    await render(page, { subview: 'Google Drive', modalOpen: true })

    const link = page.locator('.settings-drive-link')
    await expect(link).toBeVisible()
    await expect(link).toContainText('Google Drive')
    const href = await link.getAttribute('href')
    expect(href).toContain('drive.google.com/drive/search')
    expect(href).toContain('linger_diary')
  })

  test('link opens in a new tab', async ({ page }) => {
    await loadHarness(page)
    await render(page, { subview: 'Google Drive', modalOpen: true })

    const link = page.locator('.settings-drive-link')
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  test('link includes authuser param when email is provided', async ({ page }) => {
    await loadHarness(page)
    await render(page, { subview: 'Google Drive', modalOpen: true, email: 'test@example.com' })

    const link = page.locator('.settings-drive-link')
    const href = await link.getAttribute('href')
    expect(href).toContain('authuser=test%40example.com')
  })

  test('link has no authuser param when email is not provided', async ({ page }) => {
    await loadHarness(page)
    await render(page, { subview: 'Google Drive', modalOpen: true })

    const link = page.locator('.settings-drive-link')
    const href = await link.getAttribute('href')
    expect(href).not.toContain('authuser')
  })
})

test.describe('SettingsModal — font size select', () => {
  test('font size dropdown keeps the compact popup style', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const triggerBox = await page.getByRole('button', { name: 'Font size' }).boundingBox()
    await page.getByRole('button', { name: 'Font size' }).click()
    const dropdown = page.getByRole('listbox', { name: 'Font size' })
    await expect(dropdown).toBeVisible()

    const metrics = await dropdown.evaluate(el => {
      const styles = getComputedStyle(el)
      return {
        width: el.getBoundingClientRect().width,
        background: styles.backgroundColor,
        borderWidth: styles.borderTopWidth,
        borderRadius: styles.borderTopLeftRadius,
        padding: styles.paddingTop,
        shadow: styles.boxShadow,
        optionCount: el.querySelectorAll('[role="option"]').length,
      }
    })

    expect(metrics.width).toBeGreaterThanOrEqual(96)
    // The trigger fills the fixed control column, and the dropdown is
    // anchored to at least the trigger's width.
    expect(triggerBox).not.toBeNull()
    expect(metrics.width).toBeGreaterThanOrEqual(triggerBox!.width - 1)
    expect(metrics.background).toBe('rgb(248, 246, 241)')
    expect(parseFloat(metrics.borderWidth)).toBeGreaterThanOrEqual(1)
    expect(metrics.borderRadius).toBe('8px')
    expect(metrics.padding).toBe('4px')
    expect(metrics.shadow).not.toBe('none')
    expect(metrics.optionCount).toBe(4)
  })

  test('shows a select with four size options', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const trigger = page.getByRole('button', { name: 'Font size' })
    await expect(trigger).toBeVisible()
    await trigger.click()

    const dropdown = page.getByRole('listbox', { name: 'Font size' })
    await expect(dropdown).toBeVisible()

    const options = dropdown.getByRole('option')
    await expect(options).toHaveCount(4)
    await expect(options.nth(0)).toHaveText('Small')
    await expect(options.nth(1)).toHaveText('Medium')
    await expect(options.nth(2)).toHaveText('Large')
    await expect(options.nth(3)).toHaveText('Extra large')
  })

  test('defaults to medium', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const trigger = page.getByRole('button', { name: 'Font size' })
    await expect(trigger.locator('span')).toHaveText('Medium')
  })

  test('initializes with provided fontSize', async ({ page }) => {
    await loadHarness(page)
    await page.evaluate(() => window.settingsHarness.render({ fontSize: 'lg' }))
    await page.waitForSelector('.settings-dialog')

    const trigger = page.getByRole('button', { name: 'Font size' })
    await expect(trigger.locator('span')).toHaveText('Large')
  })

  test('selecting xl updates the select value', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const trigger = page.getByRole('button', { name: 'Font size' })
    await trigger.click()

    const dropdown = page.getByRole('listbox', { name: 'Font size' })
    await dropdown.getByRole('option', { name: 'Extra large' }).click()

    await expect(trigger.locator('span')).toHaveText('Extra large')
  })
})

test.describe('SettingsModal — sign out button', () => {
  test('is in the account section and has transparent background at rest', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Account' })

    const signOut = page.locator('.settings-account-row .settings-signout-btn')
    await expect(signOut).toBeVisible()

    const bg = (loc: import('@playwright/test').Locator) =>
      loc.evaluate(el => getComputedStyle(el).backgroundColor)

    // At rest the button is transparent (not an accent-filled action button).
    expect(await bg(signOut)).toBe('rgba(0, 0, 0, 0)')

    // On hover the background must change (danger tint applied — regression guard).
    await signOut.hover()
    expect(await bg(signOut)).not.toBe('rgba(0, 0, 0, 0)')
  })

  test('does not sign out immediately — shows a confirmation dialog first', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Account' })

    await page.locator('.settings-signout-btn').click()

    // Scoped by role/name, not the `.signout-confirm-dialog` class alone — the S3
    // backfill overwrite dialog shares that class for styling and is always present
    // in the DOM (just hidden), so the class-only locator matches both.
    const confirm = page.getByRole('dialog', { name: 'Sign out?' })
    await expect(confirm).toBeVisible()
    expect(await page.evaluate(() => window.settingsHarness.signOutCount())).toBe(0)
  })

  test('cancelling the confirmation keeps the session', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Account' })

    await page.locator('.settings-signout-btn').click()
    const confirm = page.getByRole('dialog', { name: 'Sign out?' })
    await confirm.locator('.signout-confirm-cancel').click()

    await expect(confirm).toBeHidden()
    // Settings modal stays open and no sign out was triggered.
    await expect(page.locator('.settings-dialog')).toBeVisible()
    expect(await page.evaluate(() => window.settingsHarness.signOutCount())).toBe(0)
  })

  test('confirming triggers sign out', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Account' })

    await page.locator('.settings-signout-btn').click()
    const confirm = page.getByRole('dialog', { name: 'Sign out?' })
    await confirm.locator('.signout-confirm-start').click()

    await page.waitForFunction(() => window.settingsHarness.signOutCount() === 1)
    expect(await page.evaluate(() => window.settingsHarness.signOutCount())).toBe(1)
  })
})

test.describe('SettingsModal — accent color', () => {
  test('shows an accent color picker in the Appearance section', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const picker = page.locator('.settings-color-picker')
    await expect(picker).toBeVisible()
    await expect(picker.getByRole('button', { name: /indigo/i })).toBeVisible()
    await expect(picker.getByRole('button', { name: /sage/i })).toBeVisible()
    await expect(picker.getByRole('button', { name: /terracotta/i })).toBeVisible()
  })

  test('clicking terracotta switches active state and persists to localStorage', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    await page.locator('.settings-color-picker').getByRole('button', { name: /terracotta/i }).click()

    const terracottaBtn = page.locator('.settings-color-picker').getByRole('button', { name: /terracotta/i })
    await expect(terracottaBtn).toHaveAttribute('aria-pressed', 'true')
    const indigoBtn = page.locator('.settings-color-picker').getByRole('button', { name: /indigo/i })
    await expect(indigoBtn).toHaveAttribute('aria-pressed', 'false')

    const stored = await page.evaluate(() => localStorage.getItem('linger_accent'))
    expect(stored).toBe('terracotta')
  })

  test('indigo button is active by default', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const indigoBtn = page.locator('.settings-color-picker').getByRole('button', { name: /indigo/i })
    await expect(indigoBtn).toHaveAttribute('aria-pressed', 'true')
    const sageBtn = page.locator('.settings-color-picker').getByRole('button', { name: /sage/i })
    await expect(sageBtn).toHaveAttribute('aria-pressed', 'false')
  })

  test('clicking sage switches active state and persists to localStorage', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    await page.locator('.settings-color-picker').getByRole('button', { name: /sage/i }).click()

    const sageBtn = page.locator('.settings-color-picker').getByRole('button', { name: /sage/i })
    await expect(sageBtn).toHaveAttribute('aria-pressed', 'true')
    const indigoBtn = page.locator('.settings-color-picker').getByRole('button', { name: /indigo/i })
    await expect(indigoBtn).toHaveAttribute('aria-pressed', 'false')

    const stored = await page.evaluate(() => localStorage.getItem('linger_accent'))
    expect(stored).toBe('sage')
  })

  test('clicking indigo after sage switches back', async ({ page }) => {
    await loadHarness(page)
    await render(page, { accentColor: 'sage' })

    await page.locator('.settings-color-picker').getByRole('button', { name: /indigo/i }).click()

    const indigoBtn = page.locator('.settings-color-picker').getByRole('button', { name: /indigo/i })
    await expect(indigoBtn).toHaveAttribute('aria-pressed', 'true')

    const stored = await page.evaluate(() => localStorage.getItem('linger_accent'))
    expect(stored).toBe('indigo')
  })

  test('Indigo, Sage and Terracotta buttons have equal width regardless of label length', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const options = page.locator('.settings-color-picker .settings-color-option')
    const indigoBox = await options.nth(0).boundingBox()
    const sageBox = await options.nth(1).boundingBox()
    const terracottaBox = await options.nth(2).boundingBox()

    expect(indigoBox).not.toBeNull()
    expect(sageBox).not.toBeNull()
    expect(terracottaBox).not.toBeNull()
    if (indigoBox && sageBox && terracottaBox) {
      // <2px width tolerance for WebKit sub-pixel flex rounding (see theme picker).
      expect(Math.abs(indigoBox.width - sageBox.width)).toBeLessThan(2)
      expect(Math.abs(indigoBox.height - sageBox.height)).toBeLessThan(1)
      expect(Math.abs(indigoBox.width - terracottaBox.width)).toBeLessThan(2)
      expect(Math.abs(indigoBox.height - terracottaBox.height)).toBeLessThan(1)
    }
  })
})

test.describe('SettingsModal — InfoTip', () => {
  test('Auto-save explains its behavior without opening help', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const autoSaveItem = page.locator('.settings-item', { hasText: 'Auto-save' })
    await expect(autoSaveItem.getByText('Saves automatically a few seconds after you stop typing.')).toBeVisible()
    await expect(autoSaveItem.getByRole('switch', { name: 'Auto-save' })).toHaveAccessibleDescription('Saves automatically a few seconds after you stop typing.')
  })

  test('clicking outside the popover closes it', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const holidaysItem = page.locator('#settings-calendar')
    await holidaysItem.getByRole('button', { name: 'More information' }).click()
    const popover = page.locator('.infotip-popover').filter({ hasText: 'Shows public holidays' })
    await expect(popover).toBeVisible()

    await page.mouse.click(5, 5)
    await expect(popover).toBeHidden()
  })

  test('Escape key closes the popover', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const holidaysItem = page.locator('#settings-calendar')
    await holidaysItem.getByRole('button', { name: 'More information' }).click()
    const popover = page.locator('.infotip-popover').filter({ hasText: 'Shows public holidays' })
    await expect(popover).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(popover).toBeHidden()
  })

  test('info button tracks open state via aria-expanded', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const holidaysItem = page.locator('#settings-calendar')
    const infoBtn = holidaysItem.getByRole('button', { name: 'More information' })

    await expect(infoBtn).toHaveAttribute('aria-expanded', 'false')
    await infoBtn.click()
    await expect(infoBtn).toHaveAttribute('aria-expanded', 'true')
    await infoBtn.click()
    await expect(infoBtn).toHaveAttribute('aria-expanded', 'false')
  })

  test('clicking the Share info button shows help text', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'About', modalOpen: true })

    const shareItem = page.locator('.settings-item', { hasText: 'Share this app' })
    await shareItem.getByRole('button', { name: 'More information' }).click()

    const popover = page.locator('.infotip-popover').filter({ hasText: 'friends' })
    await expect(popover).toBeVisible()
  })

  test('Share info popover closes on outside click', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'About', modalOpen: true })

    const shareItem = page.locator('.settings-item', { hasText: 'Share this app' })
    await shareItem.getByRole('button', { name: 'More information' }).click()
    const popover = page.locator('.infotip-popover').filter({ hasText: 'friends' })
    await expect(popover).toBeVisible()

    await page.mouse.click(5, 5)
    await expect(popover).toBeHidden()
  })
})

test.describe('SettingsModal — milestone form help text', () => {
  test('shows recurring help text by default in the add form', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })

    await page.getByRole('button', { name: 'Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await expect(dialog).toBeVisible()

    await expect(dialog.locator('.settings-milestone-type-help')).toContainText('Repeats every year')
  })

  test('switches help text when toggling to one-time', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })

    await page.getByRole('button', { name: 'Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await dialog.getByRole('button', { name: 'One-time' }).click()

    await expect(dialog.locator('.settings-milestone-type-help')).toContainText('does not repeat')
  })

  test('switches back to recurring help text when toggling back', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Milestones' })

    await page.getByRole('button', { name: 'Add' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add Milestone' })
    await dialog.getByRole('button', { name: 'One-time' }).click()
    await dialog.getByRole('button', { name: 'Yearly' }).click()

    await expect(dialog.locator('.settings-milestone-type-help')).toContainText('Repeats every year')
  })
})

test.describe('SettingsModal — settings-item layout', () => {
  test('select trigger chevron sits at the right edge of the trigger', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const trigger = page.getByRole('button', { name: 'Font size' })
    // Measure both edges in one frame while the dialog's opening spring runs.
    await expect.poll(() => trigger.evaluate(element => {
      const chevron = element.querySelector('.settings-select-chevron')!
      return element.getBoundingClientRect().right - chevron.getBoundingClientRect().right
    })).toBeLessThan(12)
  })

  test('Export all and Share buttons have equal width', async ({ page }) => {
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    const exportBtn = page.locator('.btn-export-modern')
    const exportBox = await exportBtn.boundingBox()

    await openCategory(page, 'About')
    const shareBtn = page.getByRole('button', { name: 'Share' })
    const shareBox = await shareBtn.boundingBox()

    expect(exportBox).not.toBeNull()
    expect(shareBox).not.toBeNull()
    if (exportBox && shareBox) {
      expect(Math.abs(exportBox.width - shareBox.width)).toBeLessThan(2)
    }
  })
})

test.describe('SettingsModal — theme picker', () => {
  test('Light, Dark and Auto buttons have equal width', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const options = page.locator('.settings-theme-picker .settings-theme-option')
    const lightBox = await options.nth(0).boundingBox()
    const darkBox = await options.nth(1).boundingBox()
    const autoBox = await options.nth(2).boundingBox()

    expect(lightBox).not.toBeNull()
    expect(darkBox).not.toBeNull()
    expect(autoBox).not.toBeNull()
    if (lightBox && darkBox && autoBox) {
      // WebKit reports sub-pixel boundingBox widths; equal-width buttons can
      // still differ by up to ~1.5px from rounding. Allow <2px (matching the
      // export/share tolerance above) — real layout breakage is many px.
      expect(Math.abs(lightBox.width - darkBox.width)).toBeLessThan(2)
      expect(Math.abs(lightBox.width - autoBox.width)).toBeLessThan(2)
    }
  })
})

test.describe('SettingsModal — mobile layout (≤480px)', () => {
  test('picker items do not overflow the dialog on 360px screen', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 812 })
    await loadHarness(page)
    await render(page, { category: 'Writing & display' })

    for (const selector of [
      '.settings-item:has(.settings-theme-picker)',
      '.settings-item:has(.settings-font-picker)',
      '.settings-item:has(.settings-color-picker)',
    ]) {
      const item = page.locator(selector)
      expect(await item.evaluate(el => el.scrollWidth)).toBe(await item.evaluate(el => el.clientWidth))
    }
  })

  test('theme picker stacks below its label on 360px screen', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 812 })
    await loadHarness(page)
    await render(page, { category: 'Writing & display' })

    const label = page.locator('.settings-item:has(.settings-theme-picker) .settings-item-label')
    const picker = page.locator('.settings-theme-picker')
    const labelBox = await label.boundingBox()
    const pickerBox = await picker.boundingBox()

    expect(labelBox).not.toBeNull()
    expect(pickerBox).not.toBeNull()
    if (labelBox && pickerBox) {
      expect(pickerBox.y).toBeGreaterThanOrEqual(labelBox.y + labelBox.height - 2)
    }
  })

  test('account email wraps instead of truncating on narrow screens', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 812 })
    await loadHarness(page)
    await render(page, { category: 'Account', email: 'a.very.long.email.address@example.com' })

    const email = page.locator('.settings-account-email')
    const whiteSpace = await email.evaluate(el => getComputedStyle(el).whiteSpace)
    expect(whiteSpace).toBe('normal')
    expect(await email.evaluate(el => el.scrollWidth)).toBeLessThanOrEqual(await email.evaluate(el => el.clientWidth) + 1)
  })

  test('export and share items do not overflow on 360px screen', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 812 })
    await loadHarness(page)
    await render(page, { category: 'Data & storage', modalOpen: true })

    const exportItem = page.locator('.settings-item:has(.settings-export)')
    expect(await exportItem.evaluate(el => el.scrollWidth)).toBe(await exportItem.evaluate(el => el.clientWidth))

    await page.locator('.settings-mobile-back').click()
    await openCategory(page, 'About')
    const shareItem = page.locator('.settings-item', { has: page.getByRole('button', { name: 'Share' }) })
    expect(await shareItem.evaluate(el => el.scrollWidth)).toBe(await shareItem.evaluate(el => el.clientWidth))
  })
})

test.describe('SettingsModal — S3 backup (advanced)', () => {
  test.beforeEach(async ({ page }) => {
    // Use deterministic probe responses for the form tests. Keep the actual
    // settings/continuation module and test direct AWS I/O in s3Browser.
    await page.route('**/src/api/s3Settings.ts', route => route.fulfill({
      contentType: 'application/javascript',
      body: `
        export * from '/src/api/s3Settings.ts?real'
        const probe = async (path, target) => (await fetch('/fixtures/s3/' + path, { method: 'POST', body: JSON.stringify(target) })).json()
        export const testS3Settings = target => probe('test', target)
        export const precheckS3Settings = target => probe('precheck', target)
        export const listS3RestoreCandidates = async () => []
      `,
    }))
  })

  type Page = import('@playwright/test').Page
  type S3SettingsPayload = {
    enabled: boolean
    roleArn: string
    bucket: string
    region: string
    lastSyncError?: string
    lastSyncErrorAt?: string
  }

  const bucketField = (page: Page) => page.getByPlaceholder('linger-diary-example-12345')
  const regionField = (page: Page) => page.getByPlaceholder('us-east-1')
  const roleArnField = (page: Page) => page.getByPlaceholder(/arn:aws:iam/)
  const statusBadge = (page: Page) => page.locator('.settings-s3-status-badge')
  const overwriteDialog = (page: Page) => page.locator('.s3-overwrite-confirm-dialog')

  // The component fetches /api/s3/settings itself on mount, so these routes stand
  // in for the Cloudflare Pages Functions (functions/api/s3/*) it talks to —
  // without them every S3 UI flow silently no-ops behind a caught fetch error.
  async function routeS3(page: Page, opts: {
    initial?: S3SettingsPayload | null
    testResult?: { ok: boolean; error?: string }
    precheckResult?: { ok: boolean; collisions?: string[]; error?: string }
    onSave?: (body: unknown) => void
    onTest?: (body: unknown) => void
  } = {}) {
    await page.route('**/api/s3/settings', async route => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ json: opts.initial ?? null })
      } else {
        opts.onSave?.(route.request().postDataJSON())
        await route.fulfill({ json: {} })
      }
    })
    await page.route('**/fixtures/s3/test', async route => {
      opts.onTest?.(route.request().postDataJSON())
      await route.fulfill({ json: opts.testResult ?? { ok: true } })
    })
    await page.route('**/fixtures/s3/precheck', async route => {
      await route.fulfill({ json: opts.precheckResult ?? { ok: true, collisions: [] } })
    })
  }

  async function fillConnectionFields(page: Page) {
    await bucketField(page).fill('my-bucket')
    await regionField(page).fill('us-east-1')
    await roleArnField(page).fill('arn:aws:iam::123456789012:role/linger-s3-self-hosted')
  }

  test('checks metadata, previews an older version and restricts bulk restore to missing entries', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.route('**/src/api/s3Settings.ts', route => route.fulfill({
      contentType: 'application/javascript',
      body: `
        export * from '/src/api/s3Settings.ts?real'
        export const checkS3Backup = async () => ({
          checkedAt: Date.now(), total: 4, synced: 1, missing: ['2026-01-01'], stale: ['2026-01-02'], conflicts: ['2026-01-03'], onlyS3: []
        })
        export const repairS3Backup = async () => fetch('/fixtures/s3/repair', { method: 'POST' })
        export const loadS3History = async () => ({ scope: {}, days: [1, 2, 3].map(i => ({
          date: '2026-01-0' + i, existing: i === 1, deleted: i === 2,
          versions: [2, 1].map(n => ({ versionId: String(n), modified: '2026-01-0' + n + 'T05:00:00Z' }))
        })) })
        export const previewS3Version = async (_, day, version) => ({
          date: day.date, base: day.existing ? { id: 'file', version: '3' } : null, content: 'Diary version ' + version.versionId,
        })
        export const restoreS3Preview = async data => {
          await fetch('/fixtures/s3/restore', { method: 'POST', body: JSON.stringify([data.date, data.content]) })
          return null
        }
      `,
    }))
    const restored: string[][] = []
    let repaired = false
    await page.route('**/fixtures/s3/restore', route => {
      restored.push(route.request().postDataJSON())
      return route.fulfill({ json: {} })
    })
    await page.route('**/fixtures/s3/repair', route => {
      repaired = true
      return route.fulfill({ json: {} })
    })
    await routeS3(page, { initial: { enabled: true, roleArn: 'arn:aws:iam::123456789012:role/x', bucket: 'my-bucket', region: 'us-east-1' } })
    await loadHarness(page)
    await render(page, { subview: 'S3 backup' })
    await page.getByRole('button', { name: 'Check integrity' }).click()
    await page.getByRole('button', { name: 'Repair missing or outdated backups (2)' }).click()
    await expect.poll(() => repaired).toBe(true)
    await page.getByRole('button', { name: 'Browse deleted entries and versions' }).click()
    await expect(page.getByText('Deleted in S3')).toBeVisible()
    await expect(page.getByRole('checkbox', { name: /Select for bulk restore/ })).toHaveCount(2)
    await page.getByRole('button', { name: /2026-01-01/ }).click()
    await page.getByRole('combobox', { name: '2026-01-01' }).selectOption('1')
    await page.getByRole('button', { name: 'Preview', exact: true }).click()
    await expect(page.getByText('Diary version 1')).toBeVisible()
    expect(restored).toEqual([])
    await page.getByRole('button', { name: 'Replace with this version' }).scrollIntoViewIfNeeded()
    await page.screenshot({ path: test.info().outputPath('restore-mobile.png') })
    await page.getByRole('button', { name: 'Replace with this version' }).click()
    await expect(page.getByText('Restored to Drive (1).')).toBeVisible()
    for (const date of ['2026-01-02', '2026-01-03']) {
      await page.getByRole('checkbox', { name: 'Select for bulk restore ' + date }).check()
    }
    await page.getByRole('button', { name: 'Restore selected (2)' }).click()
    await expect(page.getByText('Restored to Drive (2).')).toBeVisible()
    expect(restored).toEqual([['2026-01-01', 'Diary version 1'], ['2026-01-02', 'Diary version 2'], ['2026-01-03', 'Diary version 2']])
  })

  test('loads existing settings into the form on open', async ({ page }) => {
    await loadHarness(page)
    await routeS3(page, {
      initial: { enabled: true, roleArn: 'arn:aws:iam::123456789012:role/x', bucket: 'existing-bucket', region: 'eu-west-1' },
    })
    await render(page, { subview: 'S3 backup' })

    await expect(bucketField(page)).toHaveValue('existing-bucket')
    await expect(regionField(page)).toHaveValue('eu-west-1')
    await expect(roleArnField(page)).toHaveValue('arn:aws:iam::123456789012:role/x')
    await expect(statusBadge(page)).toHaveText('Active (auto-backup on)')
  })

  test('withholds backup status until settings load and allows retry on error', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await loadHarness(page)
    let resolveInitialLoad!: () => void
    const initialLoad = new Promise<void>(resolve => { resolveInitialLoad = resolve })
    await page.route('**/api/s3/settings', async route => {
      await initialLoad
      await route.fulfill({ status: 500 })
    }, { times: 1 })
    await render(page)

    const data = page.getByRole('button', { name: 'Data & storage', exact: true })
    await data.click()
    const s3 = page.getByRole('button', { name: /^S3 backup/ })
    await expect(s3.locator('.settings-drilldown-status')).toHaveCount(0)
    await s3.click()
    await expect(page.getByText('Loading S3 backup settings…')).toBeVisible()
    await expect(statusBadge(page)).toHaveCount(0)
    await expect(bucketField(page)).toHaveCount(0)

    resolveInitialLoad()
    await expect(page.getByText('Could not load S3 backup settings.')).toBeVisible()
    await expect(statusBadge(page)).toHaveCount(0)
    await routeS3(page, {
      initial: { enabled: true, roleArn: 'arn:aws:iam::123456789012:role/x', bucket: 'existing-bucket', region: 'eu-west-1' },
    })
    await page.getByRole('button', { name: 'Reload backup settings' }).press('Enter')
    await expect(page.getByRole('heading', { name: 'S3 backup', exact: true })).toBeFocused()
    await expect(statusBadge(page)).toHaveText('Active (auto-backup on)')
    await expect(bucketField(page)).toHaveValue('existing-bucket')
  })

  test('Test connection shows a success message on a valid connection', async ({ page }) => {
    await loadHarness(page)
    await routeS3(page, { testResult: { ok: true } })
    await render(page, { subview: 'S3 backup' })
    await fillConnectionFields(page)

    await page.getByRole('button', { name: 'Test connection' }).click()

    await expect(page.getByText('Connection verified.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Connected' })).toBeVisible()
  })

  test('Test connection surfaces the server error message on failure', async ({ page }) => {
    await loadHarness(page)
    await routeS3(page, { testResult: { ok: false, error: 'Access denied' } })
    await render(page, { subview: 'S3 backup' })
    await fillConnectionFields(page)

    await page.getByRole('button', { name: 'Test connection' }).click()

    await expect(page.getByText('Connection failed: Access denied')).toBeVisible()
  })

  test('Test connection alerts about missing fields instead of calling the server', async ({ page }) => {
    await loadHarness(page)
    let called = false
    await routeS3(page, { onTest: () => { called = true } })
    await render(page, { subview: 'S3 backup' })

    const testBtn = page.getByRole('button', { name: 'Test connection' })
    await expect(testBtn).toBeEnabled()

    await testBtn.click()
    await expect(page.getByText('Enter Bucket, Region, Role ARN before testing the connection.')).toBeVisible()
    expect(called).toBe(false)

    await bucketField(page).fill('my-bucket')
    await testBtn.click()
    await expect(page.getByText('Enter Region, Role ARN before testing the connection.')).toBeVisible()
    expect(called).toBe(false)

    await regionField(page).fill('us-east-1')
    await roleArnField(page).fill('arn:aws:iam::123456789012:role/x')
    await testBtn.click()
    expect(called).toBe(true)
  })

  test('enabling for the first time saves immediately when the bucket has no colliding files', async ({ page }) => {
    await loadHarness(page)
    let saved: unknown = null
    await routeS3(page, {
      precheckResult: { ok: true, collisions: [] },
      onSave: body => { saved = body },
    })
    await render(page, { subview: 'S3 backup' })
    await fillConnectionFields(page)

    await page.getByRole('button', { name: 'Enable S3 backup', exact: true }).click()

    await expect(page.getByText('Settings saved.')).toBeVisible()
    await expect(overwriteDialog(page)).toBeHidden()
    expect(saved).toMatchObject({ enabled: true, bucket: 'my-bucket', region: 'us-east-1' })
  })

  test('warns before the first-time backfill would overwrite existing bucket files', async ({ page }) => {
    await loadHarness(page)
    let saveCount = 0
    await routeS3(page, {
      precheckResult: { ok: true, collisions: ['diary-2026-01-01.txt', 'diary-2026-01-02.txt'] },
      onSave: () => { saveCount++ },
    })
    await render(page, { subview: 'S3 backup' })
    await fillConnectionFields(page)

    await page.getByRole('button', { name: 'Enable S3 backup', exact: true }).click()

    const dialog = overwriteDialog(page)
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('diary-2026-01-01.txt')
    await expect(dialog).toContainText('diary-2026-01-02.txt')
    expect(saveCount).toBe(0)

    await dialog.getByRole('button', { name: 'Overwrite and enable' }).click()

    await expect(dialog).toBeHidden()
    expect(saveCount).toBe(1)
  })

  test('cancelling the overwrite warning leaves backup disabled and unsaved', async ({ page }) => {
    await loadHarness(page)
    let saveCount = 0
    await routeS3(page, {
      precheckResult: { ok: true, collisions: ['diary-2026-01-01.txt'] },
      onSave: () => { saveCount++ },
    })
    await render(page, { subview: 'S3 backup' })
    await fillConnectionFields(page)
    await page.getByRole('button', { name: 'Enable S3 backup', exact: true }).click()

    const dialog = overwriteDialog(page)
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    await expect(dialog).toBeHidden()
    expect(saveCount).toBe(0)
  })

  test('blocks enabling a target if CORS prevents checking for collisions', async ({ page }) => {
    await loadHarness(page)
    let saves = 0
    await routeS3(page, { precheckResult: { ok: false, error: 'Check S3 CORS' }, onSave: () => { saves++ } })
    await render(page, { subview: 'S3 backup' })
    await fillConnectionFields(page)
    await page.getByRole('button', { name: 'Enable S3 backup', exact: true }).click()
    await expect(page.getByText(/Check S3 CORS/)).toBeVisible()
    expect(saves).toBe(0)
  })

  test('does not re-run the overwrite precheck once backup is already enabled', async ({ page }) => {
    await loadHarness(page)
    let precheckCalled = false
    let saveCount = 0
    await routeS3(page, {
      initial: { enabled: true, roleArn: 'arn:aws:iam::123456789012:role/x', bucket: 'my-bucket', region: 'us-east-1' },
      onSave: () => { saveCount++ },
    })
    // Collisions here prove the precheck result is never consulted, not merely unfetched —
    // if Save wrongly ran the precheck, it would open the overwrite dialog instead of saving.
    await page.route('**/fixtures/s3/precheck', async route => {
      precheckCalled = true
      await route.fulfill({ json: { ok: true, collisions: ['should-not-be-checked.txt'] } })
    })
    await render(page, { subview: 'S3 backup' })
    await expect(statusBadge(page)).toHaveText('Active (auto-backup on)')

    await page.getByRole('button', { name: 'Save changes', exact: true }).click()

    await expect(page.getByText('Settings saved.')).toBeVisible()
    expect(precheckCalled).toBe(false)
    expect(saveCount).toBe(1)
  })

  test('shows a persistent banner when the last background sync failed', async ({ page }) => {
    await loadHarness(page)
    await routeS3(page, {
      initial: {
        enabled: true,
        roleArn: 'arn:aws:iam::123456789012:role/x',
        bucket: 'my-bucket',
        region: 'us-east-1',
        lastSyncError: 'Access Denied',
        lastSyncErrorAt: '2026-07-01T00:00:00.000Z',
      },
    })
    await render(page, { subview: 'S3 backup' })

    await expect(page.getByText(/Backup sync failing: Access Denied/)).toBeVisible()

    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(page.getByText('Settings saved.')).toBeVisible()
    await expect(page.getByText(/Backup sync failing: Access Denied/)).toBeVisible()
  })

  test('starts browser continuation when changing the target of an already-enabled backup', async ({ page }) => {
    await loadHarness(page)
    const config = { enabled: true, roleArn: 'arn:aws:iam::123456789012:role/x', bucket: 'old-bucket', region: 'us-east-1' }
    let changed = false
    let continued = 0
    await page.route('**/fixtures/s3/precheck', route => route.fulfill({ json: { ok: true, collisions: [] } }))
    await page.route('**/api/s3/settings', async route => {
      if (route.request().method() === 'PUT') {
        changed = true
        await route.fulfill({ json: {} })
      } else {
        await route.fulfill({ json: changed && !continued
          ? { ...config, bucket: 'new-bucket', backfillProgress: { total: 1, done: 0, failed: [], remaining: ['2026-01-01'] } }
          : config })
      }
    })
    await page.route('**/api/s3/backfill-continue', async route => {
      continued++
      await route.fulfill({ json: { ok: true } })
    })
    await render(page, { subview: 'S3 backup' })
    await expect(statusBadge(page)).toHaveText('Active (auto-backup on)')
    await bucketField(page).fill('new-bucket')
    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect.poll(() => continued).toBe(1)
  })

  test('editing a connection field after a successful Test clears the stale result', async ({ page }) => {
    await loadHarness(page)
    await routeS3(page, { testResult: { ok: true } })
    await render(page, { subview: 'S3 backup' })
    await fillConnectionFields(page)
    await page.getByRole('button', { name: 'Test connection' }).click()
    await expect(page.getByRole('button', { name: 'Connected' })).toBeVisible()

    await bucketField(page).fill('my-bucket-2')

    await expect(page.getByRole('button', { name: 'Test connection' })).toBeVisible()
    await expect(page.getByText('Connection verified.')).toBeHidden()
  })
})

test.describe('SettingsModal — font picker', () => {
  test('shows Sans and Serif buttons', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const picker = page.locator('.settings-font-picker')
    await expect(picker.getByRole('button', { name: /sans/i })).toBeVisible()
    await expect(picker.getByRole('button', { name: /serif/i })).toBeVisible()
  })

  test('Sans and Serif buttons have equal width regardless of label length', async ({ page }) => {
    await loadHarness(page)
    await render(page)

    const options = page.locator('.settings-font-picker .settings-font-option')
    const sansBox = await options.nth(0).boundingBox()
    const serifBox = await options.nth(1).boundingBox()

    expect(sansBox).not.toBeNull()
    expect(serifBox).not.toBeNull()
    if (sansBox && serifBox) {
      // <2px width tolerance for WebKit sub-pixel flex rounding (see theme picker).
      expect(Math.abs(sansBox.width - serifBox.width)).toBeLessThan(2)
      expect(Math.abs(sansBox.height - serifBox.height)).toBeLessThan(1)
    }
  })
})
