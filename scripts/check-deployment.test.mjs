import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkDeployment } from './check-deployment.mjs'

const origin = 'https://linger.example'
const options = { attempts: 1, retryDelayMs: 0 }

function healthyResponse(path) {
  if (path === '/') return new Response('<title>Private Daily Diary &amp; Journal App in Google Drive | Linger</title>', { headers: { 'Content-Type': 'text/html' } })
  if (path === '/sw.js') return new Response('// service worker', { headers: {
    'Content-Type': 'application/javascript', 'Cache-Control': 'no-cache, no-store, must-revalidate',
  } })
  const unauthorized = path === '/api/drive/entries'
  return new Response(JSON.stringify(unauthorized ? { error: 'Unauthorized' } : { signedIn: false }), {
    status: unauthorized ? 401 : 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function mockFetch(t, override = () => undefined) {
  return t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'manual')
    assert.equal(init.headers?.Cookie, undefined)
    return override(url.pathname) ?? healthyResponse(url.pathname)
  })
}

test('accepts healthy public responses and the expected unauthenticated 401', async t => {
  const fetch = mockFetch(t)
  await checkDeployment(origin, options)
  assert.equal(fetch.mock.callCount(), 4)
})

test('rejects a 200 challenge page instead of treating it as the app', async t => {
  mockFetch(t, path => path === '/' ? new Response('<title>Just a moment...</title>', {
    headers: { 'Content-Type': 'text/html' },
  }) : undefined)
  await assert.rejects(checkDeployment(origin, options), /Deployment checks failed/)
})

test('rejects redirects and HTML fallbacks on the session endpoint', async t => {
  for (const response of [
    new Response(null, { status: 302, headers: { Location: '/login' } }),
    new Response('<title>Linger</title>', { headers: { 'Content-Type': 'text/html' } }),
  ]) {
    const fetch = mockFetch(t, path => path === '/auth/session' ? response : undefined)
    await assert.rejects(checkDeployment(origin, options), /Deployment checks failed/)
    fetch.mock.restore()
  }
})

test('rejects malformed or signed-in session JSON and cacheable API responses', async t => {
  for (const [body, cacheControl] of [
    ['not json', 'no-store'],
    ['{"signedIn":true}', 'no-store'],
    ['{"signedIn":false}', 'public, max-age=14400'],
  ]) {
    const fetch = mockFetch(t, path => path === '/auth/session' ? new Response(body, {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': cacheControl },
    }) : undefined)
    await assert.rejects(checkDeployment(origin, options), /Deployment checks failed/)
    fetch.mock.restore()
  }
})

test('rejects an API that exposes entries without authentication', async t => {
  mockFetch(t, path => path === '/api/drive/entries' ? new Response('[]', {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  }) : undefined)
  await assert.rejects(checkDeployment(origin, options), /Deployment checks failed/)
})

test('rejects a service worker with an overridden browser TTL', async t => {
  for (const cacheControl of ['max-age=14400', 'no-cache, max-age=14400']) {
    const fetch = mockFetch(t, path => path === '/sw.js' ? new Response('// worker', {
      headers: { 'Content-Type': 'application/javascript', 'Cache-Control': cacheControl },
    }) : undefined)
    await assert.rejects(checkDeployment(origin, options), /Deployment checks failed/)
    fetch.mock.restore()
  }
})

test('retries temporary deployment failures and requires all checks to pass together', async t => {
  let rootRequests = 0
  const fetch = mockFetch(t, path => {
    if (path === '/' && ++rootRequests === 1) return new Response('Unavailable', { status: 503 })
  })
  await checkDeployment(origin, { ...options, attempts: 2 })
  assert.equal(fetch.mock.callCount(), 8)
})

test('bounds retries when the deployment stays unavailable', async t => {
  const fetch = mockFetch(t, () => { throw new Error('Network unavailable') })
  await assert.rejects(checkDeployment(origin, { ...options, attempts: 2 }), /Deployment checks failed/)
  assert.equal(fetch.mock.callCount(), 8)
})

const publicCss = '/assets/index-this-build.css'
const publicJs = '/assets/index-this-build.js'
const assetProbe = '/assets/linger-deployment-check-missing.css'
const publicHtml = `<!doctype html><title>Linger</title>
  <script type="module" src="${publicJs}"></script>
  <link rel="stylesheet" crossorigin href="${publicCss}">
  <link rel="stylesheet" href="https://fonts.example/fonts.css">`
const assetBodies = {
  [publicCss]: 'body { color: #234 }',
  [publicJs]: 'export const loaded = true',
}

async function mockPublicDeployment(t, override = () => undefined) {
  const distDirectory = await mkdtemp(join(tmpdir(), 'linger-domain-check-'))
  t.after(() => rm(distDirectory, { recursive: true, force: true }))
  await mkdir(join(distDirectory, 'assets'))
  await writeFile(join(distDirectory, 'index.html'), publicHtml)
  for (const [path, body] of Object.entries(assetBodies)) {
    await writeFile(join(distDirectory, path), body)
  }
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'manual')
    assert.equal(url.origin, origin)
    const path = url.pathname
    if (path === '/' || path.startsWith('/assets/')) {
      assert.equal(url.search, '')
      assert.equal(init.cache, 'default')
      const response = override(path)
      if (response) return response
      if (path === '/') return new Response(publicHtml, { headers: { 'Content-Type': 'text/html' } })
      if (path === assetProbe) return new Response('File not found', { status: 404 })
      assert.ok(Object.hasOwn(assetBodies, path))
      return new Response(assetBodies[path], {
        headers: { 'Content-Type': path.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript' },
      })
    }
    return healthyResponse(path)
  })
  return { fetch, check: () => checkDeployment(origin, { ...options, distDirectory }) }
}

test('checks the custom domain entry assets and a missing asset with ordinary requests', async t => {
  const { fetch, check } = await mockPublicDeployment(t)
  await check()
  assert.equal(fetch.mock.callCount(), 7)
})

test('rejects an older app shell on the custom domain', async t => {
  const { check } = await mockPublicDeployment(t, path => path === '/' ?
    new Response(publicHtml.replaceAll('this-build', 'previous-build'), { headers: { 'Content-Type': 'text/html' } }) :
    undefined)
  await assert.rejects(check(), /Deployment checks failed/)
})

test('rejects a cached HTML fallback at the current CSS URL', async t => {
  const { check } = await mockPublicDeployment(t, path => path === publicCss ? new Response(publicHtml, {
    headers: { 'Content-Type': 'text/html', 'CF-Cache-Status': 'HIT' },
  }) : undefined)
  await assert.rejects(check(), /Deployment checks failed/)
})

test('rejects different asset bytes with the correct MIME type', async t => {
  const { check } = await mockPublicDeployment(t, path => path === publicJs ? new Response('export {}', {
    headers: { 'Content-Type': 'application/javascript' },
  }) : undefined)
  await assert.rejects(check(), /Deployment checks failed/)
})

test('rejects a missing asset that resolves to app HTML', async t => {
  const { check } = await mockPublicDeployment(t, path => path === assetProbe ? new Response(publicHtml, {
    headers: { 'Content-Type': 'text/html' },
  }) : undefined)
  await assert.rejects(check(), /Deployment checks failed/)
})

test('rejects a long-lived cache response for a missing asset', async t => {
  const { check } = await mockPublicDeployment(t, path => path === assetProbe ? new Response('File not found', {
    status: 404,
    headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
  }) : undefined)
  await assert.rejects(check(), /Deployment checks failed/)
})
