import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { LoginScreen } from '../../src/components/LoginScreen'
import { SettingsModal } from '../../src/components/SettingsModal'
import { I18nProvider } from '../../src/i18n'

vi.mock('../../src/api/s3Settings', () => ({
  loadS3Settings: vi.fn().mockResolvedValue(null),
  saveS3Settings: vi.fn(),
  testS3Settings: vi.fn(),
  precheckS3Settings: vi.fn(),
  retryS3Backfill: vi.fn(),
  resyncS3Backfill: vi.fn(),
  listS3RestoreCandidates: vi.fn().mockResolvedValue([]),
  restoreS3Entry: vi.fn(),
}))

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
})

describe('footer links', () => {
  it('opens each login footer link in a protected new tab', () => {
    const { container, unmount } = render(
      <I18nProvider initialLanguage="en"><LoginScreen onSignIn={() => {}} /></I18nProvider>,
    )
    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('.login-footer a'))
    expect(links.map(link => link.getAttribute('href'))).toEqual(['/home', '/blog/', '/privacy', '/terms-of-service'])
    for (const link of links) {
      expect(link.target).toBe('_blank')
      expect(link.rel.split(' ')).toEqual(expect.arrayContaining(['noopener', 'noreferrer']))
    }
    unmount()
  })

  it('includes a protected Blog link in Settings About legal links', () => {
    const noop = () => {}
    const { container, unmount } = render(
      <I18nProvider initialLanguage="en">
        <SettingsModal
          autoSave={false}
          onAutoSaveToggle={noop}
          themeMode="system"
          onThemeModeChange={noop}
          accentColor="indigo"
          onAccentChange={noop}
          fontMode="sans"
          onFontChange={noop}
          fontSize="md"
          onFontSizeChange={noop}
          holidayCountry="off"
          onHolidayCountryChange={noop}
          dates={[]}
          onExport={async () => ({ entries: [], missing: [], failed: [] })}
          onImport={async () => ({ imported: [], skipped: [], failed: [] })}
          onClose={noop}
          onSignOut={noop}
          s3BackfillProgress={null}
          s3LastSyncError={null}
          s3LastSyncErrorAt={null}
          s3BackfillActive={false}
          onS3StartBackfill={noop}
        />
      </I18nProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /About/ }))
    const blogLink = container.querySelector<HTMLAnchorElement>('.settings-legal a[href="/blog/"]')
    expect(blogLink).not.toBeNull()
    expect(blogLink?.textContent).toBe('Blog')
    expect(blogLink?.target).toBe('_blank')
    expect(blogLink?.rel.split(' ')).toEqual(expect.arrayContaining(['noopener', 'noreferrer']))
    unmount()
  })

  it.each([
    ['Private Daily Diary in Google Drive', readFileSync('public/home.html', 'utf8'), ['/', '/blog/', '/privacy', '/terms-of-service']],
    ['Privacy Policy', readFileSync('public/privacy.html', 'utf8'), ['/home', '/blog/', '/']],
    ['Terms of Service', readFileSync('public/terms-of-service.html', 'utf8'), ['/home', '/blog/', '/']],
    ['Bring your own S3 bucket', readFileSync('public/self-hosted-s3.html', 'utf8'), ['/home', '/blog/', '/']],
  ] as const)('contains heading %s and navigation links', (heading, html, destinations) => {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(doc.querySelector('h1')?.textContent).toBe(heading)
    for (const destination of destinations) {
      expect(doc.querySelector(`a[href="${destination}"]`)).not.toBeNull()
    }
  })
})
