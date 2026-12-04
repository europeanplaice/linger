import { expect, test, type Download } from '@playwright/test'
import JSZip from 'jszip'
import { baseUrl } from './baseUrl'

async function loadHarness(page: import('@playwright/test').Page) {
  await page.goto(`${baseUrl}/tests/exportButtonHarness.html`)
  await page.evaluate(() => window.exportButtonHarness.render())
  await page.waitForSelector('.btn-export-modern')
}

async function readDownload(download: Download): Promise<Buffer> {
  const stream = await download.createReadStream()
  expect(stream).not.toBeNull()
  const chunks: Buffer[] = []
  for await (const chunk of stream!) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

test.describe('ExportButton', () => {
  test('downloads a zip containing diary txt files with storage content', async ({ page }) => {
    await loadHarness(page)

    await page.locator('.btn-export-modern').click()
    await expect(page.locator('.export-confirm-dialog')).toBeVisible()

    const downloadPromise = page.waitForEvent('download')
    await page.locator('.export-confirm-start').click()
    const download = await downloadPromise

    expect(download.suggestedFilename()).toMatch(/^linger_diary_export_\d{4}-\d{2}-\d{2}\.zip$/)
    expect(await page.evaluate(() => window.exportButtonHarness.exportCalls())).toBe(1)
    expect(await page.evaluate(() => window.exportButtonHarness.progressCalls())).toEqual([
      { done: 1, total: 2 },
      { done: 2, total: 2 },
    ])

    const zip = await JSZip.loadAsync(await readDownload(download))

    expect(Object.keys(zip.files).sort()).toEqual([
      'diary-2026-05-01.txt',
      'diary-2026-05-02.txt',
      'index.html',
    ])
    expect(await zip.file('diary-2026-05-01.txt')?.async('string')).toBe('first entry')
    expect(await zip.file('diary-2026-05-02.txt')?.async('string')).toBe('second entry')
  })

  test('shows failed dates, retries only unresolved dates, and preserves a valid empty entry', async ({ page }) => {
    await page.goto(`${baseUrl}/tests/exportButtonHarness.html`)
    await page.evaluate(() => window.exportButtonHarness.render([
      { date: '2026-05-01', content: '' },
      { date: '2026-05-02', content: 'second entry' },
    ], { failOnceDates: ['2026-05-02'] }))
    await page.locator('.btn-export-modern').click()
    await page.locator('.export-confirm-start').click()
    await expect(page.locator('.export-result')).toContainText('Ready to export: 1 of 2. Missing: 0. Failed: 1.')
    await expect(page.locator('.export-result')).toContainText('2026-05-02: Temporary read error')

    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Retry unresolved dates' }).click()
    const download = await downloadPromise
    expect(await page.evaluate(() => window.exportButtonHarness.exportCalls())).toBe(2)
    expect(await page.evaluate(() => window.exportButtonHarness.progressCalls())).toEqual([{ done: 1, total: 1 }])
    const zip = await JSZip.loadAsync(await readDownload(download))
    expect(Object.keys(zip.files).sort()).toEqual(['diary-2026-05-01.txt', 'diary-2026-05-02.txt', 'index.html'])
    expect(await zip.file('diary-2026-05-01.txt')?.async('string')).toBe('')
    expect(await zip.file('diary-2026-05-02.txt')?.async('string')).toBe('second entry')
    await expect(page.locator('.export-success-status')).toContainText('ZIP created with 2 entries.')
  })

  test('offers a clearly partial ZIP and lists dates that were missing', async ({ page }) => {
    await page.goto(`${baseUrl}/tests/exportButtonHarness.html`)
    await page.evaluate(() => window.exportButtonHarness.render([
      { date: '2026-05-01', content: 'saved entry' },
      { date: '2026-05-02', content: 'missing entry' },
    ], { missingDates: ['2026-05-02'] }))
    await page.locator('.btn-export-modern').click()
    await page.locator('.export-confirm-start').click()
    await expect(page.locator('.export-result')).toContainText('Ready to export: 1 of 2. Missing: 1. Failed: 0.')
    await expect(page.locator('.export-result')).toContainText('Missing dates: 2026-05-02')

    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Save partial ZIP' }).click()
    const zip = await JSZip.loadAsync(await readDownload(await downloadPromise))
    expect(Object.keys(zip.files).sort()).toEqual(['diary-2026-05-01.txt', 'index.html'])
    expect(await zip.file('diary-2026-05-01.txt')?.async('string')).toBe('saved entry')
  })

  test('imports an exported zip without changing Unicode, newlines, or empty entries', async ({ page }) => {
    const entries = [
      { date: '2026-05-01', content: '日本語 🌸\nsecond line\r\nlast line' },
      { date: '2026-05-02', content: '' },
      { date: '2026-05-03', content: '---\ndate: personal note\n---\nThis is diary text.' },
    ]
    await page.goto(`${baseUrl}/tests/exportButtonHarness.html`)
    await page.evaluate(value => window.exportButtonHarness.render(value), entries)
    await page.locator('.btn-export-modern').click()
    const downloadPromise = page.waitForEvent('download')
    await page.locator('.export-confirm-start').click()
    const buffer = await readDownload(await downloadPromise)

    await page.goto(`${baseUrl}/tests/importButtonHarness.html`)
    await page.evaluate(() => window.importButtonHarness.render({ existingDates: ['2026-05-01'] }))
    await page.locator('input[type=file]').setInputFiles({ name: 'backup.zip', mimeType: 'application/zip', buffer })
    await expect(page.locator('.import-confirm-desc')).toContainText('1 entries already exist')
    await expect(page.locator('.import-confirm-desc')).toContainText('2 entries will be added')
    await page.locator('.import-confirm-start').click()
    await expect.poll(() => page.evaluate(() => window.importButtonHarness.importCalls())).toEqual([entries])
  })

  test('standalone viewer renders attack strings as text while searching', async ({ page, context }) => {
    const content = '日本語 & "quotes"\n</script><script>window.__exportXss = true</script>' +
      '<img src=x onerror="window.__exportXss = true"><svg onload="window.__exportXss = true"></svg>'
    await page.goto(`${baseUrl}/tests/exportButtonHarness.html`)
    await page.evaluate(entries => window.exportButtonHarness.render(entries), [
      { date: '2026-05-01', content },
      { date: '2026-05-02', content: 'ordinary entry' },
    ])
    await page.locator('.btn-export-modern').click()
    const downloadPromise = page.waitForEvent('download')
    await page.locator('.export-confirm-start').click()
    const zip = await JSZip.loadAsync(await readDownload(await downloadPromise))
    const html = await zip.file('index.html')!.async('string')

    // A fresh document exercises the downloaded file without the app's CSP.
    const viewer = await context.newPage()
    await viewer.setContent(html)
    await expect(viewer.locator('.entry-card')).toHaveCount(2)
    expect(await viewer.locator('.entry-content').first().textContent()).toBe(content)
    await expect(viewer.locator('#entries-container img, #entries-container svg')).toHaveCount(0)
    expect(await viewer.evaluate(() => Reflect.get(window, '__exportXss'))).toBeUndefined()

    await viewer.locator('#search').fill('ONERROR')
    await expect(viewer.locator('.entry-card')).toHaveCount(1)
    expect(await viewer.locator('.entry-content').textContent()).toBe(content)
    await viewer.locator('#search').fill('no matching entries')
    await expect(viewer.locator('.entry-card')).toHaveCount(0)
    await viewer.locator('#search').fill('')
    await expect(viewer.locator('.entry-card')).toHaveCount(2)
    expect(await viewer.evaluate(() => Reflect.get(window, '__exportXss'))).toBeUndefined()
    await viewer.close()
  })
})
