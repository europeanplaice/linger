import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'

const MISSING_ASSET = '/assets/linger-deployment-check-missing.css'
const POSITIVE_CACHE_TTL = /(?:^|,)\s*(?:s-maxage|max-age)\s*=\s*"?[1-9]\d*/i

function requireCondition(condition, message) {
  if (!condition) throw new Error(message)
}

function fetchResponse(origin, path, timeoutMs, cache = 'no-store') {
  // No cookie jar or redirect following: login redirects and access challenges
  // must fail instead of looking like a healthy, authenticated API.
  return fetch(new URL(path, origin), {
    redirect: 'manual',
    cache,
    signal: AbortSignal.timeout(timeoutMs),
  })
}

function describeResponse(response) {
  const details = [`HTTP ${response.status}`]
  for (const name of ['content-type', 'cf-cache-status', 'cf-mitigated', 'cf-ray']) {
    const value = response.headers.get(name)
    if (value) details.push(`${name}=${value}`)
  }
  return details.join(', ')
}

async function checkResponse(origin, path, status, timeoutMs, cache) {
  const response = await fetchResponse(origin, path, timeoutMs, cache)
  const body = await response.text()
  requireCondition(response.status === status, `${path}: expected HTTP ${status}, received ${describeResponse(response)}`)
  return { response, body }
}

function checkJson(response, body, path) {
  requireCondition(response.headers.get('content-type')?.includes('application/json'), `${path}: expected JSON content type`)
  requireCondition(/(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('cache-control') ?? ''), `${path}: expected Cache-Control: no-store`)
  try {
    return JSON.parse(body)
  } catch {
    throw new Error(`${path}: invalid JSON`)
  }
}

function entryAssetPaths(html, origin) {
  const elements = JSDOM.fragment(html).querySelectorAll(
    'script[type="module"][src], link[rel~="stylesheet"][href], link[rel~="modulepreload"][href]',
  )
  const paths = new Set()
  for (const element of elements) {
    const url = new URL(element.getAttribute('src') ?? element.getAttribute('href'), origin)
    if (url.origin === origin.origin && url.pathname.startsWith('/assets/')) {
      paths.add(url.pathname + url.search)
    }
  }
  return [...paths].sort()
}

async function loadEntryAssets(distDirectory, origin) {
  const html = await readFile(resolve(distDirectory, 'index.html'), 'utf8')
  const paths = entryAssetPaths(html, origin)
  requireCondition(
    paths.some(path => path.endsWith('.css')) && paths.some(path => path.endsWith('.js')),
    'Built index.html must reference a CSS and a JS asset',
  )
  return Promise.all(paths.map(async path => {
    requireCondition(/^(?:\/assets\/)[\w.-]+\.(?:js|css)$/.test(path), `Unexpected build asset URL: ${path}`)
    return { path, bytes: await readFile(resolve(distDirectory, '.' + path)) }
  }))
}

async function checkEntryAssets(origin, html, assets, timeoutMs) {
  const paths = entryAssetPaths(html, origin)
  const expected = assets.map(({ path }) => path)
  requireCondition(
    paths.length === expected.length && paths.every((path, index) => path === expected[index]),
    `/: expected build assets ${expected.join(', ')}, received ${paths.join(', ') || 'none'}`,
  )

  // Check the same asset URLs and cache entries that browsers use.
  const results = await Promise.allSettled(assets.map(async ({ path, bytes }) => {
    const response = await fetchResponse(origin, path, timeoutMs, 'default')
    const servedBytes = Buffer.from(await response.arrayBuffer())
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    const validMime = path.endsWith('.css')
      ? mime === 'text/css'
      : /^(application|text)\/(javascript|ecmascript)$/.test(mime ?? '')
    const details = describeResponse(response)
    requireCondition(response.status === 200 && validMime, `${path}: unexpected asset response (${details})`)
    requireCondition(servedBytes.equals(bytes), `${path}: response bytes differ from the build (${details})`)
  }))
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason.message)
  requireCondition(errors.length === 0, errors.join('; '))
}

export async function checkDeployment(baseUrl, { attempts = 6, retryDelayMs = 5000, timeoutMs = 10000, distDirectory } = {}) {
  const origin = new URL(baseUrl)
  requireCondition(['http:', 'https:'].includes(origin.protocol) && !origin.username && !origin.password, 'Expected an HTTP(S) URL without credentials')
  requireCondition(Number.isInteger(attempts) && attempts > 0, 'Expected at least one attempt')
  const assets = distDirectory === undefined ? undefined : await loadEntryAssets(distDirectory, origin)

  const checks = [
    async () => {
      const { response, body } = await checkResponse(origin, '/', 200, timeoutMs, assets ? 'default' : 'no-store')
      requireCondition(response.headers.get('content-type')?.includes('text/html') && /<title>\s*Linger(?:\s[^<]*)?<\/title>/i.test(body), '/: expected the Linger HTML page')
      if (assets) await checkEntryAssets(origin, body, assets, timeoutMs)
    },
    async () => {
      const { response, body } = await checkResponse(origin, '/auth/session', 200, timeoutMs)
      const data = checkJson(response, body, '/auth/session')
      requireCondition(data?.signedIn === false, '/auth/session: expected signedIn: false without cookies')
    },
    async () => {
      const { response, body } = await checkResponse(origin, '/api/drive/entries', 401, timeoutMs)
      const data = checkJson(response, body, '/api/drive/entries')
      requireCondition(data?.error === 'Unauthorized', '/api/drive/entries: expected an Unauthorized response')
    },
    async () => {
      const { response } = await checkResponse(origin, '/sw.js', 200, timeoutMs)
      requireCondition(/(?:application|text)\/(?:javascript|ecmascript)/i.test(response.headers.get('content-type') ?? ''), '/sw.js: expected JavaScript content type')
      const cacheControl = response.headers.get('cache-control') ?? ''
      requireCondition(/(?:^|,)\s*no-cache\s*(?:,|$)/i.test(cacheControl), '/sw.js: expected Cache-Control: no-cache')
      requireCondition(!POSITIVE_CACHE_TTL.test(cacheControl), '/sw.js: unexpected positive cache TTL')
    },
  ]
  if (assets) {
    checks.push(async () => {
      const { response } = await checkResponse(origin, MISSING_ASSET, 404, timeoutMs, 'default')
      const cacheControl = response.headers.get('cache-control') ?? ''
      requireCondition(
        !POSITIVE_CACHE_TTL.test(cacheControl) && !/\bimmutable\b/i.test(cacheControl),
        `${MISSING_ASSET}: unexpected Cache-Control: ${cacheControl}`,
      )
    })
  }

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const results = await Promise.allSettled(checks.map(check => check()))
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason.message)
    if (errors.length === 0) {
      const assetSummary = assets ? `, ${assets.length} entry assets, missing asset returns 404` : ''
      console.log(`Deployment checks passed for ${origin.origin}: /, /auth/session, /api/drive/entries, /sw.js${assetSummary}`)
      return
    }
    console.error(`Deployment check ${attempt}/${attempts} failed: ${errors.join('; ')}`)
    if (attempt === attempts) throw new Error(`Deployment checks failed for ${origin.origin}`)
    await setTimeout(retryDelayMs)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    requireCondition([3, 4].includes(process.argv.length), 'Usage: node scripts/check-deployment.mjs <base-url> [dist-directory]')
    await checkDeployment(process.argv[2], { distDirectory: process.argv[3] })
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
