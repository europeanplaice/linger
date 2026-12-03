import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const DEFAULT_APP_PORT = 5173
export const DEFAULT_API_PORT = 8788
export const DEFAULT_WORKFLOWS_PORT = 8787
export const DEFAULT_PERSIST_DIR = '.wrangler/local-state'
export const DEFAULT_CERT_PATH = '.certs/localhost.pem'
export const DEFAULT_KEY_PATH = '.certs/localhost-key.pem'

const REQUIRED_SECRETS = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'SESSION_DOMAIN',
  'TURNSTILE_SECRET',
]
const MIN_RISC_PEPPER_LENGTH = 32
const MKCERT_HINT = 'mkdir -p .certs && mkcert -cert-file .certs/localhost.pem -key-file .certs/localhost-key.pem localhost'

/**
 * Parses a Wrangler `.dev.vars` file into a plain key-value map.
 */
export function parseDevVars(content) {
  const vars = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = line.slice(eqIndex + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }
    vars[key] = value
  }
  return vars
}

/**
 * Resolves whether the local dev/preview origin should use HTTP or HTTPS.
 */
export function resolveLocalProtocol({ certExists, keyExists, envHttps, cliProtocol }) {
  if (cliProtocol !== undefined && cliProtocol !== 'http' && cliProtocol !== 'https') {
    throw new Error(`Unsupported protocol "${cliProtocol}". Use "http" or "https".`)
  }

  let protocol
  if (cliProtocol) {
    protocol = cliProtocol
  } else if (envHttps === '0') {
    protocol = 'http'
  } else if (envHttps === '1') {
    protocol = 'https'
  } else {
    if (certExists !== keyExists) {
      throw new Error(
        `Incomplete TLS certificate pair in .certs/ (both ${DEFAULT_CERT_PATH} and ${DEFAULT_KEY_PATH} are required). ` +
          `Regenerate both files with:\n  ${MKCERT_HINT}`,
      )
    }
    protocol = certExists && keyExists ? 'https' : 'http'
  }

  if (protocol === 'https' && (!certExists || !keyExists)) {
    throw new Error(
      `HTTPS was requested, but ${DEFAULT_CERT_PATH} or ${DEFAULT_KEY_PATH} is missing. ` +
        `Create them with:\n  ${MKCERT_HINT}`,
    )
  }

  return protocol
}

/**
 * Validates `.dev.vars` entries against single-origin `localhost:<port>` and passkey/OAuth constraints.
 */
export function validateDevConfig(devVars, { protocol, port = DEFAULT_APP_PORT }) {
  const errors = []
  const warnings = []

  for (const key of REQUIRED_SECRETS) {
    if (!devVars[key]?.trim()) {
      errors.push(`Missing required ${key} in .dev.vars.`)
    }
  }

  let origin = null
  const rawDomain = devVars.SESSION_DOMAIN?.trim()
  if (rawDomain) {
    let parsed
    try {
      parsed = new URL(rawDomain)
    } catch {
      parsed = null
    }

    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      errors.push(`SESSION_DOMAIN="${rawDomain}" must be a valid http:// or https:// origin.`)
    } else {
      origin = parsed.origin
      if (rawDomain !== parsed.origin) {
        errors.push(
          `SESSION_DOMAIN="${rawDomain}" must be a bare origin without trailing slash or path (use "${parsed.origin}").`,
        )
      }
      if (parsed.hostname !== 'localhost') {
        errors.push(
          `SESSION_DOMAIN hostname must be "localhost" (got "${parsed.hostname}"). ` +
            'IP addresses like 127.0.0.1 are forbidden as WebAuthn rpID, and LAN IPs are not Secure Contexts for passkeys.',
        )
      }
      if (parsed.port !== String(port)) {
        errors.push(
          `SESSION_DOMAIN must use the single local origin port :${port} (got "${rawDomain}"). ` +
            `Update SESSION_DOMAIN=${protocol}://localhost:${port} in .dev.vars and register ${protocol}://localhost:${port}/auth/callback in Google Cloud Console.`,
        )
      }
      const expectedProtocol = `${protocol}:`
      if (parsed.protocol !== expectedProtocol) {
        errors.push(
          `SESSION_DOMAIN="${rawDomain}" uses ${parsed.protocol.slice(0, -1)}, but the server protocol is ${protocol}. ` +
            `Either update SESSION_DOMAIN=${protocol}://localhost:${port} or run with --${parsed.protocol.slice(0, -1)} (or LINGER_DEV_HTTPS=${parsed.protocol === 'https:' ? '1' : '0'}).`,
        )
      }
    }
  }

  const pepper = devVars.RISC_INDEX_PEPPER?.trim() ?? ''
  if (!pepper) {
    warnings.push(
      'RISC_INDEX_PEPPER is not set in .dev.vars; passkey recovery and RISC revocation will be unavailable. ' +
        'Generate one with: openssl rand -hex 32',
    )
  } else if (pepper.length < MIN_RISC_PEPPER_LENGTH) {
    warnings.push(
      `RISC_INDEX_PEPPER is shorter than ${MIN_RISC_PEPPER_LENGTH} characters; passkey recovery and RISC treat it as unconfigured. ` +
        'Generate one with: openssl rand -hex 32',
    )
  }

  return {
    ok: errors.length === 0,
    origin,
    errors,
    warnings,
  }
}

function localBin(rootDir, name) {
  return resolve(rootDir, 'node_modules/.bin', process.platform === 'win32' ? `${name}.cmd` : name)
}

/**
 * Builds spawn specifications for the local Workflows Worker, Pages Functions, and Vite server.
 */
export function buildProcessSpecs({
  rootDir,
  mode = 'dev',
  protocol = 'http',
  certPath = DEFAULT_CERT_PATH,
  keyPath = DEFAULT_KEY_PATH,
  persistDir = DEFAULT_PERSIST_DIR,
  apiPort = DEFAULT_API_PORT,
  workflowsPort = DEFAULT_WORKFLOWS_PORT,
  appPort = DEFAULT_APP_PORT,
}) {
  const wranglerBin = localBin(rootDir, 'wrangler')
  const viteBin = localBin(rootDir, 'vite')
  const resolvedCert = resolve(rootDir, certPath)
  const resolvedKey = resolve(rootDir, keyPath)

  const workflowsSpec = {
    name: 'workflows',
    command: wranglerBin,
    args: [
      'dev',
      '--config',
      'workers/s3-workflows/wrangler.jsonc',
      '--env-file',
      '.dev.vars',
      '--ip',
      '127.0.0.1',
      '--port',
      String(workflowsPort),
      '--persist-to',
      persistDir,
      '--show-interactive-dev-session=false',
    ],
    cwd: rootDir,
    readyHost: '127.0.0.1',
    readyPort: workflowsPort,
  }

  const pagesArgs = [
    'pages',
    'dev',
    'dist',
    '--ip',
    '127.0.0.1',
    '--port',
    String(mode === 'preview' ? appPort : apiPort),
    '--persist-to',
    persistDir,
    '--show-interactive-dev-session=false',
  ]
  if (mode === 'preview' && protocol === 'https') {
    pagesArgs.push('--local-protocol', 'https', '--https-cert-path', resolvedCert, '--https-key-path', resolvedKey)
  }

  const pagesSpec = {
    name: 'pages',
    command: wranglerBin,
    args: pagesArgs,
    cwd: rootDir,
    readyHost: '127.0.0.1',
    readyPort: mode === 'preview' ? appPort : apiPort,
  }

  if (mode === 'preview') {
    return [workflowsSpec, pagesSpec]
  }

  const viteSpec = {
    name: 'vite',
    command: viteBin,
    args: ['--host', 'localhost', '--port', String(appPort), '--strictPort'],
    cwd: rootDir,
    env: {
      LINGER_DEV_HTTPS: protocol === 'https' ? '1' : '0',
      LINGER_DEV_CERT: certPath,
      LINGER_DEV_KEY: keyPath,
      LINGER_API_TARGET: `http://127.0.0.1:${apiPort}`,
    },
    readyHost: 'localhost',
    readyPort: appPort,
  }

  return [workflowsSpec, pagesSpec, viteSpec]
}

function parseArgs(argv) {
  const opts = {
    help: false,
    check: false,
    reset: false,
    preview: false,
    noMigrate: false,
    cliProtocol: undefined,
  }
  for (const arg of argv) {
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true
        break
      case '--check':
        opts.check = true
        break
      case '--reset':
        opts.reset = true
        break
      case '--preview':
        opts.preview = true
        break
      case '--no-migrate':
        opts.noMigrate = true
        break
      case '--http':
        if (opts.cliProtocol === 'https') throw new Error('Cannot combine --http and --https.')
        opts.cliProtocol = 'http'
        break
      case '--https':
        if (opts.cliProtocol === 'http') throw new Error('Cannot combine --http and --https.')
        opts.cliProtocol = 'https'
        break
      default:
        throw new Error(`Unknown option "${arg}". Run with --help for usage.`)
    }
  }
  return opts
}

function printHelp() {
  console.log(`Usage: node scripts/dev-local.mjs [options]

Options:
  --check       Validate .dev.vars and TLS certificates without starting servers
  --reset       Delete ${DEFAULT_PERSIST_DIR} and re-apply local D1 migrations
  --preview     Serve built dist/ via wrangler pages dev on localhost:${DEFAULT_APP_PORT}
  --http        Force HTTP even if .certs/ certificates exist
  --https       Require HTTPS using ${DEFAULT_CERT_PATH} and ${DEFAULT_KEY_PATH}
  --no-migrate  Skip automatic local D1 migration apply before boot
  -h, --help    Show this help message`)
}

function canConnectTcp(host, port, timeoutMs = 400) {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host, port })
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolvePromise(result)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

async function assertPortsFree(ports) {
  for (const { label, host, port } of ports) {
    if (await canConnectTcp(host, port)) {
      throw new Error(
        `Port ${port} (${label}) is already in use on ${host}. Stop the existing process and try again.`,
      )
    }
  }
}

async function waitForPort(host, port, child, name, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`[${name}] exited before listening on ${host}:${port}.`)
    }
    if (await canConnectTcp(host, port, 300)) return
    await delay(150)
  }
  throw new Error(`[${name}] timed out waiting for ${host}:${port}.`)
}

function pipePrefixed(stream, prefix, target) {
  let buffer = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    buffer += chunk
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      target.write(`[${prefix}] ${line}\n`)
    }
  })
  stream.on('end', () => {
    if (buffer.length > 0) {
      target.write(`[${prefix}] ${buffer}\n`)
      buffer = ''
    }
  })
}

function applyLocalMigrations(rootDir) {
  const wranglerBin = localBin(rootDir, 'wrangler')
  if (!existsSync(wranglerBin)) {
    throw new Error('wrangler binary not found in node_modules/.bin. Run `npm ci` first.')
  }
  console.log('Applying local D1 migrations to AUTH_DB...')
  const result = spawnSync(
    wranglerBin,
    ['d1', 'migrations', 'apply', 'AUTH_DB', '--local', '--persist-to', DEFAULT_PERSIST_DIR, '--force'],
    { cwd: rootDir, stdio: 'inherit' },
  )
  if (result.status !== 0) {
    throw new Error(`D1 migration failed with exit code ${result.status ?? 'unknown'}.`)
  }
}

function loadAndValidate(rootDir, cliProtocol) {
  const devVarsPath = resolve(rootDir, '.dev.vars')
  if (!existsSync(devVarsPath)) {
    throw new Error(
      `Missing .dev.vars at ${devVarsPath}. Copy .dev.vars.example to .dev.vars and fill in your local values.`,
    )
  }

  const certPath = process.env.LINGER_DEV_CERT ?? DEFAULT_CERT_PATH
  const keyPath = process.env.LINGER_DEV_KEY ?? DEFAULT_KEY_PATH
  const protocol = resolveLocalProtocol({
    certExists: existsSync(resolve(rootDir, certPath)),
    keyExists: existsSync(resolve(rootDir, keyPath)),
    envHttps: process.env.LINGER_DEV_HTTPS,
    cliProtocol,
  })

  const devVars = parseDevVars(readFileSync(devVarsPath, 'utf8'))
  const validation = validateDevConfig(devVars, { protocol, port: DEFAULT_APP_PORT })
  return { protocol, certPath, keyPath, validation }
}

function printWarnings(warnings) {
  for (const warning of warnings) {
    console.warn(`Warning: ${warning}`)
  }
}

async function runReset(rootDir) {
  const persistPath = resolve(rootDir, DEFAULT_PERSIST_DIR)
  if (existsSync(persistPath)) {
    console.log(`Removing ${DEFAULT_PERSIST_DIR}...`)
    rmSync(persistPath, { recursive: true, force: true })
  } else {
    console.log(`${DEFAULT_PERSIST_DIR} does not exist; initializing fresh local state.`)
  }
  applyLocalMigrations(rootDir)
  console.log(`
Local server state reset complete.
If passkey tests still fail with "already_registered" or "Unknown credential", also reset browser state for http(s)://localhost:${DEFAULT_APP_PORT}:
  1. DevTools -> Application -> Storage -> Clear site data (clears IndexedDB linger-device-unlock, linger_diary_cache, and localStorage linger_passkey_registered_v1:*).
  2. DevTools -> WebAuthn -> Remove credentials (or toggle the Virtual Authenticator).
`)
}

async function runServers(rootDir, opts) {
  const { protocol, certPath, keyPath, validation } = loadAndValidate(rootDir, opts.cliProtocol)
  printWarnings(validation.warnings)
  if (!validation.ok) {
    for (const error of validation.errors) {
      console.error(`Error: ${error}`)
    }
    process.exit(1)
  }

  const mode = opts.preview ? 'preview' : 'dev'
  if (mode === 'preview') {
    if (!existsSync(resolve(rootDir, 'dist/index.html'))) {
      throw new Error('dist/index.html not found. Run `npm run build` before `npm run preview:local`.')
    }
  } else {
    mkdirSync(resolve(rootDir, 'dist'), { recursive: true })
  }

  const portsToCheck = [
    { label: 'workflows', host: '127.0.0.1', port: DEFAULT_WORKFLOWS_PORT },
    { label: mode === 'preview' ? 'pages preview' : 'pages', host: '127.0.0.1', port: mode === 'preview' ? DEFAULT_APP_PORT : DEFAULT_API_PORT },
    ...(mode === 'dev' ? [{ label: 'vite', host: 'localhost', port: DEFAULT_APP_PORT }] : []),
  ]
  await assertPortsFree(portsToCheck)

  if (!opts.noMigrate) {
    applyLocalMigrations(rootDir)
  }

  const specs = buildProcessSpecs({
    rootDir,
    mode,
    protocol,
    certPath,
    keyPath,
  })

  const children = []
  let shuttingDown = false

  const stopAll = async (signal = 'SIGTERM') => {
    if (shuttingDown) return
    shuttingDown = true
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal)
      }
    }
    await delay(3000)
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
    }
  }

  const onSignal = (sig) => {
    void stopAll(sig).then(() => process.exit(0))
  }
  process.on('SIGINT', () => onSignal('SIGINT'))
  process.on('SIGTERM', () => onSignal('SIGTERM'))

  try {
    for (const spec of specs) {
      if (!existsSync(spec.command)) {
        throw new Error(`Binary not found: ${spec.command}. Run \`npm ci\` first.`)
      }
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      children.push(child)
      pipePrefixed(child.stdout, spec.name, process.stdout)
      pipePrefixed(child.stderr, spec.name, process.stderr)

      child.on('exit', (code, signal) => {
        if (shuttingDown) return
        console.error(`[${spec.name}] exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'}). Stopping all local servers...`)
        void stopAll().then(() => process.exit(code && code !== 0 ? code : 1))
      })

      await waitForPort(spec.readyHost, spec.readyPort, child, spec.name)
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    await stopAll()
    process.exit(1)
  }

  const origin = `${protocol}://localhost:${DEFAULT_APP_PORT}`
  console.log(`
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Linger local ${mode} server is ready:
  Open:                ${origin}
  (Do not open http://127.0.0.1:${DEFAULT_APP_PORT} or http://127.0.0.1:${DEFAULT_API_PORT} — WebAuthn & OAuth require ${origin})
  OAuth redirect URI:  ${origin}/auth/callback
  Passkey debugging:   Chrome DevTools -> WebAuthn -> Enable virtual authenticator ("Supports PRF" checked)
  Android USB testing: adb reverse tcp:${DEFAULT_APP_PORT} tcp:${DEFAULT_APP_PORT} (then open ${origin} on device)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`)
}

async function main() {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const opts = parseArgs(process.argv.slice(2))

  if (opts.help) {
    printHelp()
    return
  }

  if (opts.reset) {
    await runReset(rootDir)
    return
  }

  if (opts.check) {
    const { protocol, validation } = loadAndValidate(rootDir, opts.cliProtocol)
    printWarnings(validation.warnings)
    if (!validation.ok) {
      for (const error of validation.errors) {
        console.error(`Error: ${error}`)
      }
      process.exit(1)
    }
    console.log(`Local config OK: ${protocol}://localhost:${DEFAULT_APP_PORT}`)
    return
  }

  await runServers(rootDir, opts)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
