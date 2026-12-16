import { expect, test } from '@playwright/test'

test('local editor renders previously unseen Japanese glyphs offline', async ({ page, context }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showDirectoryPicker', {
      value: async () => (await navigator.storage.getDirectory()).getDirectoryHandle('diary', { create: true }),
    })
  })
  await page.goto('/ja/')
  await page.evaluate(async () => { await navigator.serviceWorker.ready })
  // The first page is uncontrolled until the next navigation.
  await page.goto('/ja/')
  await page.getByRole('tab', { name: 'ローカルフォルダ' }).click()
  await page.getByRole('button', { name: 'ローカルフォルダで始める' }).click()
  await page.getByRole('button', { name: 'フォルダを選択して開く' }).click()
  const editor = page.locator('textarea.editor-textarea')
  await expect(editor).toBeEditable()
  await expect.poll(() => page.evaluate(async () => {
    const sheet = document.querySelector<HTMLLinkElement>('link[rel=stylesheet][href*="entry-fonts-ja"]')?.sheet
    if (!sheet) return 'missing sheet'
    const urls = Array.from(sheet.cssRules).flatMap(rule =>
      Array.from(rule.cssText.matchAll(/url\("([^"]*noto-sans-jp-[^"]+\.woff2)"\)/g),
        match => new URL(match[1], sheet.href!).href))
    const cache = await caches.open('linger-fonts-v1')
    const saved = new Set((await cache.keys()).map(request => request.url))
    return urls.length > 0 && urls.every(url => saved.has(url))
  }), { timeout: 10000 }).toBe(true)

  const client = await context.newCDPSession(page)
  await client.send('Network.clearBrowserCache')
  await context.setOffline(true)
  const text = 'お楽しみ会だった。幼稚園にサンタさんが来たらしい。'
  const offlineFont = page.waitForResponse(response => response.url().includes('/noto-sans-jp-') && response.fromServiceWorker(), { timeout: 5000 })
  await editor.fill(text)
  expect((await offlineFont).ok()).toBe(true)
  await page.evaluate(async () => { await document.fonts.ready })
  await client.send('DOM.enable')
  await client.send('CSS.enable')
  // Chromium paints a textarea's text inside a user-agent shadow root.
  const { nodes } = await client.send('DOM.getFlattenedDocument', { depth: -1, pierce: true })
  const nodeId = nodes.find(node => node.nodeName === '#text' && node.nodeValue === text)?.parentId
  if (!nodeId) throw new Error('Missing textarea text node')
  const { fonts } = await client.send('CSS.getPlatformFontsForNode', { nodeId })
  expect(fonts.length).toBeGreaterThan(0)
  for (const font of fonts) {
    expect(font.isCustomFont).toBe(true)
    expect(font.familyName).toContain('Noto Sans JP')
  }
})
