import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { verificationFrame } from '../functions/_shared/verificationFrame'
import { baseUrl } from './baseUrl'
import { installMockOAuthCredentials } from './helpers/mockOAuthCredentials'
import { installMockTurnstile } from './helpers/mockTurnstile'
import { mockGoogleDrive } from './helpers/mockGoogleDrive'

test.beforeEach(async ({ page }) => {
  await installMockTurnstile(page)
  await page.addInitScript(() => {
    if (!navigator.credentials) return
    navigator.credentials.get = async () => { throw new DOMException('No passkey selected', 'NotAllowedError') }
  })
  await page.route('**/auth/passkey/login/options', route => route.fulfill({ json: {
    options: { challenge: 'AQ', allowCredentials: [] }, prfInput: 'Ag',
  } }))
})

async function mockGoogleSetup(page: Page) {
  await page.context().route('**/auth/login?*', route => route.fulfill({ contentType: 'text/html', body: `<script>window.opener.postMessage({type:'linger-oauth-complete',credential:{accessToken:'initial',idToken:'initial-id',refreshToken:'refresh',expiresAt:Date.now()+3600000,email:'person@example.com'}},location.origin)</script>` }))
}

test('shows registration and recovery before asking for a passkey', async ({ page }) => {
  let registrations = 0
  await page.route('**/auth/passkey/register/**', route => { registrations++; return route.fulfill({ status: 500 }) })
  await page.goto(baseUrl)
  await expect(page.getByRole('button', { name: 'Get started with a Google account' })).toHaveClass(/passkey-primary/)
  await expect(page.getByRole('button', { name: 'Sign in with a passkey', exact: true })).toHaveClass(/passkey-returning-action/)
  await expect(page.getByText('Having trouble with your passkey?', { exact: true })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Choose how to continue' })).toBeFocused()
  await expect(page.getByRole('button', { name: 'Sign in with a passkey', exact: true })).toHaveClass(/passkey-primary/)
  await expect(page.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' })).not.toBeChecked()
  await expect(page.getByRole('button', { name: 'Get started with a Google account' })).toBeVisible()
  await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign in with a passkey', exact: true })).toBeEnabled()
  expect(registrations).toBe(0)
})

test('mobile recovery keeps its title visible and confirms before account recreation', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await mockGoogleSetup(page)
  await page.goto(baseUrl)
  await page.getByText('Having trouble with your passkey?', { exact: true }).click()
  await expect(page.getByText('Use a passkey saved on another device', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Set up again with the same Google account' }).click()
  const heading = page.getByRole('heading', { name: 'Set up Linger again' })
  await expect(heading).toBeFocused()
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await page.getByRole('button', { name: 'Connect Google Drive', exact: true }).click()
  await expect(page.getByText('person@example.com', { exact: true })).toBeVisible()
  await expect(page.getByText(/Drafts and settings stored only on a device may be lost/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create a new Linger passkey' })).toBeDisabled()
  await page.getByRole('checkbox', { name: /I understand/ }).check()
  await expect(page.getByRole('button', { name: 'Create a new Linger passkey' })).toBeEnabled()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.locator('.landing').evaluate(element => element.scrollTo(0, 0))
  expect((await heading.boundingBox())!.y).toBeGreaterThanOrEqual(0)
  await page.locator('.passkey-gate-card').screenshot({ path: '/tmp/linger-auth-recovery-mobile.png' })
})

test('new setup explains each step and defers persistence until after authentication', async ({ page }) => {
  await mockGoogleSetup(page)
  await page.goto(baseUrl)
  await expect(page.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Get started with a Google account' }).click()
  await expect(page.getByRole('list', { name: 'Start using Linger' })).toBeVisible()
  await page.getByRole('button', { name: 'Connect Google Drive', exact: true }).click()
  await expect(page.getByText('person@example.com', { exact: true })).toBeVisible()
  await expect(page.getByText(/confirm it once more/)).toBeVisible()
  await expect(page.getByRole('checkbox')).toHaveCount(0)
})

test('requires a passkey again after registration and reload', async ({ page }) => {
  const userId = '624a7c5a-7c13-4c62-a14d-3f8c3bd516f8'
  await page.setViewportSize({ width: 390, height: 844 })
  await installMockOAuthCredentials(page, { seedOnModuleLoad: 0, seedVaultOnModuleLoad: 0 })
  await page.route('**/src/api/passkeys.ts*', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { unlockVaultWithKey } from '/src/lib/passkeyVault.ts';
    async function unlock() { await unlockVaultWithKey('${userId}', new Uint8Array(32).fill(7)); return { userId: '${userId}' }; }
    export async function registerPasskey() { sessionStorage.setItem('test-passkey-registered', 'true'); localStorage.setItem('linger_passkey_registered_v1:' + '0'.repeat(64), '1'); return unlock(); }
    export async function loginWithPasskey() {
      if (sessionStorage.getItem('test-passkey-registered')) return unlock();
      throw new DOMException('No passkey selected', 'NotAllowedError');
    }
    export async function addPasskey() {}
    export async function listPasskeys() { return { credentials: [], currentCredentialId: null }; }
    export async function renamePasskey() {}
    export async function deletePasskey() {}
    export async function revokeOtherSessions() { return { ok: true, revoked: 0 }; }
    export async function verifyDeviceUnlock() {}
    export async function migrateLegacyVaultKey() {}
  ` }))
  await mockGoogleSetup(page)
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, userId, email: 'person@example.com', googleSub: 'google-a', googleClientId: 'client' } }))
  await page.route('/auth/refresh', route => route.fulfill({ json: { accessToken: 'renewed', idToken: 'renewed-id', expiresAt: Date.now() + 3600000 } }))
  await page.route('/api/**', route => route.fulfill({ status: 404, body: '{}' }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await mockGoogleDrive(page, { entries: [] })
  await page.goto(baseUrl)
  await expect(page.getByRole('button', { name: 'Get started with a Google account' })).toHaveClass(/passkey-primary/)
  await page.getByRole('button', { name: 'Get started with a Google account' }).click()
  await page.getByRole('button', { name: 'Connect Google Drive', exact: true }).click()
  await page.getByRole('button', { name: 'Create my first Linger passkey', exact: true }).click()
  await expect(page.locator('textarea.editor-textarea')).toBeVisible()
  await expect(page.locator('iframe[title="Cloudflare Turnstile"]')).toHaveCount(0)
  expect(await page.evaluate(() => typeof window.turnstile)).toBe('undefined')
  await expect(page.getByRole('complementary', { name: 'Automatic diary unlock' })).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('linger_device_session_v1'))).toBeNull()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Sign in with a passkey', exact: true })).toHaveClass(/passkey-primary/)
  await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
  await expect(page.locator('textarea.editor-textarea')).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('linger_device_session_v1'))).toBeNull()
})

test('opts in to skip passkey on this browser and restores after reload', async ({ page }) => {
  const userId = '624a7c5a-7c13-4c62-a14d-3f8c3bd516f8'
  const secret = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
  const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000
  let sessionChecks = 0
  let grantId: string | undefined
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => {
    localStorage.setItem('linger_passkey_registered_v1:' + '0'.repeat(64), '1')
  })
  await installMockOAuthCredentials(page, { seedOnModuleLoad: 0, seedVaultOnModuleLoad: 0 })
  await page.route('**/src/api/passkeys.ts*', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { unlockVaultWithKey } from '/src/lib/passkeyVault.ts';
    async function unlock() { await unlockVaultWithKey('${userId}', new Uint8Array(32).fill(7)); return { userId: '${userId}' }; }
    export async function registerPasskey() { return unlock(); }
    export async function loginWithPasskey() { window.__loginCalls = (window.__loginCalls || 0) + 1; return unlock(); }
    export async function addPasskey() {}
    export async function listPasskeys() { return { credentials: [], currentCredentialId: null }; }
    export async function renamePasskey() {}
    export async function deletePasskey() {}
    export async function revokeOtherSessions() { return { ok: true, revoked: 0 }; }
    export async function verifyDeviceUnlock() {}
    export async function migrateLegacyVaultKey() {}
  ` }))
  await page.route('/auth/passkey/device-unlock', route => {
    const method = route.request().method()
    if (method === 'POST') grantId = route.request().postDataJSON().id
    if (method === 'POST' || method === 'GET') {
      return route.fulfill({ json: { id: grantId, userId, expiresAt, secret } })
    }
    return route.fulfill({ json: { ok: true } })
  })
  await page.route('/auth/passkey/session', route => {
    sessionChecks++
    return route.fulfill({ json: { valid: true } })
  })
  await page.route('/auth/session', route => route.fulfill({ json: { signedIn: true, userId, email: 'person@example.com', googleSub: 'google-a', googleClientId: 'client' } }))
  await page.route('/auth/refresh', route => route.fulfill({ json: { accessToken: 'renewed', idToken: 'renewed-id', expiresAt: Date.now() + 3600000 } }))
  await page.route('/api/**', route => route.fulfill({ status: 404, body: '{}' }))
  await page.route('/api/drive/folders?current=1', route => route.fulfill({ json: { folderId: 'folder-1' } }))
  await mockGoogleDrive(page, { entries: [] })

  await page.goto(baseUrl)
  await page.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' }).check()
  await page.getByRole('radio', { name: 'Trust this device (7 days)' }).check()
  await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click()
  await expect(page.locator('textarea.editor-textarea')).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { __loginCalls?: number }).__loginCalls ?? 0)).toBe(1)

  await expect.poll(() => page.evaluate(async internalId => {
    const path = '/src/lib/tabSession.ts'
    const { readDeviceSession } = await import(/* @vite-ignore */ path)
    return Boolean(await readDeviceSession(internalId))
  }, userId)).toBe(true)
  await page.reload()
  await expect(page.locator('textarea.editor-textarea')).toBeVisible()
  expect(sessionChecks).toBe(1)
  expect(await page.evaluate(() => (window as unknown as { __loginCalls?: number }).__loginCalls ?? 0)).toBe(0)
})

test('a dedicated verification origin can return a token without reading the app document', async ({ page }) => {
  const app = new URL(baseUrl).origin
  const widget = 'https://verify.example.org'
  await page.route(widget + '/verify-human', async route => {
    const frame = verificationFrame(app)
    await route.fulfill({ headers: Object.fromEntries(frame.headers), body: await frame.text() })
  })
  await page.route(app + '/frame-test', route => route.fulfill({
    headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; frame-src " + widget + '/verify-human' },
    body: '<title>App</title>',
  }))
  await page.goto(app + '/frame-test')
  await page.evaluate(origin => {
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin')
    frame.src = origin + '/verify-human#request=one&action=login&language=en&sitekey=test'
    window.addEventListener('message', event => {
      if (event.origin === origin && event.source === frame.contentWindow && event.data.request === 'one' &&
          event.data.token === 'test-login-token') document.title = 'Verified'
    })
    document.body.appendChild(frame)
  }, widget)
  await expect(page).toHaveTitle('Verified')
  const frame = page.frame({ url: /verify\.example\.org/ })!
  expect(await frame.evaluate(() => {
    try { return parent.document.title } catch (error) { return (error as Error).name }
  })).toBe('SecurityError')
})
