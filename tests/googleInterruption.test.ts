import { test, expect } from '@playwright/test'
import { installMockTurnstile } from './helpers/mockTurnstile'

for (const scenario of ['close', 'denied', 'timeout', 'close without channel', 'blocked']) {
  test('Google setup interruption: ' + scenario, async ({ page, context }) => {
    await installMockTurnstile(page)
    await context.route('**/auth/login?**', route => route.fulfill({
      status: scenario === 'denied' ? 400 : 200, body: scenario === 'denied' ? 'Missing code or state' : 'Mock Google',
    }))
    await context.route('**/auth/session', route => route.fulfill({ json: { signedIn: false } }))
    await page.goto('http://localhost:5173')
    await page.getByRole('button', { name: 'Get started with a Google account' }).click()
    const connect = page.getByRole('button', { name: 'Connect Google Drive', exact: true })
    const back = page.getByRole('button', { name: 'Back to sign in', exact: true })
    await page.clock.install()
    if (scenario === 'blocked') await page.evaluate(() => { window.open = () => null })
    if (scenario === 'close without channel') await page.evaluate(() => Reflect.deleteProperty(window, 'BroadcastChannel'))
    const popup = scenario === 'blocked' ? null : page.waitForEvent('popup')
    await connect.click()
    const cancel = page.getByRole('button', { name: 'Cancel', exact: true })
    if (popup && (scenario === 'close' || scenario === 'denied')) {
      const child = await popup
      await child.waitForLoadState()
      const oldId = new URL(child.url()).searchParams.get('channel_id')
      expect(oldId).toBeTruthy()
      if (scenario === 'close') await child.close()
      await cancel.click()
      await expect.poll(() => child.isClosed()).toBe(true)
      await expect(back).toBeEnabled()
      const nextPopup = page.waitForEvent('popup')
      await connect.click()
      const next = await nextPopup
      await next.waitForLoadState()
      const newId = new URL(next.url()).searchParams.get('channel_id')
      expect(newId).not.toBe(oldId)
      await page.evaluate(id => {
        const channel = new BroadcastChannel('linger-oauth-' + id)
        channel.postMessage({ type: 'linger-oauth-complete', channelId: id, credential: {
          accessToken: 'old', idToken: 'old', expiresAt: Date.now() + 60000, email: 'old@example.com',
        } })
        channel.close()
      }, oldId)
      await page.clock.fastForward(1000)
      await expect(cancel).toBeEnabled()
      await expect(page.getByText('old@example.com')).toHaveCount(0)
      await cancel.click()
      await expect.poll(() => next.isClosed()).toBe(true)
    } else if (scenario === 'timeout') {
      await popup
      await page.clock.fastForward(295000)
      await expect(cancel).toBeEnabled()
      await page.clock.fastForward(5000)
    } else if (popup) {
      await (await popup).close()
      await page.clock.fastForward(500)
    } else await page.clock.fastForward(500)
    await expect(connect).toBeEnabled()
    await expect(back).toBeEnabled()
  })
}
