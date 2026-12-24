import { test, expect } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'

test('a waiting release preserves two windows and boots offline after both close', async ({ context, page, baseURL }) => {
  // Serve a second worker generation without modifying dist or other tests.
  let next = false
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(baseURL!)
      url.pathname = (req.url ?? '/').split('?')[0]
      const upstream = await fetch(url)
      res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'text/plain' })
      if (next && url.pathname === '/sw.js') {
        res.end((await upstream.text()).replace(/linger-[a-f0-9]{16}/, 'linger-0123456789abcdef'))
      } else {
        res.end(Buffer.from(await upstream.arrayBuffer()))
      }
    } catch {
      res.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test port')
    const origin = 'http://127.0.0.1:' + address.port
    await page.goto(origin)
    await page.evaluate(async () => { await navigator.serviceWorker.ready })
    await page.reload()
    const second = await context.newPage()
    await second.goto(origin)
    await page.evaluate(() => {
      const input = document.createElement('textarea')
      input.id = 'draft-probe'
      document.body.appendChild(input)
      input.value = '未保存'
    })
    next = true
    await second.evaluate(async () => { await (await navigator.serviceWorker.ready).update() })
    await expect.poll(() => second.evaluate(async () =>
      (await navigator.serviceWorker.ready).waiting?.state)).toBe('installed')
    await second.evaluate(async () => {
      (await navigator.serviceWorker.ready).waiting?.postMessage('SKIP_WAITING')
    })
    await second.close()
    await expect(page.locator('#draft-probe')).toHaveValue('未保存')
    expect(await page.evaluate(async () => (await navigator.serviceWorker.ready).waiting?.state)).toBe('installed')
    const observer = await context.newPage()
    await page.close()
    await context.setOffline(true)
    await expect(async () => {
      await observer.goto(origin)
      const releases = await observer.evaluate(async () => (await caches.keys()).filter(k => /^linger-[a-f0-9]{16}$/.test(k)))
      expect(releases).toContain('linger-0123456789abcdef')
      expect(releases.length).toBeLessThanOrEqual(2)
      await expect(observer.locator('#root')).not.toBeEmpty()
    }).toPass({ timeout: 8000 })
  } finally {
    server.close()
    server.closeAllConnections()
  }
})
