import type { ReactNode } from 'react'
import { describe, expect, test, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '../../src/i18n'
import { PasskeyGate } from '../../src/components/PasskeyGate'
import { LocalApp } from '../../src/components/LocalApp'
import { createMockDirectoryHandle } from './_helpers/mockDirectoryHandle'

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

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver
}

describe('PasskeyGate local folder entry point', () => {
  const baseProps = {
    busy: false,
    error: null,
    onSetup: vi.fn(),
    setupEmail: null,
    onBeginSetup: vi.fn(),
    onCancelSetup: vi.fn(),
    onUnlock: vi.fn(),
  }

  beforeEach(() => {
    localStorage.clear()
  })

  test('renders local folder button alongside Google login only when supported and not staticPreview', () => {
    const onOpenLocalFolder = vi.fn()
    const { rerender } = render(
      <I18nProvider>
        <PasskeyGate {...baseProps} localFolderSupported={false} onOpenLocalFolder={onOpenLocalFolder} />
      </I18nProvider>,
    )
    expect(screen.queryByRole('button', { name: /local folder/i })).toBeNull()

    rerender(
      <I18nProvider>
        <PasskeyGate {...baseProps} staticPreview localFolderSupported onOpenLocalFolder={onOpenLocalFolder} />
      </I18nProvider>,
    )
    expect(screen.queryByRole('button', { name: /local folder/i })).toBeNull()

    rerender(
      <I18nProvider>
        <PasskeyGate {...baseProps} localFolderSupported onOpenLocalFolder={onOpenLocalFolder} />
      </I18nProvider>,
    )
    const localTab = screen.getByRole('tab', { name: /Local folder/i })
    expect(localTab.getAttribute('aria-selected')).toBe('false')
    fireEvent.click(localTab)
    expect(localTab.getAttribute('aria-selected')).toBe('true')

    const btn = screen.getByRole('button', { name: /Use a local folder/i })
    fireEvent.click(btn)
    // Clicking the welcome button opens the 3-step guide before triggering the OS picker
    expect(onOpenLocalFolder).not.toHaveBeenCalled()
    expect(screen.getByText(/Prepare a dedicated folder/i)).toBeTruthy()
    expect(screen.getByText(/Select the folder and allow access/i)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Choose a folder to open/i }))
    expect(onOpenLocalFolder).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /Back/i }))
    expect(screen.getByRole('button', { name: /Use a local folder/i })).toBeTruthy()
  })

  test('renders remembered folder reopen button with choose-another and forget actions', () => {
    const onOpenLocalFolder = vi.fn()
    const onReopenLocalFolder = vi.fn()
    const onForgetLocalFolder = vi.fn()

    render(
      <I18nProvider>
        <PasskeyGate
          {...baseProps}
          localFolderSupported
          rememberedLocalFolderName="MyOfflineDiary"
          onOpenLocalFolder={onOpenLocalFolder}
          onReopenLocalFolder={onReopenLocalFolder}
          onForgetLocalFolder={onForgetLocalFolder}
        />
      </I18nProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Open “MyOfflineDiary”/i }))
    expect(onReopenLocalFolder).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /Choose another folder/i }))
    expect(onOpenLocalFolder).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /^Unlink folder$/i }))
    expect(onForgetLocalFolder).toHaveBeenCalledTimes(1)
  })
})

describe('LocalApp offline workspace', () => {
  beforeEach(() => {
    localStorage.clear()
    window.location.hash = ''
  })

  test('resets the editor for a different same-named folder and blocks dirty exits', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true }
    HTMLDialogElement.prototype.close = function () { this.open = false }
    const first = createMockDirectoryHandle('Diary', { 'diary-2026-12-16.txt': 'Private entry' })
    const second = createMockDirectoryHandle('Diary', { 'diary-2026-12-16.txt': 'Work entry' })
    window.location.hash = '#2026-12-16'
    const change = vi.fn(async () => {})
    const close = vi.fn(async () => {})
    const workspace = (handle: typeof first.handle, dirty: boolean) => (
      <I18nProvider>
        <LocalApp
          handle={handle}
          theme={{ mode: 'light', effectiveTheme: 'light', setMode: vi.fn(), toggleTheme: vi.fn() }}
          accent={{ accent: 'indigo', setAccent: vi.fn() }}
          font={{ mode: 'sans', setMode: vi.fn(), toggleFont: vi.fn() }}
          fontSizeControl={{ fontSize: 'md', setFontSize: vi.fn() }}
          editorDirty={dirty}
          onEditorDirtyChange={vi.fn()}
          onChangeFolder={change}
          onReconnectFolder={vi.fn(async () => true)}
          onCloseFolder={close}
        />
      </I18nProvider>
    )
    const view = render(workspace(first.handle, false))
    await screen.findByDisplayValue('Private entry', {}, { timeout: 5_000 })
    view.rerender(workspace(second.handle, false))
    expect(screen.queryByDisplayValue('Private entry')).toBeNull()
    await screen.findByDisplayValue('Work entry', {}, { timeout: 5_000 })
    view.rerender(workspace(second.handle, true))
    fireEvent.click(view.container.querySelector('.btn-settings')!)
    fireEvent.click(await screen.findByText('Account', { selector: '.settings-nav-label' }, { timeout: 3000 }))
    const switchFolder = await screen.findByText('Choose another folder', {}, { timeout: 3000 })
    for (const action of [switchFolder, screen.getByText('Close folder'), screen.getByText('Close and unlink folder')]) {
      expect(action.closest('button')?.disabled).toBe(true)
      fireEvent.click(action)
    }
    expect(change).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    view.rerender(workspace(second.handle, false))
    fireEvent.click(switchFolder)
    expect(change).toHaveBeenCalledOnce()
  }, 15_000)

  test('loads folder entries and applies folder settings without making any fetch calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const mock = createMockDirectoryHandle('OfflineJournal', {
      'diary-2026-12-16.txt': 'Hello from local disk!',
      'diary-2026-12-15.md': 'unsupported',
      'settings.json': JSON.stringify({ theme: 'dark', accent: 'sage' }),
    })

    const setThemeMode = vi.fn()
    const setAccent = vi.fn()
    const setFontMode = vi.fn()
    const setFontSize = vi.fn()

    window.location.hash = '#2026-12-16'
    render(
      <I18nProvider>
        <LocalApp
          handle={mock.handle}
          theme={{ mode: 'light', effectiveTheme: 'light', setMode: setThemeMode, toggleTheme: vi.fn() }}
          accent={{ accent: 'indigo', setAccent }}
          font={{ mode: 'sans', setMode: setFontMode, toggleFont: vi.fn() }}
          fontSizeControl={{ fontSize: 'md', setFontSize }}
          editorDirty={false}
          onEditorDirtyChange={vi.fn()}
          onChangeFolder={vi.fn(async () => {})}
          onReconnectFolder={vi.fn(async () => true)}
          onCloseFolder={vi.fn(async () => {})}
        />
      </I18nProvider>,
    )

    await waitFor(() => {
      expect(screen.getByDisplayValue('Hello from local disk!')).toBeTruthy()
    }, { timeout: 3000 })
    expect(screen.getByText('OfflineJournal')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('2026-12-15')
    expect(setThemeMode).toHaveBeenCalledWith('dark')
    expect(setAccent).toHaveBeenCalledWith('sage')
    expect(fetchSpy).not.toHaveBeenCalled()

    fetchSpy.mockRestore()
  })

  test('displays saved entry file path with click-to-copy and hides it on unsaved dates', async () => {
    const writeText = vi.fn(async () => {})
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    try {
      const mock = createMockDirectoryHandle('OfflineJournal', {
        'diary-2026-12-16.txt': 'Saved entry',
      })
      window.location.hash = '#2026-12-16'
      render(
        <I18nProvider>
          <LocalApp
            handle={mock.handle}
            theme={{ mode: 'light', effectiveTheme: 'light', setMode: vi.fn(), toggleTheme: vi.fn() }}
            accent={{ accent: 'indigo', setAccent: vi.fn() }}
            font={{ mode: 'sans', setMode: vi.fn(), toggleFont: vi.fn() }}
            fontSizeControl={{ fontSize: 'md', setFontSize: vi.fn() }}
            editorDirty={false}
            onEditorDirtyChange={vi.fn()}
            onChangeFolder={vi.fn(async () => {})}
            onReconnectFolder={vi.fn(async () => true)}
            onCloseFolder={vi.fn(async () => {})}
          />
        </I18nProvider>,
      )

      await screen.findByDisplayValue('Saved entry', {}, { timeout: 5_000 })
      const pathBtn = await screen.findByRole('button', { name: /Copy file path: OfflineJournal\/diary-2026-12-16\.txt/ })
      expect(pathBtn.textContent).toContain('OfflineJournal/diary-2026-12-16.txt')

      fireEvent.click(pathBtn)
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith('OfflineJournal/diary-2026-12-16.txt')
      })
      expect(await screen.findByText('Copied')).toBeTruthy()

      // Navigate to the next day (unsaved/new) and verify the file path is hidden
      fireEvent.click(screen.getByRole('button', { name: /Next day/i }))
      await waitFor(() => {
        expect(screen.queryByText(/diary-2026-12-17\.txt/)).toBeNull()
      })

      // Write and save on the new date, then verify the file path appears
      const textarea = screen.getByLabelText(/Diary entry for 2026-12-17/) as HTMLTextAreaElement
      fireEvent.change(textarea, { target: { value: 'New day entry' } })
      fireEvent.click(await screen.findByRole('button', { name: /^Save$/i }))
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Copy file path: OfflineJournal\/diary-2026-12-17\.txt/ })).toBeTruthy()
      }, { timeout: 5_000 })
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, 'clipboard', originalClipboard)
      } else {
        Reflect.deleteProperty(navigator, 'clipboard')
      }
    }
  }, 15_000)
})
