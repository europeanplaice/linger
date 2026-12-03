import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  buildProcessSpecs,
  parseDevVars,
  resolveLocalProtocol,
  validateDevConfig,
} from './dev-local.mjs'

const validVars = (overrides = {}) => ({
  GOOGLE_CLIENT_ID: 'client-id.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'client-secret',
  SESSION_DOMAIN: 'http://localhost:5173',
  TURNSTILE_SECRET: 'turnstile-secret',
  RISC_INDEX_PEPPER: 'a'.repeat(32),
  ...overrides,
})

test('parseDevVars parses key/value pairs, comments, quotes, and equals signs', () => {
  const parsed = parseDevVars(`
# comment line
GOOGLE_CLIENT_ID=id-123
GOOGLE_CLIENT_SECRET="secret=with=equals"
SESSION_DOMAIN='http://localhost:5173'
  TURNSTILE_SECRET = ts-secret  
INVALID_LINE_WITHOUT_EQUALS
`)
  assert.deepEqual(parsed, {
    GOOGLE_CLIENT_ID: 'id-123',
    GOOGLE_CLIENT_SECRET: 'secret=with=equals',
    SESSION_DOMAIN: 'http://localhost:5173',
    TURNSTILE_SECRET: 'ts-secret',
  })
})

test('resolveLocalProtocol auto-detects HTTP/HTTPS, enforces precedence, and rejects partial certs', () => {
  assert.equal(resolveLocalProtocol({ certExists: false, keyExists: false }), 'http')
  assert.equal(resolveLocalProtocol({ certExists: true, keyExists: true }), 'https')
  assert.equal(resolveLocalProtocol({ certExists: true, keyExists: true, envHttps: '0' }), 'http')
  assert.equal(resolveLocalProtocol({ certExists: true, keyExists: true, envHttps: '0', cliProtocol: 'https' }), 'https')
  assert.equal(resolveLocalProtocol({ certExists: true, keyExists: true, cliProtocol: 'http' }), 'http')

  assert.throws(
    () => resolveLocalProtocol({ certExists: true, keyExists: false }),
    /Incomplete TLS certificate pair[\s\S]*mkcert/,
  )
  assert.throws(
    () => resolveLocalProtocol({ certExists: false, keyExists: false, cliProtocol: 'https' }),
    /HTTPS was requested[\s\S]*mkcert/,
  )
  assert.throws(
    () => resolveLocalProtocol({ certExists: false, keyExists: false, envHttps: '1' }),
    /HTTPS was requested[\s\S]*mkcert/,
  )
})

test('validateDevConfig accepts valid HTTP and HTTPS localhost:5173 configurations', () => {
  const httpResult = validateDevConfig(validVars(), { protocol: 'http', port: 5173 })
  assert.equal(httpResult.ok, true)
  assert.equal(httpResult.origin, 'http://localhost:5173')
  assert.deepEqual(httpResult.errors, [])
  assert.deepEqual(httpResult.warnings, [])

  const httpsResult = validateDevConfig(
    validVars({ SESSION_DOMAIN: 'https://localhost:5173' }),
    { protocol: 'https', port: 5173 },
  )
  assert.equal(httpsResult.ok, true)
  assert.equal(httpsResult.origin, 'https://localhost:5173')
  assert.deepEqual(httpsResult.errors, [])
})

test('validateDevConfig rejects missing secrets, IP hostnames, legacy port 8788, paths, and protocol mismatches', () => {
  const missing = validateDevConfig({}, { protocol: 'http' })
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some(e => e.includes('GOOGLE_CLIENT_ID')))
  assert.ok(missing.errors.some(e => e.includes('GOOGLE_CLIENT_SECRET')))
  assert.ok(missing.errors.some(e => e.includes('SESSION_DOMAIN')))
  assert.ok(missing.errors.some(e => e.includes('TURNSTILE_SECRET')))

  const ipHost = validateDevConfig(
    validVars({ SESSION_DOMAIN: 'http://127.0.0.1:5173' }),
    { protocol: 'http' },
  )
  assert.equal(ipHost.ok, false)
  assert.ok(ipHost.errors.some(e => e.includes('WebAuthn rpID')))

  const oldPort = validateDevConfig(
    validVars({ SESSION_DOMAIN: 'http://localhost:8788' }),
    { protocol: 'http' },
  )
  assert.equal(oldPort.ok, false)
  assert.ok(oldPort.errors.some(e => e.includes(':5173') && e.includes('/auth/callback')))

  const trailingSlash = validateDevConfig(
    validVars({ SESSION_DOMAIN: 'http://localhost:5173/' }),
    { protocol: 'http' },
  )
  assert.equal(trailingSlash.ok, false)
  assert.ok(trailingSlash.errors.some(e => e.includes('bare origin')))

  const protoMismatch = validateDevConfig(
    validVars({ SESSION_DOMAIN: 'http://localhost:5173' }),
    { protocol: 'https' },
  )
  assert.equal(protoMismatch.ok, false)
  assert.ok(protoMismatch.errors.some(e => e.includes('--http')))
})

test('validateDevConfig warns when RISC_INDEX_PEPPER is missing or too short', () => {
  const missingPepper = validateDevConfig(validVars({ RISC_INDEX_PEPPER: '' }), { protocol: 'http' })
  assert.equal(missingPepper.ok, true)
  assert.equal(missingPepper.warnings.length, 1)
  assert.match(missingPepper.warnings[0], /RISC_INDEX_PEPPER.*openssl rand -hex 32/)

  const shortPepper = validateDevConfig(validVars({ RISC_INDEX_PEPPER: 'too-short' }), { protocol: 'http' })
  assert.equal(shortPepper.ok, true)
  assert.equal(shortPepper.warnings.length, 1)
  assert.match(shortPepper.warnings[0], /shorter than 32/)
})

test('buildProcessSpecs constructs dev and preview commands without deprecated --proxy', () => {
  const rootDir = '/workspace/linger'
  const devSpecs = buildProcessSpecs({ rootDir, mode: 'dev', protocol: 'https' })
  assert.deepEqual(devSpecs.map(s => s.name), ['workflows', 'pages', 'vite'])
  assert.ok(devSpecs[0].args.includes('--env-file'))
  assert.ok(devSpecs[0].args.includes('.dev.vars'))
  assert.ok(!devSpecs[1].args.includes('--proxy'))
  assert.ok(devSpecs[1].args.includes('dist'))
  assert.equal(devSpecs[2].env.LINGER_DEV_HTTPS, '1')
  assert.equal(devSpecs[2].env.LINGER_API_TARGET, 'http://127.0.0.1:8788')
  assert.ok(devSpecs[2].args.includes('--strictPort'))

  const previewSpecs = buildProcessSpecs({ rootDir, mode: 'preview', protocol: 'https' })
  assert.deepEqual(previewSpecs.map(s => s.name), ['workflows', 'pages'])
  assert.ok(previewSpecs[1].args.includes('--local-protocol'))
  assert.ok(previewSpecs[1].args.includes('https'))
  assert.ok(previewSpecs[1].args.includes(resolve(rootDir, '.certs/localhost.pem')))
  assert.ok(previewSpecs[1].args.includes(resolve(rootDir, '.certs/localhost-key.pem')))
})
