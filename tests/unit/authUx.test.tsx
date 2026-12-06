import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '../../src/i18n'
import { PasskeyGate } from '../../src/components/PasskeyGate'
import { LoginScreen } from '../../src/components/LoginScreen'
import { clearVaultKey } from '../../src/lib/passkeyVault'
import { clearTabSession } from '../../src/lib/tabSession'

const turnstile = vi.hoisted(() => ({ automatic: true, callback: undefined as ((token: string) => void) | undefined }))
vi.mock('../../src/components/Turnstile', async () => {
  const { useEffect, useRef } = await import('react')
  return { Turnstile: ({ onToken, resetKey }: { onToken: (token: string) => void; resetKey: number }) => {
    const callback = useRef(onToken)
    callback.current = onToken
    useEffect(() => {
      turnstile.callback = value => callback.current(value)
      if (turnstile.automatic) turnstile.callback('test-token')
      return () => { turnstile.callback = undefined }
    }, [resetKey])
    return null
  } }
})

afterEach(() => { localStorage.clear(); clearTabSession(); clearVaultKey(); vi.useRealTimers(); turnstile.automatic = true; turnstile.callback = undefined })

const RETURNING_HISTORY_KEY = `linger_passkey_registered_v1:${'a'.repeat(64)}`
function seedReturningBrowser() {
  localStorage.setItem(RETURNING_HISTORY_KEY, '1')
}

function gate(props: Partial<Parameters<typeof PasskeyGate>[0]> = {}) {
  const actions = { onSetup: vi.fn(), onBeginSetup: vi.fn(), onCancelSetup: vi.fn(), onUnlock: vi.fn() }
  const rendered = render(<I18nProvider initialLanguage="en"><PasskeyGate busy={false} error={null} setupEmail={null} {...actions} {...props} /></I18nProvider>)
  return { ...actions, ...rendered }
}

describe('authentication guidance', () => {
  it('starts passkey sign-in before Turnstile finishes', async () => {
    turnstile.automatic = false
    const actions = gate()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
    expect(actions.onUnlock).toHaveBeenCalledOnce()
    const pending = actions.onUnlock.mock.calls[0][2] as Promise<string>
    expect(pending).toBeInstanceOf(Promise)
    act(() => turnstile.callback?.('later-token'))
    await expect(pending).resolves.toBe('later-token')
  })
  it('prioritizes Google setup on fresh browsers while keeping passkey sign-in accessible', () => {
    const actions = gate()
    const startButton = screen.getByRole('button', { name: 'Get started with a Google account' })
    const passkeyButton = screen.getByRole('button', { name: 'Sign in with a passkey' })
    expect(startButton.classList.contains('passkey-primary')).toBe(true)
    expect(passkeyButton.classList.contains('passkey-returning-action')).toBe(true)
    expect(Boolean(startButton.compareDocumentPosition(passkeyButton) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(screen.getByText('Already have a passkey?')).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: 'Open my diary automatically next time on this browser' })).toBeNull()
    expect(screen.getByText('Having trouble with your passkey?')).toBeTruthy()

    fireEvent.click(passkeyButton)
    expect(actions.onUnlock).toHaveBeenCalledWith(0, false, 'test-token')
    expect(actions.onBeginSetup).not.toHaveBeenCalled()
    expect(actions.onSetup).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Sign in with a passkey' }).classList.contains('passkey-primary')).toBe(true)

    actions.unmount()
    const setupActions = gate()
    fireEvent.click(screen.getByRole('button', { name: 'Get started with a Google account' }))
    fireEvent.click(screen.getByRole('button', { name: 'Connect Google Drive' }))
    expect(setupActions.onBeginSetup).toHaveBeenCalledWith(false)
  })

  it('prioritizes passkey sign-in on returning browsers without asking for a passkey first', () => {
    seedReturningBrowser()
    const actions = gate()
    const passkeyButton = screen.getByRole('button', { name: 'Sign in with a passkey' })
    const startButton = screen.getByRole('button', { name: 'Get started with a Google account' })
    expect(passkeyButton.classList.contains('passkey-primary')).toBe(true)
    expect(startButton.classList.contains('passkey-secondary')).toBe(true)
    expect(Boolean(passkeyButton.compareDocumentPosition(startButton) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(screen.queryByText('Already have a passkey?')).toBeNull()
    const remember = screen.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' }) as HTMLInputElement
    expect(remember.checked).toBe(false)
    expect(remember.getAttribute('aria-describedby')).toBeNull()
    expect(screen.queryByText(/Do not use on a shared device/)).toBeNull()
    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(screen.getByText('Having trouble with your passkey?')).toBeTruthy()
    fireEvent.click(passkeyButton)
    expect(actions.onUnlock).toHaveBeenCalledWith(0, true, 'test-token')
    expect(actions.onBeginSetup).not.toHaveBeenCalled()
    expect(actions.onSetup).not.toHaveBeenCalled()
  })

  it('promotes passkey sign-in when registration history arrives from another tab', () => {
    gate()
    expect(screen.getByRole('button', { name: 'Get started with a Google account' }).classList.contains('passkey-primary')).toBe(true)
    localStorage.setItem(RETURNING_HISTORY_KEY, '1')
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: RETURNING_HISTORY_KEY, newValue: '1' }))
    })
    expect(screen.getByRole('button', { name: 'Sign in with a passkey' }).classList.contains('passkey-primary')).toBe(true)
  })

  it('lets returning users skip the passkey for 1 or 7 days, defaulting to 7, and says the window does not renew', () => {
    seedReturningBrowser()
    const sevenDays = gate()
    const remember = screen.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' }) as HTMLInputElement
    fireEvent.click(remember)
    expect(remember.getAttribute('aria-describedby')).toBeTruthy()
    expect(screen.getByText(/Do not use on a shared device/)).toBeTruthy()
    expect(screen.getByText(/does not renew by itself/)).toBeTruthy()
    expect(screen.getByText(/^Opens automatically until /)).toBeTruthy()
    expect(screen.getByRole('radiogroup', { name: 'How long to open automatically' })).toBeTruthy()
    expect((screen.getByRole('radio', { name: 'Trust this device (7 days)' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
    expect(sevenDays.onUnlock).toHaveBeenCalledWith(7, true, 'test-token')
    sevenDays.unmount()

    const oneDay = gate()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Just 1 day' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
    expect(oneDay.onUnlock).toHaveBeenCalledWith(1, true, 'test-token')
  })

  it('explains an expired automatic unlock and re-offers the same window', () => {
    seedReturningBrowser()
    const actions = gate({ deviceUnlockExpired: { days: 7 } })
    expect(screen.getByText(/Automatic unlock on this browser \(7 days\) has ended/)).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('radio', { name: 'Trust this device (7 days)' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
    expect(actions.onUnlock).toHaveBeenCalledWith(7, true, 'test-token')
  })

  it('reveals and pre-selects the automatic unlock choice when expiry arrives after mount without passkey history', () => {
    const actions = gate({ deviceUnlockExpired: null })
    expect(screen.queryByRole('checkbox', { name: 'Open my diary automatically next time on this browser' })).toBeNull()
    actions.rerender(
      <I18nProvider initialLanguage="en"><PasskeyGate {...actions} busy={false} error={null} setupEmail={null} deviceUnlockExpired={{ days: 7 }} /></I18nProvider>,
    )
    expect(screen.getByText(/Automatic unlock on this browser \(7 days\) has ended/)).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('radio', { name: 'Trust this device (7 days)' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
    expect(actions.onUnlock).toHaveBeenCalledWith(7, true, 'test-token')
  })

  it('shows a generic expiry notice and defaults to 7 days when a legacy record has no stored days', () => {
    const actions = gate({ deviceUnlockExpired: { days: null } })
    expect(screen.getByText('Automatic unlock on this browser has ended. Verify with your passkey to continue.')).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('radio', { name: 'Trust this device (7 days)' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
    expect(actions.onUnlock).toHaveBeenCalledWith(7, true, 'test-token')
  })

  it('offers explicit alternatives after dismissal and retries with the full browser chooser', () => {
    seedReturningBrowser()
    const actions = gate()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
    const renderGate = (error: string | null, busy = false) => actions.rerender(
      <I18nProvider initialLanguage="en"><PasskeyGate {...actions} busy={busy} error={error} setupEmail={null} /></I18nProvider>,
    )
    renderGate(null, true)
    expect(screen.getAllByText('Waiting for your passkey…')).toHaveLength(1)
    expect((screen.getByRole('button', { name: 'Sign in with a passkey' }) as HTMLButtonElement).disabled).toBe(true)
    renderGate('cancelled')
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Choose how to continue' }))
    expect(actions.onBeginSetup).not.toHaveBeenCalled()
    expect(actions.onSetup).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
    expect(actions.onUnlock).toHaveBeenLastCalledWith(0, false, 'test-token')
    renderGate(null, true)
    expect(screen.getByRole('heading', { name: 'Choose how to continue' })).toBeTruthy()
  })

  it('lets a user who lost all passkeys choose Google directly from the welcome screen', () => {
    const actions = gate()
    fireEvent.click(screen.getByText('Having trouble with your passkey?'))
    expect(screen.getByText('Use a passkey saved on another device')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Set up again with the same Google account' }))
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Connect Google Drive' }))
    expect(actions.onBeginSetup).toHaveBeenCalledOnce()
    expect(actions.onBeginSetup).toHaveBeenCalledWith(true)
    fireEvent.click(screen.getByRole('button', { name: 'Back to sign in' }))
    expect(actions.onCancelSetup).toHaveBeenCalledOnce()
  })

  it('explains the extra verification and does not offer key persistence before registration', () => {
    const actions = gate({ setupEmail: 'person@example.com', error: 'cancelled' })
    fireEvent.click(screen.getByRole('button', { name: 'Get started with a Google account' }))
    expect(screen.getByText(/confirm it once more/)).toBeTruthy()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.getByText('Create a passkey').getAttribute('aria-current')).toBe('step')
    fireEvent.click(screen.getByRole('button', { name: 'Create my first Linger passkey' }))
    expect(actions.onSetup).toHaveBeenCalledWith(0, false, 'test-token')
  })

  it('offers sign-in instead of registration for an email already used in this browser', () => {
    const actions = gate({ error: 'already_registered' })
    expect(screen.getByRole('alert').textContent).toContain('already been used')
    expect(screen.queryByRole('button', { name: 'Create my first Linger passkey' })).toBeNull()
    const passkeyButton = screen.getByRole('button', { name: 'Sign in with a passkey' })
    expect(passkeyButton.classList.contains('passkey-primary')).toBe(true)
    fireEvent.click(passkeyButton)
    expect(actions.onUnlock).toHaveBeenCalledWith(0, false, 'test-token')
    expect(actions.onSetup).not.toHaveBeenCalled()
  })

  it('requires acknowledgement for the selected Google account before creating a replacement passkey', () => {
    const actions = gate({ error: 'cancelled', setupEmail: 'person@example.com' })
    fireEvent.click(screen.getByText('Having trouble with your passkey?'))
    fireEvent.click(screen.getByRole('button', { name: 'Set up again with the same Google account' }))
    const create = screen.getByRole('button', { name: 'Create a new Linger passkey' })
    expect(screen.getByText('person@example.com')).toBeTruthy()
    expect(screen.getByText(/Drafts and settings stored only on a device may be lost/)).toBeTruthy()
    fireEvent.click(create)
    expect(actions.onSetup).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('checkbox', { name: /I understand/ }))
    fireEvent.click(create)
    expect(actions.onSetup).toHaveBeenCalledWith(0, true, 'test-token')
  })

  it('announces Google connection progress separately from passkey verification', () => {
    gate({ busy: true, phase: 'google' })
    expect(screen.getByRole('status').textContent).toBe('Connecting Google Drive…')
  })

  it('localizes provider failures instead of displaying raw errors', async () => {
    render(<I18nProvider initialLanguage="ja"><PasskeyGate busy={false} error="unsupported" setupEmail={null} onSetup={vi.fn()} onBeginSetup={vi.fn()} onCancelSetup={vi.fn()} onUnlock={vi.fn()} /></I18nProvider>)
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('対応')
    })
    expect(screen.getByRole('alert').textContent).not.toContain('This passkey')
  })

  it('explains what a passkey is and why Linger uses it during setup', () => {
    gate()
    fireEvent.click(screen.getByRole('button', { name: 'Get started with a Google account' }))
    fireEvent.click(screen.getByText('What is a passkey?', { selector: 'summary' }))
    expect(screen.getByText('Why does Linger use a passkey?')).toBeTruthy()
  })

  it('retries a connection outage without opening Google authorization', () => {
    const signIn = vi.fn(), retry = vi.fn()
    render(<I18nProvider initialLanguage="en"><LoginScreen onSignIn={signIn} onRetryConnection={retry} googleConnection="unavailable" email="person@example.com" /></I18nProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Retry connection' }))
    expect(retry).toHaveBeenCalledOnce()
    expect(signIn).not.toHaveBeenCalled()
    expect(screen.getByText('person@example.com')).toBeTruthy()
  })


})
