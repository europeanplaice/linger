import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test from 'node:test'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const DEPLOY_SCRIPT = resolve(REPO_ROOT, 'scripts/deploy-pages-staging.sh')
const SWAP_SCRIPT = resolve(REPO_ROOT, 'scripts/swap-oauth-client.sh')

test('shell scripts have valid bash syntax', () => {
  execFileSync('bash', ['-n', DEPLOY_SCRIPT])
  execFileSync('bash', ['-n', SWAP_SCRIPT])
})

test('deploy-pages-staging.sh isolates staging wrangler.toml in a temp dir and cleans up on success and failure', () => {
  const workDir = mkdtempSync(resolve(tmpdir(), 'linger-staging-test-'))
  try {
    const captureFile = resolve(workDir, 'capture.json')
    const stubBin = resolve(workDir, 'wrangler-stub.sh')
    writeFileSync(
      stubBin,
      `#!/usr/bin/env bash
set -euo pipefail
node -e '
const fs = require("fs");
const data = {
  cwd: process.cwd(),
  args: process.argv.slice(2),
  wranglerToml: fs.readFileSync("wrangler.toml", "utf8"),
  entries: {
    dist: fs.existsSync("dist"),
    functions: fs.existsSync("functions"),
    src: fs.existsSync("src"),
    node_modules: fs.existsSync("node_modules"),
    packageJson: fs.existsSync("package.json"),
    tsconfigJson: fs.existsSync("tsconfig.json"),
    tsconfigFunctionsJson: fs.existsSync("tsconfig.functions.json"),
  },
};
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify(data));
' stub "$@"
if [[ "\${STUB_EXIT:-0}" != "0" ]]; then
  exit "$STUB_EXIT"
fi
`,
    )
    chmodSync(stubBin, 0o755)

    // Ensure the test works even if `dist/` was not built yet by using a fixture repo
    // when `dist/` is absent, or the real repo when `dist/` is present.
    let targetScript = DEPLOY_SCRIPT
    let expectedRepoRoot = REPO_ROOT
    let originalRootWranglerToml = readFileSync(resolve(REPO_ROOT, 'wrangler.toml'), 'utf8')
    let expectedStagingToml = readFileSync(resolve(REPO_ROOT, 'wrangler.staging.toml'), 'utf8')

    if (!existsSync(resolve(REPO_ROOT, 'dist'))) {
      const fixtureRoot = resolve(workDir, 'fixture-repo')
      mkdirSync(resolve(fixtureRoot, 'scripts'), { recursive: true })
      mkdirSync(resolve(fixtureRoot, 'dist'), { recursive: true })
      mkdirSync(resolve(fixtureRoot, 'functions'), { recursive: true })
      mkdirSync(resolve(fixtureRoot, 'src'), { recursive: true })
      mkdirSync(resolve(fixtureRoot, 'node_modules'), { recursive: true })
      writeFileSync(resolve(fixtureRoot, 'package.json'), '{}')
      writeFileSync(resolve(fixtureRoot, 'tsconfig.json'), '{}')
      writeFileSync(resolve(fixtureRoot, 'tsconfig.functions.json'), '{}')
      copyFileSync(DEPLOY_SCRIPT, resolve(fixtureRoot, 'scripts/deploy-pages-staging.sh'))
      chmodSync(resolve(fixtureRoot, 'scripts/deploy-pages-staging.sh'), 0o755)
      copyFileSync(resolve(REPO_ROOT, 'wrangler.staging.toml'), resolve(fixtureRoot, 'wrangler.staging.toml'))
      copyFileSync(resolve(REPO_ROOT, 'wrangler.toml'), resolve(fixtureRoot, 'wrangler.toml'))
      targetScript = resolve(fixtureRoot, 'scripts/deploy-pages-staging.sh')
      expectedRepoRoot = fixtureRoot
    }

    execFileSync('bash', [targetScript], {
      env: {
        ...process.env,
        WRANGLER_BIN: stubBin,
        CAPTURE_FILE: captureFile,
      },
    })

    const captured = JSON.parse(readFileSync(captureFile, 'utf8'))
    assert.notEqual(captured.cwd, expectedRepoRoot)
    assert.equal(existsSync(captured.cwd), false, 'temporary staging directory must be removed after exit 0')
    assert.equal(captured.wranglerToml, expectedStagingToml)
    assert.match(captured.wranglerToml, /linger-auth-staging/)
    assert.match(captured.wranglerToml, /linger-s3-workflows-staging/)
    assert.doesNotMatch(captured.wranglerToml, /linger-auth-production/)
    assert.deepEqual(captured.entries, {
      dist: true,
      functions: true,
      src: true,
      node_modules: true,
      packageJson: true,
      tsconfigJson: true,
      tsconfigFunctionsJson: true,
    })
    assert.deepEqual(captured.args.slice(0, 5), [
      'pages',
      'deploy',
      'dist',
      '--project-name=linger-staging',
      '--branch=staging',
    ])
    assert.equal(readFileSync(resolve(REPO_ROOT, 'wrangler.toml'), 'utf8'), originalRootWranglerToml)

    // Verify temp directory cleanup also runs on non-zero wrangler exit
    rmSync(captureFile, { force: true })
    assert.throws(() => {
      execFileSync('bash', [targetScript], {
        env: {
          ...process.env,
          WRANGLER_BIN: stubBin,
          CAPTURE_FILE: captureFile,
          STUB_EXIT: '1',
        },
      })
    })
    const failedCapture = JSON.parse(readFileSync(captureFile, 'utf8'))
    assert.equal(existsSync(failedCapture.cwd), false, 'temporary staging directory must be removed after exit 1')
    assert.equal(lstatSync(resolve(REPO_ROOT, 'wrangler.toml')).isFile(), true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('deploy-pages-staging.sh fails cleanly when dist directory is missing', () => {
  const fixtureRoot = mkdtempSync(resolve(tmpdir(), 'linger-missing-dist-'))
  try {
    mkdirSync(resolve(fixtureRoot, 'scripts'), { recursive: true })
    copyFileSync(DEPLOY_SCRIPT, resolve(fixtureRoot, 'scripts/deploy-pages-staging.sh'))
    chmodSync(resolve(fixtureRoot, 'scripts/deploy-pages-staging.sh'), 0o755)
    copyFileSync(resolve(REPO_ROOT, 'wrangler.staging.toml'), resolve(fixtureRoot, 'wrangler.staging.toml'))

    assert.throws(
      () => execFileSync('bash', [resolve(fixtureRoot, 'scripts/deploy-pages-staging.sh')], { stdio: 'pipe' }),
      /Build output directory missing/,
    )
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})
