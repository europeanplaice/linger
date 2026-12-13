import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'

import { PRIVACY_WORKER_TEST_FILES } from './vitest.privacy.config.ts'

const root = import.meta.dirname

const poolOptions = {
  wrangler: { configPath: resolve(root, 'wrangler.jsonc') },
  miniflare: { bindings: { TEST_AUTH_MIGRATIONS: await readD1Migrations(resolve(root, '../../migrations/auth')) } },
}

export default defineConfig({
  root,
  plugins: [cloudflareTest(poolOptions)],
  test: {
    include: ['test/**/*.test.ts'],
    exclude: process.env.SKIP_PRIVACY_TESTS === '1' ? PRIVACY_WORKER_TEST_FILES : [],
    setupFiles: ['test/setup.ts'],
  },
})
