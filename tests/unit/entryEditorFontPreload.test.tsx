import { act, cleanup, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EntryEditor } from '../../src/components/EntryEditor'
import { I18nProvider } from '../../src/i18n'
import { preloadEntryFonts } from '../../src/fonts/preloadEntryFonts'
import { deferred } from '../helpers/deferred'

vi.mock('../../src/fonts/preloadEntryFonts', () => ({
  preloadEntryFonts: vi.fn(),
}))
vi.mock('../../src/api/s3Settings', () => ({
  getS3EntryStatus: vi.fn(),
  hasSyncedS3EntryStatus: vi.fn(() => false),
  retryS3EntrySync: vi.fn(),
}))

const noop = () => {}

function editor(date: string, overrides?: Partial<ComponentProps<typeof EntryEditor>>) {
  return (
    <I18nProvider initialLanguage="en">
      <EntryEditor
        date={date}
        getContent={async () => ({
          entry: { date, content: `content of ${date}` },
          meta: { id: `file-${date}`, name: `diary-${date}.md`, version: '1' },
        })}
        onSave={vi.fn()} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
        autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
        pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
        reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
        onExpired={noop} s3BackupEnabled={false}
        {...overrides}
      />
    </I18nProvider>
  )
}

const textbox = () => screen.queryByRole('textbox') as HTMLTextAreaElement | null
const findTextbox = () => screen.findByRole('textbox', undefined, { timeout: 2_000 })

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('EntryEditor font preloading', () => {
  it('keeps the skeleton until the loaded entry’s fonts are ready', async () => {
    const fonts = deferred<void>()
    vi.mocked(preloadEntryFonts).mockReturnValueOnce(fonts.promise)

    await act(async () => { render(editor('2026-05-01')) })

    expect(preloadEntryFonts).toHaveBeenCalledWith('content of 2026-05-01', expect.any(String), undefined, undefined)
    expect(textbox()).toBeNull()

    await act(async () => { fonts.resolve() })
    expect(await findTextbox()).toHaveProperty('value', 'content of 2026-05-01')
  })

  it('ignores a stale font preload after the date changes', async () => {
    const firstFonts = deferred<void>()
    const secondFonts = deferred<void>()
    vi.mocked(preloadEntryFonts)
      .mockReturnValueOnce(firstFonts.promise)
      .mockReturnValueOnce(secondFonts.promise)

    const { rerender } = await act(async () => render(editor('2026-05-01')))
    await act(async () => { rerender(editor('2026-05-02')) })
    expect(preloadEntryFonts).toHaveBeenLastCalledWith('content of 2026-05-02', expect.any(String), undefined, undefined)

    await act(async () => { firstFonts.resolve() })
    // Longer than the skeleton exit animation: the stale resolve must not end loading.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 500)) })
    expect(textbox()).toBeNull()

    await act(async () => { secondFonts.resolve() })
    expect(await findTextbox()).toHaveProperty('value', 'content of 2026-05-02')
  })

  it('does not hold the startup preview while fonts load', async () => {
    vi.mocked(preloadEntryFonts).mockReturnValue(new Promise<void>(() => {}))
    const onStartupEntryLoaded = vi.fn()

    await act(async () => {
      render(editor('2026-05-01', { startupCachedContent: 'content of 2026-05-01', onStartupEntryLoaded }))
    })

    expect(preloadEntryFonts).toHaveBeenCalled()
    expect(onStartupEntryLoaded).toHaveBeenCalledTimes(1)
    expect(await findTextbox()).toHaveProperty('value', 'content of 2026-05-01')
  })
})
