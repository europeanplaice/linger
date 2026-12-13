import { useState, type ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useDemoLanguage } from '../../src/App'
import { createDemoData } from '../../src/data/demoData'
import { DemoApp } from '../../src/components/DemoApp'
import { PasskeyGate } from '../../src/components/PasskeyGate'
import { I18nProvider, preloadLanguage, useI18n } from '../../src/i18n'
import type { AccentColor } from '../../src/hooks/useAccentColor'
import type { ThemeMode } from '../../src/hooks/useTheme'
import type { FontMode } from '../../src/hooks/useFont'
import type { FontSize } from '../../src/hooks/useFontSize'
import { shiftDate, todayYmd } from '../../src/utils/date'
import { clearSeen } from '../../src/utils/serendipitySeen'

vi.mock('motion/react', async importOriginal => ({
  ...await importOriginal<typeof import('motion/react')>(),
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
}))

vi.mock('../../src/fonts/preloadEntryFonts', () => ({
  preloadEntryFonts: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/components/Turnstile', () => ({
  Turnstile: () => null,
}))

function DemoHarness({ onExitDemo }: { onExitDemo: (options?: { startSetup?: boolean }) => void }) {
  const [editorDirty, setEditorDirty] = useState(false)
  const [mode, setMode] = useState<ThemeMode>('light')
  const [accent, setAccent] = useState<AccentColor>('indigo')
  const [fontMode, setFontMode] = useState<FontMode>('serif')
  const [fontSize, setFontSize] = useState<FontSize>('md')

  return (
    <div data-testid="demo-harness" data-dirty={String(editorDirty)}>
      <I18nProvider initialLanguage="en">
        <DemoApp
          theme={{ mode, effectiveTheme: mode === 'dark' ? 'dark' : 'light', setMode, toggleTheme: () => setMode(m => (m === 'dark' ? 'light' : 'dark')) }}
          accent={{ accent, setAccent }}
          font={{ mode: fontMode, setMode: setFontMode, toggleFont: () => setFontMode(m => (m === 'serif' ? 'sans' : 'serif')) }}
          fontSizeControl={{ fontSize, setFontSize }}
          editorDirty={editorDirty}
          onEditorDirtyChange={setEditorDirty}
          onExitDemo={onExitDemo}
        />
      </I18nProvider>
    </div>
  )
}

function LanguageProbe() {
  const { language } = useI18n()
  return <span data-testid="lang-probe">{language}</span>
}

let fetchSpy: ReturnType<typeof vi.fn>

const waitFast = <T,>(fn: () => T | Promise<T>, timeout = 3000) => waitFor(fn, { timeout, interval: 5 })

beforeAll(async () => {
  await Promise.all([
    import('../../src/components/SettingsModal'),
    preloadLanguage('ja'),
  ])
}, 15_000)

beforeEach(() => {
  localStorage.clear()
  window.history.replaceState(null, '', '/')
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
  fetchSpy = vi.fn().mockRejectedValue(new Error('Unexpected network call in demo mode'))
  vi.stubGlobal('fetch', fetchSpy)
})

afterEach(() => {
  cleanup()
  clearSeen()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createDemoData', () => {
  it('generates 11 unique bilingual entries at expected relative offsets and 3 milestones', () => {
    const today = '2026-12-06'
    const enData = createDemoData('en', today)
    const jaData = createDemoData('ja', today)

    expect(enData.entries).toHaveLength(11)
    expect(jaData.entries).toHaveLength(11)
    expect(new Set(enData.entries.map(e => e.date)).size).toBe(11)

    const dates = new Set(enData.entries.map(e => e.date))
    expect(dates.has(today)).toBe(true)
    expect(dates.has(shiftDate(today, -7))).toBe(true)
    expect(dates.has(shiftDate(today, -30))).toBe(true)
    expect(dates.has(shiftDate(today, -180))).toBe(true)
    expect(dates.has('2025-12-06')).toBe(true)
    expect(dates.has('2024-12-06')).toBe(true)

    expect(enData.milestones).toHaveLength(3)
    expect(jaData.milestones).toHaveLength(3)
    expect(enData.milestones.map(m => m.id)).toEqual(['demo-m-1', 'demo-m-2', 'demo-m-3'])
  })

  it('clamps Feb 29 past-year dates safely in non-leap years', () => {
    const leap = createDemoData('en', '2024-02-29')
    const dates = new Set(leap.entries.map(e => e.date))
    expect(leap.entries).toHaveLength(11)
    expect(dates.size).toBe(11)
    expect(dates.has('2023-02-28')).toBe(true)
    expect(dates.has('2022-02-28')).toBe(true)
  })
})

describe('DemoApp', () => {
  it('renders demo banner, today sample entry, calendar dots, and Looking back hint with zero network requests', async () => {
    render(<DemoHarness onExitDemo={vi.fn()} />)

    expect(screen.getByRole('region', { name: 'Demo mode' })).toBeTruthy()
    expect(screen.getByText('Sample diary in memory. Changes disappear on reload or exit.')).toBeTruthy()

    const textbox = await screen.findByRole<HTMLTextAreaElement>('textbox')
    expect(textbox.value).toContain('Poured a cup of coffee by the window')
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull()

    expect(screen.getByRole('button', { name: /Looking back/i })).toBeTruthy()
    expect(screen.getByText(/1 year ago today/)).toBeTruthy()
    expect(document.querySelectorAll('.cal-day.has-entry').length).toBeGreaterThan(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('edits and saves an entry in memory, searches, and resets cleanly', async () => {
    render(<DemoHarness onExitDemo={vi.fn()} />)
    const textbox = await screen.findByRole<HTMLTextAreaElement>('textbox')
    const initialValue = textbox.value

    fireEvent.change(textbox, { target: { value: 'My custom demo memory about river lanterns' } })
    const saveBtn = await screen.findByRole('button', { name: 'Save' })
    fireEvent.click(saveBtn)

    await waitFast(() => {
      expect(screen.getByRole('button', { name: 'Reset' })).toBeTruthy()
      expect(screen.getByText('Saved in demo only')).toBeTruthy()
    })

    // Drive badge must never appear in demo mode
    expect(screen.queryByLabelText('Saved in Google Drive')).toBeNull()

    // Search finds the newly saved entry
    const searchInput = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search entries...' })
    fireEvent.change(searchInput, { target: { value: 'lanterns' } })
    await waitFast(() => {
      expect(screen.getByText('1 result')).toBeTruthy()
      expect(screen.getByRole('button', { name: /My custom demo memory about river lanterns/ })).toBeTruthy()
      expect(document.querySelector('.search-result-capped')).toBeNull()
    }, 2000)

    // Reset restores sample content and clears user changes
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and reset' }))
    const resetTextbox = await screen.findByRole<HTMLTextAreaElement>('textbox', {}, { interval: 5 })
    expect(resetTextbox.value).toBe(initialValue)
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('opens SettingsModal without S3 calls, hides Drive/S3 drilldowns, and updates untouched entries on language switch', async () => {
    const today = todayYmd()
    const yesterday = shiftDate(today, -1)
    render(<DemoHarness onExitDemo={vi.fn()} />)

    const textbox = await screen.findByRole<HTMLTextAreaElement>('textbox', {}, { interval: 5 })
    fireEvent.change(textbox, { target: { value: 'Edited today entry in memory' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }, { interval: 5 }))
    await waitFast(() => {
      expect(screen.getByRole('button', { name: 'Reset' })).toBeTruthy()
      expect(document.querySelector('[data-phase="saved"]')).toBeTruthy()
      expect(screen.getByTestId('demo-harness').dataset.dirty).toBe('false')
    })

    // Navigate to yesterday (untouched sample entry)
    const prevBtn = screen.getByRole('button', { name: 'Previous day' })
    fireEvent.click(prevBtn)
    await waitFast(() => {
      const tb = screen.getByRole<HTMLTextAreaElement>('textbox')
      expect(tb.value).toContain('evening walk along the river')
    })

    // Open Settings -> check Data & Account -> switch language to Japanese
    fireEvent.click(screen.getByRole('button', { name: /Demo mode/i }))
    await screen.findByRole('dialog', undefined, { timeout: 5000, interval: 5 })
    expect(fetchSpy).not.toHaveBeenCalled()

    // Account tab shows demo explanation & actions instead of Google account/passkeys
    fireEvent.click(screen.getByRole('button', { name: /Account/i }))
    expect(screen.getByText(/You are trying Linger without signing in/)).toBeTruthy()

    // Data tab hides Drive & S3 drilldown rows
    fireEvent.click(screen.getByRole('button', { name: /Data & Storage/i }))
    expect(screen.queryByText(/Google Drive storage/)).not.toBeNull()
    expect(screen.queryByRole('button', { name: /S3 backup/i })).toBeNull()

    // Writing & Display -> Holidays is hidden in demo mode; switch UI language to Japanese (without writing to localStorage)
    fireEvent.click(screen.getByRole('button', { name: /Writing & Display/i }))
    expect(screen.queryByRole('button', { name: 'Holidays' })).toBeNull()
    const langTrigger = screen.getByRole('button', { name: 'Language' })
    fireEvent.click(langTrigger)
    fireEvent.click(screen.getByRole('option', { name: 'Japanese', hidden: true }))

    await waitFast(() => {
      expect(screen.getByText('変更は再読み込みやデモ終了で消えます')).toBeTruthy()
    })
    expect(localStorage.getItem('linger_language')).toBeNull()

    // Close settings and verify untouched yesterday entry switched to Japanese
    fireEvent.click(screen.getByRole('button', { name: '設定を閉じる' }))
    await waitFast(() => {
      const tb = screen.getByRole<HTMLTextAreaElement>('textbox')
      expect(tb.value).toContain('川沿いをゆっくり散歩した')
    })

    // Navigate back to today and verify user-edited entry stayed preserved
    fireEvent.click(screen.getByRole('button', { name: '次の日' }))
    await waitFast(() => {
      expect(window.location.hash).toBe(`#${today}`)
      const tb = screen.getByRole<HTMLTextAreaElement>('textbox')
      expect(tb.value).toBe('Edited today entry in memory')
    })
    expect(yesterday).not.toBe(today)
  }, 15_000)

  it('offers manual copy when the clipboard fails and preserves edits on cancellation', async () => {
    const onExitDemo = vi.fn()
    render(<DemoHarness onExitDemo={onExitDemo} />)
    const editor = await screen.findByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(editor, { target: { value: 'unsaved demo edit' } })
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }))
    fireEvent.click(screen.getByRole('button', { name: 'Copy 1 edited entry' }))
    expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Copy 1 edited entry' })).value).toBe('unsaved demo edit')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(editor.value).toBe('unsaved demo edit')
    expect(onExitDemo).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and get started' }))
    expect(onExitDemo).toHaveBeenCalledWith({ startSetup: true })
  })

  it('invokes exit callbacks for Get started and Exit demo', async () => {
    const onExitDemo = vi.fn()
    render(<DemoHarness onExitDemo={onExitDemo} />)
    await screen.findByRole('textbox')
    await waitFast(() => expect(document.querySelector('[data-phase="saved"]')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'Get started' }))
    expect(onExitDemo).toHaveBeenCalledWith({ startSetup: true })

    fireEvent.click(screen.getByRole('button', { name: 'Exit demo' }))
    expect(onExitDemo).toHaveBeenCalledWith()
  })
})

describe('PasskeyGate demo entry', () => {
  it('renders Try without signing in and invokes onTryDemo when clicked', () => {
    const onTryDemo = vi.fn()
    render(
      <I18nProvider initialLanguage="en">
        <PasskeyGate
          busy={false}
          error={null}
          setupEmail={null}
          onSetup={vi.fn()}
          onBeginSetup={vi.fn()}
          onCancelSetup={vi.fn()}
          onUnlock={vi.fn()}
          onTryDemo={onTryDemo}
        />
        <LanguageProbe />
      </I18nProvider>,
    )

    const demoBtn = screen.getByRole('button', { name: 'Try without signing in' })
    fireEvent.click(demoBtn)
    expect(onTryDemo).toHaveBeenCalledOnce()
  })
})

describe('useDemoLanguage', () => {
  function DemoLanguageHarness({ inDemo, landingLanguage }: { inDemo: boolean; landingLanguage: 'en' | 'ja' }) {
    useDemoLanguage(inDemo, landingLanguage)
    return <LanguageProbe />
  }

  it('switches to landingLanguage in demo mode and restores stored language on exit without mutating storage', async () => {
    localStorage.setItem('linger_language', 'ja')
    const { rerender } = render(
      <I18nProvider>
        <DemoLanguageHarness inDemo={false} landingLanguage="en" />
      </I18nProvider>,
    )

    await waitFast(() => expect(screen.getByTestId('lang-probe').textContent).toBe('ja'))

    rerender(
      <I18nProvider>
        <DemoLanguageHarness inDemo={true} landingLanguage="en" />
      </I18nProvider>,
    )
    await waitFast(() => expect(screen.getByTestId('lang-probe').textContent).toBe('en'))
    expect(localStorage.getItem('linger_language')).toBe('ja')

    rerender(
      <I18nProvider>
        <DemoLanguageHarness inDemo={false} landingLanguage="en" />
      </I18nProvider>,
    )
    await waitFast(() => expect(screen.getByTestId('lang-probe').textContent).toBe('ja'))
    expect(localStorage.getItem('linger_language')).toBe('ja')
  })
})
