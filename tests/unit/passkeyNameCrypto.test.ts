import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import { openPasskeyName, sealPasskeyName } from '../../src/lib/passkeyNameCrypto'
import { listPasskeys, renamePasskey } from '../../src/api/passkeys'

describe('passkeyNameCrypto (client-side E2EE passkey labels)', () => {
  afterEach(() => {
    clearVaultKey()
    vi.unstubAllGlobals()
  })

  it('round-trips labels with a v1 envelope bound to userId and credentialId', async () => {
    await unlockVaultWithKey('user-1', crypto.getRandomValues(new Uint8Array(32)))
    const envelope = await sealPasskeyName('user-1', 'cred-1', '  MacBook Pro  ')

    expect(envelope.startsWith('v1.')).toBe(true)
    expect(envelope.length).toBeGreaterThanOrEqual(40)
    expect(envelope).not.toContain('MacBook')
    expect(await openPasskeyName('user-1', 'cred-1', envelope)).toBe('MacBook Pro')
    expect(await openPasskeyName('user-1', 'cred-2', envelope)).toBeUndefined()
    expect(await openPasskeyName('user-2', 'cred-1', envelope)).toBeUndefined()

    const parts = envelope.split('.')
    const flipped = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1)
    expect(await openPasskeyName('user-1', 'cred-1', `${parts[0]}.${parts[1]}.${flipped}`)).toBeUndefined()
  })

  it('cannot decrypt a client-encrypted envelope with a different master key', async () => {
    await unlockVaultWithKey('user-1', crypto.getRandomValues(new Uint8Array(32)))
    const envelope = await sealPasskeyName('user-1', 'cred-1', 'Phone')

    await unlockVaultWithKey('user-1', crypto.getRandomValues(new Uint8Array(32)))
    expect(await openPasskeyName('user-1', 'cred-1', envelope)).toBeUndefined()
  })

  it('sends only nameEnvelope on renamePasskey and decrypts on listPasskeys', async () => {
    await unlockVaultWithKey('user-1', crypto.getRandomValues(new Uint8Array(32)))
    let capturedBody: Record<string, unknown> | undefined
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/credentials/rename')) {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/credentials/list')) {
        return new Response(JSON.stringify({
          credentials: [{ credentialId: 'cred-1', createdAt: 1, nameEnvelope: capturedBody?.nameEnvelope }],
          currentCredentialId: 'cred-1',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    await renamePasskey('user-1', 'cred-1', 'Work Laptop')
    expect(capturedBody?.credentialId).toBe('cred-1')
    expect(capturedBody?.name).toBeUndefined()
    expect(String(capturedBody?.nameEnvelope)).toMatch(/^v1\./)
    expect(JSON.stringify(capturedBody)).not.toContain('Work Laptop')

    const listed = await listPasskeys('user-1')
    expect(listed.credentials).toEqual([{ credentialId: 'cred-1', createdAt: 1, name: 'Work Laptop' }])
  })

  it('pads labels to the same 256-byte bucket to hide exact label length', async () => {
    await unlockVaultWithKey('user-1', crypto.getRandomValues(new Uint8Array(32)))
    const shortEnv = await sealPasskeyName('user-1', 'cred-1', 'A')
    const longerEnv = await sealPasskeyName('user-1', 'cred-1', 'My Primary Work MacBook Pro')
    expect(shortEnv.length).toBe(longerEnv.length)
    expect(await openPasskeyName('user-1', 'cred-1', shortEnv)).toBe('A')
    expect(await openPasskeyName('user-1', 'cred-1', longerEnv)).toBe('My Primary Work MacBook Pro')
  })
})
