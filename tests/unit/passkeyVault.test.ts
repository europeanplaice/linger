import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearVaultKey,
  createWrappedMasterKey,
  decryptVaultValue,
  deriveServerMetadataKey,
  encryptVaultValue,
  getVaultKey,
  parseWrappedMasterKey,
  serializeWrappedMasterKey,
  setVaultKeyHeader,
  unlockVaultWithKey,
  unlockWrappedMasterKey,
  wrapExistingMasterKey,
} from '../../src/lib/passkeyVault'
import { decryptLocalData, encryptLocalData } from '../../src/lib/localDataCrypto'

const prf = new Uint8Array(32).fill(0x31)

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  clearVaultKey()
})

afterEach(() => {
  clearVaultKey()
  vi.unstubAllGlobals()
})

describe('passkey vault crypto', () => {
  it('wraps one master key with multiple passkeys and unlocks the same data key', async () => {
    const firstWrapper = await createWrappedMasterKey(prf, 'user-a', 'credential-a')
    const originalKey = getVaultKey('user-a')
    expect(originalKey).not.toBeNull()
    const secondPrf = new Uint8Array(32).fill(0x72)
    const secondWrapper = await wrapExistingMasterKey(secondPrf, 'user-a', 'credential-b', originalKey!)
    originalKey!.fill(0)

    clearVaultKey()
    await unlockWrappedMasterKey(secondPrf, 'user-a', secondWrapper)
    const encrypted = await encryptVaultValue('user-a', 'google-profile', { marker: 'encrypted' })
    clearVaultKey()
    await unlockWrappedMasterKey(prf, 'user-a', firstWrapper)
    await expect(decryptVaultValue('user-a', 'google-profile', encrypted)).resolves.toEqual({ marker: 'encrypted' })
  })

  it('rejects a wrong PRF output and leaves no key unlocked', async () => {
    const wrapper = await createWrappedMasterKey(prf, 'user-a', 'credential-a')
    clearVaultKey()
    await expect(unlockWrappedMasterKey(new Uint8Array(32).fill(0x33), 'user-a', wrapper)).rejects.toThrow(/could not unlock/)
    expect(getVaultKey()).toBeNull()
  })

  it('authenticates the user and record type as AAD and detects ciphertext tampering', async () => {
    const wrapperA = await createWrappedMasterKey(prf, 'user-a', 'credential-a')
    const encrypted = await encryptVaultValue('user-a', 'google-profile', { marker: 'value' })
    await createWrappedMasterKey(new Uint8Array(32).fill(0x42), 'user-b', 'credential-b')
    const encryptedForOtherUser = await encryptVaultValue('user-b', 'google-profile', { marker: 'other' })
    clearVaultKey()
    await unlockWrappedMasterKey(prf, 'user-a', wrapperA)
    await expect(decryptVaultValue('user-a', 'google-profile', encryptedForOtherUser)).rejects.toThrow(/verified/)
    await expect(decryptVaultValue('user-a', 'drive-folder', encrypted)).rejects.toThrow(/verified/)
    const tampered = { ...encrypted, ciphertext: encrypted.ciphertext.slice(0, -4) + 'AAAA' }
    await expect(decryptVaultValue('user-a', 'google-profile', tampered)).rejects.toThrow(/verified/)
  })

  it('keeps raw key material in memory and clears it on lock', async () => {
    await createWrappedMasterKey(prf, 'user-a', 'credential-a')
    const firstCopy = getVaultKey('user-a')
    expect(firstCopy).toHaveLength(32)
    firstCopy!.fill(0)
    expect(getVaultKey('user-a')).toHaveLength(32)

    const headers = new Headers()
    setVaultKeyHeader(headers)
    expect(headers.get('X-Linger-Vault-Key')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(headers.get('X-Linger-Vault-User')).toBe('user-a')
    clearVaultKey()
    expect(getVaultKey()).toBeNull()
    setVaultKeyHeader(headers)
    expect(headers.has('X-Linger-Vault-Key')).toBe(false)
    expect(headers.has('X-Linger-Vault-User')).toBe(false)
  })

  it('serializes the server wrapper as IV followed by AES-GCM ciphertext', async () => {
    const wrapped = await createWrappedMasterKey(prf, 'user-a', 'credential-a')
    const payload = serializeWrappedMasterKey(wrapped)
    const raw = Uint8Array.from(atob(payload.wrappedMasterKey), character => character.charCodeAt(0))
    expect(raw).toHaveLength(12 + 48)
    expect(payload.prfSalt).toBe(wrapped.hkdfSalt)
    clearVaultKey()
    await unlockWrappedMasterKey(prf, 'user-a', parseWrappedMasterKey(payload, 'credential-a'))
    expect(getVaultKey('user-a')).toHaveLength(32)
  })

  it('derives a domain-separated server metadata key that cannot decrypt local data', async () => {
    await createWrappedMasterKey(prf, 'user-a', 'credential-a')
    const masterKey = getVaultKey('user-a')!
    const serverKey = await deriveServerMetadataKey(masterKey)
    const headers = new Headers()
    setVaultKeyHeader(headers, 'user-a')
    const headerKey = headers.get('X-Linger-Vault-Key')!
    const expectedHeader = btoa(String.fromCharCode(...serverKey)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const masterHeader = btoa(String.fromCharCode(...masterKey)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    expect(headerKey).toBe(expectedHeader)
    expect(headerKey).not.toBe(masterHeader)

    const localEncrypted = await encryptLocalData('user-a', 'draft', '2026-01-01', { content: 'secret' })
    clearVaultKey()
    // Unlocking with the server-sent key must not decrypt browser-local data.
    const { unlockVaultWithKey } = await import('../../src/lib/passkeyVault')
    await unlockVaultWithKey('user-a', serverKey)
    await expect(decryptLocalData('user-a', 'draft', '2026-01-01', localEncrypted)).rejects.toThrow()
    masterKey.fill(0)
    serverKey.fill(0)
  })

  it('unlockVaultWithKey rejects invalid key material and derives the server key before resolving', async () => {
    await expect(unlockVaultWithKey('user-a', new Uint8Array(31))).rejects.toThrow('Invalid recovery key')
    const rawKey = crypto.getRandomValues(new Uint8Array(32))
    await unlockVaultWithKey('user-a', rawKey)
    const headers = new Headers()
    setVaultKeyHeader(headers, 'user-a')
    const headerKey = headers.get('X-Linger-Vault-Key')!
    const expected = btoa(String.fromCharCode(...await deriveServerMetadataKey(rawKey))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const rawEncoded = btoa(String.fromCharCode(...rawKey)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    expect(headerKey).toBe(expected)
    expect(headerKey).not.toBe(rawEncoded)
    rawKey.fill(0)
  })

})
