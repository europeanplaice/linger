import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DeviceUnlockNotice } from '../../src/components/DeviceUnlockNotice'
import { I18nProvider } from '../../src/i18n'
import { readDeviceSession } from '../../src/lib/tabSession'
import type { DeviceSessionStatus } from '../../src/lib/tabSession'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

const state = vi.hoisted(() => ({ session: null as DeviceSessionStatus | null }))

vi.mock('../../src/lib/tabSession', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/lib/tabSession')>()
  return { ...actual, readDeviceSession: vi.fn(async () => state.session) }
})

afterEach(() => {
  state.session = null
  vi.useRealTimers()
  vi.clearAllMocks()
  sessionStorage.clear()
})

function session(expiresIn: number, days: 1 | 7): DeviceSessionStatus {
  return { id: 'grant-id', expiresAt: Date.now() + expiresIn, days, revocationPending: false }
}

function renderNotice() {
  return render(<I18nProvider initialLanguage="en"><DeviceUnlockNotice userId="user-id" /></I18nProvider>)
}

describe('DeviceUnlockNotice', () => {
  it('stays out of the way while a 7-day window is still far from ending', async () => {
    state.session = session(6 * DAY_MS, 7)
    renderNotice()
    await waitFor(() => expect(readDeviceSession).toHaveBeenCalledWith('user-id'))
    expect(screen.queryByText(/Automatic unlock on this browser ends in/)).toBeNull()
  })

  it('warns shortly before a 1-day window ends and can be dismissed', async () => {
    state.session = session(3 * HOUR_MS, 1)
    renderNotice()
    expect(await screen.findByText('Automatic unlock on this browser ends in about 3 hours. After that, Linger asks for your passkey again.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByText(/Automatic unlock on this browser ends in/)).toBeNull()
  })

  it('offers a passkey-verified extension without false errors or nested notice cards', async () => {
    state.session = session(3 * HOUR_MS, 1)
    const { container } = renderNotice()
    fireEvent.click(await screen.findByRole('button', { name: 'Extend now' }))
    expect(screen.getByRole('heading', { name: 'Automatic diary unlock' })).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: 'Open my diary automatically next time on this browser' }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('radio', { name: 'Just 1 day' }) as HTMLInputElement).checked).toBe(true)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(container.querySelector('.device-unlock-notice .passkey-remember-prompt')).toBeNull()
  })

  it('does not render when the session is already expired', async () => {
    state.session = session(-1000, 1)
    renderNotice()
    await waitFor(() => expect(readDeviceSession).toHaveBeenCalledWith('user-id'))
    expect(screen.queryByText(/Automatic unlock on this browser ends in/)).toBeNull()
  })

  it('hides the warning once the session crosses its deadline while mounted', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'))
    state.session = session(5000, 1)
    renderNotice()
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByText('Automatic unlock on this browser ends in about 1 hour. After that, Linger asks for your passkey again.')).toBeTruthy()

    state.session = null
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(screen.queryByText(/Automatic unlock on this browser ends in/)).toBeNull()
  })
})
