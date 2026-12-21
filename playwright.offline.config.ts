import { defineConfig } from '@playwright/test'

// The dev server disables service workers. Exercise the built app in Chromium.
export default defineConfig({
  testDir: './tests',
  testMatch: ['**/localFonts.e2e.ts', '**/silentUpdate.e2e.ts'],
  use: { baseURL: 'http://127.0.0.1:4197', locale: 'ja-JP' },
  webServer: {
    command: 'python3 -m http.server 4197 --bind 127.0.0.1 --directory dist',
    stderr: 'ignore',
    url: 'http://127.0.0.1:4197',
  },
})
