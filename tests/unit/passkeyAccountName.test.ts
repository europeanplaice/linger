import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkSession } from '../../src/api/auth'
import { hasRegisteredPasskey } from '../../src/lib/passkeyRegistrationHistory'

vi.mock('../../src/lib/oauthCredentials', () => ({
  getAccessToken: () => 'access', getIdToken: () => 'id',
  clearOAuthCredentials: vi.fn(), setOAuthCredentials: vi.fn(),
}))
vi.mock('../../src/lib/passkeyVault', () => ({
  getVaultUserId: () => 'user-123', setVaultKeyHeader: vi.fn(), clearVaultKey: vi.fn(),
}))

beforeEach(() => { localStorage.clear(); vi.stubGlobal('crypto', webcrypto) })
afterEach(() => { localStorage.clear(); vi.unstubAllGlobals() })

describe('passkey account name', () => {
  it('signals the verified email for the unlocked passkey account using server rpId', async () => {
    const signalCurrentUserDetails = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('PublicKeyCredential', { signalCurrentUserDetails })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      signedIn: true, userId: 'user-123', email: 'person@example.com', googleSub: 'sub', rpId: 'linger.example.com',
    }))))

    expect((await checkSession()).signedIn).toBe(true)
    expect(await hasRegisteredPasskey('person@example.com')).toBe(true)
    expect(signalCurrentUserDetails).toHaveBeenCalledWith({
      rpId: 'linger.example.com', userId: 'dXNlci0xMjM', name: 'person@example.com', displayName: 'person@example.com',
    })
  })

  it('skips signalCurrentUserDetails when the server does not return rpId', async () => {
    const signalCurrentUserDetails = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('PublicKeyCredential', { signalCurrentUserDetails })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      signedIn: true, userId: 'user-123', email: 'person@example.com', googleSub: 'sub',
    }))))

    expect((await checkSession()).signedIn).toBe(true)
    expect(signalCurrentUserDetails).not.toHaveBeenCalled()
  })

  it('does not remember an email from a signed-out session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ signedIn: false, email: 'person@example.com' })))
    expect((await checkSession()).signedIn).toBe(false)
    expect(await hasRegisteredPasskey('person@example.com')).toBe(false)
  })

  it('keeps login working when the provider rejects the optional update', async () => {
    vi.stubGlobal('PublicKeyCredential', { signalCurrentUserDetails: () => { throw new Error('unsupported') } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      signedIn: true, userId: 'user-123', email: 'person@example.com', rpId: 'linger.example.com',
    }))))
    expect((await checkSession()).signedIn).toBe(true)
  })
})
