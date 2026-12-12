import { expect, test, type Locator, type Page } from '@playwright/test'
import { baseUrl } from './baseUrl'

async function recordVibrations(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __vibrations: unknown[] }
    w.__vibrations = []
    Object.defineProperty(Navigator.prototype, 'vibrate', {
      configurable: true,
      value: (pattern: unknown) => { w.__vibrations.push(pattern); return true },
    })
  })
  await page.goto(`${baseUrl}/tests/calendarViewHarness.html`)
  return () => page.evaluate(() => (window as unknown as { __vibrations: unknown[] }).__vibrations)
}

function touchDispatcher(target: Locator) {
  return async (type: 'touchstart' | 'touchmove' | 'touchend', x: number, y = 200) => {
    await target.evaluate((el, { type, x, y }) => {
      const event = new Event(type, { bubbles: true })
      const touch = { clientX: x, clientY: y }
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [touch] })
      Object.defineProperty(event, 'changedTouches', { value: [touch] })
      el.dispatchEvent(event)
    }, { type, x, y })
  }
}

test.beforeEach(async ({ page }) => {
  await page.goto(`${baseUrl}/tests/calendarViewHarness.html`)
})

test.describe('CalendarView', () => {
  test('swipes between months without selecting a day or reacting to vertical gestures', async ({ page }) => {
    const month = page.getByLabel('Select month')
    const year = page.getByLabel('Select year')
    const swipe = async (start: [number, number], end: [number, number]) => {
      await page.locator('.calendar-grid .cal-day:not(.cal-day-empty)').first().evaluate((el, { start, end }) => {
        for (const [type, point] of [['touchstart', start], ['touchmove', end], ['touchend', end]] as const) {
          const event = new Event(type, { bubbles: true })
          const touch = { clientX: point[0], clientY: point[1] }
          Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [touch] })
          Object.defineProperty(event, 'changedTouches', { value: [touch] })
          el.dispatchEvent(event)
        }
      }, { start, end })
    }

    await month.selectOption('11')
    await expect(page.locator('.calendar-grid')).toHaveCount(1)
    await swipe([320, 200], [200, 200])
    await expect(month).toHaveValue('0')
    await expect(year).toHaveValue('2027')
    await expect(page.locator('.calendar-grid')).toHaveCount(1)
    await swipe([200, 200], [320, 200])
    await expect(month).toHaveValue('11')
    await expect(year).toHaveValue('2026')
    await expect(page.locator('.calendar-grid')).toHaveCount(1)
    await swipe([200, 200], [210, 320])
    await expect(month).toHaveValue('11')
    expect(await page.evaluate(() => window.calendarHarness.selectedDates())).toEqual([])
  })

  test('uses regular month navigation and can jump to today', async ({ page }) => {
    const monthSelect = page.getByLabel('Select month')

    await expect(monthSelect).toHaveValue('3')

    await page.getByRole('button', { name: 'Next month' }).click()
    await expect(monthSelect).toHaveValue('4')

    await page.getByRole('button', { name: 'Previous month' }).click()
    await expect(monthSelect).toHaveValue('3')

    await page.getByRole('button', { name: 'Today' }).click()
    const expectedMonth = await page.evaluate(() => String(new Date().getMonth()))
    const expectedYear = await page.evaluate(() => String(new Date().getFullYear()))

    await expect(monthSelect).toHaveValue(expectedMonth)
    await expect(page.getByLabel('Select year')).toHaveValue(expectedYear)
  })

  test('selects days by click and keyboard activation', async ({ page }) => {
    await page.getByRole('button', { name: '2026-04-14' }).click()
    await page.getByRole('button', { name: '2026-04-15' }).focus()
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: '2026-04-16' }).focus()
    await page.keyboard.press('Space')

    expect(await page.evaluate(() => window.calendarHarness.selectedDates())).toEqual([
      '2026-04-14',
      '2026-04-15',
      '2026-04-16',
    ])
  })

  test('marks entry and selected day states', async ({ page }) => {
    await page.getByLabel('Select month').selectOption('2')

    await expect(page.getByRole('button', { name: '2026-03-10' })).toHaveClass(/has-entry/)
    await expect(page.getByRole('button', { name: '2026-03-10' })).not.toHaveClass(/selected/)

    await page.getByLabel('Select month').selectOption('3')
    await expect(page.getByRole('button', { name: '2026-04-14' })).toHaveClass(/selected/)
  })

  test('calendar grid is inside an overflow-hidden wrapper for slide animation', async ({ page }) => {
    const wrap = page.locator('.calendar-grid-wrap')
    await expect(wrap).toBeVisible()
    // Grid is a direct child of the wrapper
    await expect(wrap.locator('> .calendar-grid')).toBeVisible()

    const overflow = await wrap.evaluate(el => getComputedStyle(el).overflow)
    expect(overflow).toBe('hidden')
  })

  test('month navigation via select still works after animation wrapper added', async ({ page }) => {
    const monthSelect = page.getByLabel('Select month')

    await monthSelect.selectOption('5') // June
    await expect(monthSelect).toHaveValue('5')
    // After exit animation completes, exactly one grid should remain
    await expect(page.locator('.calendar-grid')).toHaveCount(1)

    await monthSelect.selectOption('1') // February
    await expect(monthSelect).toHaveValue('1')
    await expect(page.locator('.calendar-grid')).toHaveCount(1)
  })

  test('today cell uses inset box-shadow ring instead of outline', async ({ page }) => {
    // Navigate to today's month so the today cell is present
    const { year, month, dateStr } = await page.evaluate(() => {
      const d = new Date()
      const pad = (n: number) => String(n).padStart(2, '0')
      return {
        year: d.getFullYear(),
        month: d.getMonth(),
        dateStr: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      }
    })
    await page.getByLabel('Select year').selectOption(String(year))
    await page.getByLabel('Select month').selectOption(String(month))

    const todayCell = page.getByRole('button', { name: dateStr })
    await expect(todayCell).toHaveClass(/today/)

    // Ring must be box-shadow (inset), not outline — outline gets clipped by overflow:hidden
    // on the grid wrapper when today falls on Sunday (leftmost column)
    const boxShadow = await todayCell.evaluate(el => getComputedStyle(el).boxShadow)
    expect(boxShadow).not.toBe('none')
    expect(boxShadow).not.toBe('')

    const outlineStyle = await todayCell.evaluate(el => getComputedStyle(el).outlineStyle)
    expect(outlineStyle).toBe('none')
  })

  test('does not expand calendar-grid-wrap vertically while transitioning between months', async ({ page }) => {
    const wrap = page.locator('.calendar-grid-wrap')
    const initialHeight = (await wrap.boundingBox())?.height ?? 0
    expect(initialHeight).toBeGreaterThan(0)

    await page.evaluate(() => {
      const el = document.querySelector('.calendar-grid-wrap') as HTMLElement
      const heights: number[] = []
      ;(window as unknown as { __calWrapHeights: number[] }).__calWrapHeights = heights
      const ro = new ResizeObserver(entries => {
        for (const entry of entries) heights.push(entry.contentRect.height)
      })
      ro.observe(el)
    })

    await page.getByRole('button', { name: 'Next month' }).click()
    await expect(page.locator('.calendar-grid')).toHaveCount(1)

    const gridArea = await page.locator('.calendar-grid').evaluate(el => getComputedStyle(el).gridArea)
    expect(gridArea).toBe('1 / 1')

    const observedHeights = await page.evaluate(() => (window as unknown as { __calWrapHeights: number[] }).__calWrapHeights)
    for (const h of observedHeights) {
      expect(Math.abs(h - initialHeight)).toBeLessThan(1)
    }
  })

  test('shows swipe peek pill with entry dot while dragging and clears it on release', async ({ page }) => {
    const month = page.getByLabel('Select month')
    const gridCell = page.locator('.calendar-grid .cal-day:not(.cal-day-empty)').first()

    const dispatchTouch = touchDispatcher(gridCell)

    // Drag right from April 2026 -> previews March 2026 (which has 2026-03-10 entry)
    await dispatchTouch('touchstart', 150)
    await dispatchTouch('touchmove', 230)

    const peek = page.locator('.calendar-swipe-peek')
    await expect(peek).toBeVisible()
    await expect(peek).toHaveClass(/calendar-swipe-peek--prev/)
    await expect(peek).toHaveClass(/is-reached/)
    await expect(peek).toContainText('Mar')
    await expect(peek.locator('.calendar-swipe-peek-dot')).toBeVisible()

    // Release commits prev month and removes the peek pill
    await dispatchTouch('touchend', 230)
    await expect(month).toHaveValue('2')
    await expect(peek).toHaveCount(0)
  })

  test('supports swiping on calendar-nav except while MonthYearPicker is open, and PageUp/PageDown', async ({ page }) => {
    const month = page.getByLabel('Select month')
    const nav = page.locator('.calendar-nav')

    const swipeNav = async (startX: number, endX: number) => {
      await nav.evaluate((el, { startX, endX }) => {
        for (const [type, x] of [['touchstart', startX], ['touchmove', endX], ['touchend', endX]] as const) {
          const event = new Event(type, { bubbles: true })
          const touch = { clientX: x, clientY: 20 }
          Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [touch] })
          Object.defineProperty(event, 'changedTouches', { value: [touch] })
          el.dispatchEvent(event)
        }
      }, { startX, endX })
    }

    await expect(month).toHaveValue('3')
    await swipeNav(320, 200)
    await expect(month).toHaveValue('4')

    // Opening MonthYearPicker disables swipe on the calendar
    await page.locator('.mypicker-trigger').click()
    await expect(page.locator('.mypicker-popup')).toBeVisible()
    await swipeNav(200, 320)
    await expect(month).toHaveValue('4')

    await page.keyboard.press('Escape')
    await expect(page.locator('.mypicker-popup')).toHaveCount(0)

    // PageUp / PageDown inside calendar switches months
    await page.getByRole('button', { name: 'Next month' }).focus()
    await page.keyboard.press('PageUp')
    await expect(month).toHaveValue('3')
    await page.keyboard.press('PageDown')
    await expect(month).toHaveValue('4')
  })

  test('vibrates on tap-driven month, day, today, and picker navigation', async ({ page }) => {
    const vibrations = await recordVibrations(page)

    await page.getByRole('button', { name: 'Next month' }).click()
    await page.getByRole('button', { name: 'Previous month' }).click()
    await page.getByRole('button', { name: '2026-04-15' }).click()
    await page.getByRole('button', { name: 'Today' }).click()
    await page.locator('.mypicker-trigger').click()
    await page.locator('.mypicker-month-btn', { hasText: 'Jun' }).click()

    expect(await vibrations()).toEqual([20, 20, 20, 20, 20])
  })

  test('vibrates once per committed year or year-page swipe in the picker', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-04-14T12:00:00Z'))
    const vibrations = await recordVibrations(page)
    await page.getByLabel('Select year').selectOption('2024')
    await page.locator('.mypicker-trigger').click()
    const label = page.locator('.mypicker-year-label')
    const touch = touchDispatcher(page.locator('.mypicker-grid-wrap'))
    const swipe = async (start: number, end: number) => {
      await touch('touchstart', start)
      await touch('touchmove', end)
      await touch('touchend', end)
    }

    await expect(label).toHaveText(['2024'])
    await touch('touchstart', 280)
    await touch('touchmove', 170)
    expect(await vibrations()).toEqual([])
    await touch('touchend', 170)
    await expect(label).toHaveText(['2025'])
    expect(await vibrations()).toEqual([20])

    await swipe(170, 280)
    await expect(label).toHaveText(['2024'])
    await touch('touchstart', 280)
    await touch('touchmove', 170)
    await touch('touchmove', 250)
    await touch('touchend', 250)
    await expect(label).toHaveText(['2024'])
    expect(await vibrations()).toEqual([20, 20])

    await label.click()
    await expect(label).toHaveText(['2022–2033'])
    await swipe(280, 170)
    await expect(label).toHaveText(['2034–2036'])
    expect(await vibrations()).toEqual([20, 20, 20])

    // The last page cannot advance and must not give success feedback.
    await swipe(280, 170)
    expect(await vibrations()).toEqual([20, 20, 20])
    await swipe(170, 280)
    await expect(label).toHaveText(['2022–2033'])
    expect(await vibrations()).toEqual([20, 20, 20, 20])
    await expect(page.getByLabel('Select month')).toHaveValue('3')
  })

  test('vibrates once on swipe release, not mid-drag or on cancelled drags', async ({ page }) => {
    const vibrations = await recordVibrations(page)
    const month = page.getByLabel('Select month')
    const dispatchTouch = touchDispatcher(page.locator('.calendar-grid .cal-day:not(.cal-day-empty)').first())

    // Slow leftward drag well past the threshold: no vibration while dragging.
    await dispatchTouch('touchstart', 280)
    await dispatchTouch('touchmove', 170)
    await expect(page.locator('.calendar-swipe-peek')).toHaveClass(/is-reached/)
    expect(await vibrations()).toEqual([])

    // Release commits the month change and vibrates exactly once.
    await dispatchTouch('touchend', 170)
    await expect(month).toHaveValue('4')
    expect(await vibrations()).toEqual([20])

    // A drag pulled back before release cancels: no month change, no vibration.
    await dispatchTouch('touchstart', 170)
    await dispatchTouch('touchmove', 60)
    await dispatchTouch('touchmove', 110)
    await dispatchTouch('touchend', 110)
    await expect(month).toHaveValue('4')
    expect(await vibrations()).toEqual([20])
  })
})
