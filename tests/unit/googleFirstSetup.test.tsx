import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuth } from '../../src/hooks/useAuth'
import { enableTabSession } from '../../src/lib/tabSession'

const mocks = vi.hoisted(() => ({
  start: vi.fn(), session: vi.fn(), refresh: vi.fn(), register: vi.fn(), login: vi.fn(), vaultId: vi.fn(),
}))
vi.mock('../../src/api/auth', () => ({
  startSignIn: mocks.start, checkSession: mocks.session, refreshGoogleCredentials: mocks.refresh,
  clearPendingGoogleCredential: vi.fn(), revokeSession: vi.fn(),
  hasPendingGoogleCredential: vi.fn().mockReturnValue(false),
  getPendingGoogleCredentialRemainingMs: vi.fn().mockReturnValue(null),
}))
vi.mock('../../src/api/passkeys', () => ({ registerPasskey: mocks.register, loginWithPasskey: mocks.login, addPasskey: vi.fn() }))
vi.mock('../../src/lib/passkeyVault', () => ({ getVaultUserId: mocks.vaultId, clearVaultKey: vi.fn() }))
vi.mock('../../src/lib/tabSession', () => ({ clearTabSession: vi.fn().mockResolvedValue(undefined), enableTabSession: vi.fn().mockResolvedValue(0), restoreTabSession: vi.fn().mockResolvedValue('missing'), saveTabSession: vi.fn() }))

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  mocks.vaultId.mockReturnValue(null)
  mocks.session.mockResolvedValue({ signedIn: false, email: null })
  mocks.refresh.mockResolvedValue(true)
})

afterEach(() => vi.restoreAllMocks())

describe('Google-first registration', () => {
  it('uses the verified Google email for the passkey, then stores the refresh credential', async () => {
    mocks.start.mockResolvedValue({ email: 'person@example.com' })
    mocks.register.mockImplementation(async () => {
      mocks.vaultId.mockReturnValue('new-vault')
      mocks.session.mockResolvedValue({ signedIn: true, userId: 'new-vault', email: 'person@example.com', googleSub: 'sub', googleClientId: 'client' })
      return { userId: 'new-vault' }
    })
    const { result } = renderHook(() => useAuth())
    await waitFor(() => expect(result.current.status).toBe('signedOut'))
    act(() => result.current.beginSetup())
    await waitFor(() => expect(result.current.setupEmail).toBe('person@example.com'))
    await act(async () => result.current.setupPasskey())
    expect(mocks.start).toHaveBeenCalledWith({ setup: true, selectAccount: true, signal: expect.any(AbortSignal) })
    expect(mocks.register).toHaveBeenCalledWith(expect.any(AbortSignal), 'person@example.com', expect.any(Function), false, undefined, undefined)
    expect(mocks.refresh).toHaveBeenCalledWith(true)
    expect(result.current.status).toBe('signedIn')
  })

  it('restores Google authorization after a saved passkey is unlocked', async () => {
    mocks.login.mockImplementation(async () => {
      mocks.vaultId.mockReturnValue('existing-vault')
      return { userId: 'existing-vault' }
    })
    mocks.refresh.mockImplementation(async () => {
      mocks.session.mockResolvedValue({ signedIn: true, userId: 'existing-vault', email: 'person@example.com', googleSub: 'sub' })
      return true
    })
    const { result } = renderHook(() => useAuth())
    await waitFor(() => expect(result.current.status).toBe('signedOut'))
    await act(async () => result.current.unlockPasskey(0, true))
    expect(mocks.login).toHaveBeenCalledWith(expect.any(AbortSignal), true, undefined, undefined)
    expect(mocks.refresh).toHaveBeenCalledWith()
    expect(mocks.start).not.toHaveBeenCalled()
    expect(result.current.status).toBe('signedIn')
    expect(result.current.rememberDeviceRetry).toBeNull()
    mocks.start.mockResolvedValue({ signedIn: true, userId: 'existing-vault', email: 'person@example.com', googleSub: 'sub' })
    await act(async () => { result.current.signIn(); await Promise.resolve() })
    expect(mocks.start).toHaveBeenCalledWith({ selectAccount: false, renew: false })
  })

  it('requests a new credential when unlock cannot restore Google authorization', async () => {
    mocks.login.mockImplementation(async () => {
      mocks.vaultId.mockReturnValue('existing-vault')
      return { userId: 'existing-vault' }
    })
    mocks.refresh.mockResolvedValue(false)
    mocks.start.mockResolvedValue({ signedIn: true, userId: 'existing-vault', email: 'person@example.com', googleSub: 'sub' })
    const { result } = renderHook(() => useAuth())
    await waitFor(() => expect(result.current.status).toBe('signedOut'))
    await act(async () => result.current.unlockPasskey())
    await act(async () => { result.current.signIn(); await Promise.resolve() })
    expect(mocks.start).toHaveBeenCalledWith({ selectAccount: false, renew: true })
  })

  it('finishes signing in and keeps the selected duration available for retry when saving fails', async () => {
    mocks.login.mockImplementation(async () => {
      mocks.vaultId.mockReturnValue('existing-vault')
      return { userId: 'existing-vault' }
    })
    mocks.refresh.mockImplementation(async () => {
      mocks.session.mockResolvedValue({ signedIn: true, userId: 'existing-vault', email: 'person@example.com' })
      return true
    })
    vi.mocked(enableTabSession).mockRejectedValueOnce(new Error('Storage unavailable'))
    const { result } = renderHook(() => useAuth())
    await waitFor(() => expect(result.current.status).toBe('signedOut'))
    await act(async () => result.current.unlockPasskey(7))
    expect(mocks.login).toHaveBeenCalledWith(expect.any(AbortSignal), false, undefined, 7)
    expect(result.current.status).toBe('signedIn')
    expect(result.current.vaultStatus).toBe('unlocked')
    expect(result.current.rememberDeviceRetry).toBe(7)
  })
})
