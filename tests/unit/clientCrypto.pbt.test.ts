import { createHash } from 'node:crypto'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  accountIdentity,
  authEventAccountToken,
  matchesAuthEventAccount,
  setActiveAccount,
} from '../../src/lib/accountSession'
import { diaryCrypto } from '../../src/lib/diaryCrypto'
import { handoffCipher, handoffKeys, isHandoffPoint } from '../../src/lib/handoffCrypto'
import {
  decryptLocalData,
  encryptLocalData,
  localDataLookupKey,
} from '../../src/lib/localDataCrypto'
import {
  clearVaultKey,
  createWrappedMasterKey,
  decryptVaultValue,
  deriveServerMetadataKey,
  encryptVaultValue,
  getVaultKey,
  parseWrappedMasterKey,
  serializeWrappedMasterKey,
  unlockVaultWithKey,
  unlockWrappedMasterKey,
} from '../../src/lib/passkeyVault'
import { pbtParams, validYmdArb, vaultKeyBytesArb } from './_helpers/pbt'

const nonEmptyIdArb = fc.string({ minLength: 1, maxLength: 36 })
const jsonSafeArb = fc.jsonValue().map(v => JSON.parse(JSON.stringify(v)))

afterEach(() => {
  clearVaultKey()
  setActiveAccount(null)
})

describe('clientCrypto, handoffCrypto, passkeyVault, and accountSession property tests', () => {
  it('diaryCrypto seal/open round-trips JSON values, enforces context AAD, and produces deterministic entryKeys', async () => {
    await fc.assert(
      fc.asyncProperty(
        vaultKeyBytesArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        validYmdArb,
        validYmdArb,
        jsonSafeArb,
        async (keyBytes, userId, ctxA, ctxB, dateA, dateB, value) => {
          setActiveAccount(`sub:${userId}`, false)
          await unlockVaultWithKey(userId, keyBytes)
          const crypto = diaryCrypto()

          const key1 = await crypto.entryKey(dateA)
          const key2 = await crypto.entryKey(dateA)
          expect(key1).toBe(key2)
          expect(key1).toMatch(/^[A-Za-z0-9_-]{43}$/)
          if (dateA !== dateB) {
            expect(await crypto.entryKey(dateB)).not.toBe(key1)
          }

          const sealed = await crypto.seal(ctxA, value)
          expect(await crypto.open(ctxA, sealed)).toEqual(value)

          if (ctxA !== ctxB) {
            await expect(crypto.open(ctxB, sealed)).rejects.toThrow()
          }

          // Tamper ciphertext segment
          const parts = sealed.split('.')
          const body = parts[2]
          const flipped = (body[0] === 'A' ? 'B' : 'A') + body.slice(1)
          await expect(crypto.open(ctxA, `${parts[0]}.${parts[1]}.${flipped}`)).rejects.toThrow()
        },
      ),
      pbtParams(30),
    )
  })

  it('diaryCrypto aborts when vault revision or active account changes mid-operation', async () => {
    await fc.assert(
      fc.asyncProperty(vaultKeyBytesArb, nonEmptyIdArb, async (keyBytes, userId) => {
        setActiveAccount(`sub:${userId}`, false)
        await unlockVaultWithKey(userId, keyBytes)
        const crypto = diaryCrypto()
        const sealed = await crypto.seal('ctx', { ok: true })

        setActiveAccount(`sub:${userId}-other`, false)
        await expect(crypto.open('ctx', sealed)).rejects.toThrow()
        expect(() => crypto.assertCurrent()).toThrow()
      }),
      pbtParams(15),
    )
  })

  it('diaryCrypto caches derived HKDF keys per user and vault revision', async () => {
    const userId = `cache-user-${crypto.randomUUID()}`
    setActiveAccount(`sub:${userId}`, false)
    await unlockVaultWithKey(userId, new Uint8Array(32).fill(7))
    const deriveSpy = vi.spyOn(crypto.subtle, 'deriveKey')
    const first = diaryCrypto()
    const keyA = await first.entryKey('2026-07-01')
    const sealed = await first.seal('ctx', { v: 1 })
    const callsAfterFirst = deriveSpy.mock.calls.length
    expect(callsAfterFirst).toBe(2)

    const second = diaryCrypto()
    expect(await second.entryKey('2026-07-02')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await second.open('ctx', sealed)).toEqual({ v: 1 })
    expect(await second.seal('ctx', { v: 2 })).toMatch(/^v1\./)
    expect(deriveSpy.mock.calls.length).toBe(callsAfterFirst)

    // Re-unlocking bumps vault revision and forces fresh key derivation.
    await unlockVaultWithKey(userId, new Uint8Array(32).fill(9))
    const third = diaryCrypto()
    expect(await third.entryKey('2026-07-01')).not.toBe(keyA)
    expect(deriveSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst)
    deriveSpy.mockRestore()
  })

  it('localDataCrypto encryptLocalData/decryptLocalData round-trips and enforces identity AAD & lookup domain separation', async () => {
    await fc.assert(
      fc.asyncProperty(
        vaultKeyBytesArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        jsonSafeArb,
        async (keyBytes, userId, kindA, kindB, idA, idB, value) => {
          await unlockVaultWithKey(userId, keyBytes)

          const lookupA = await localDataLookupKey(userId, kindA, idA)
          expect(await localDataLookupKey(userId, kindA, idA)).toBe(lookupA)
          expect(lookupA).toMatch(/^[A-Za-z0-9_-]{43}$/)
          if (kindA !== kindB || idA !== idB) {
            expect(await localDataLookupKey(userId, kindB, idB)).not.toBe(lookupA)
          }

          const envelope = await encryptLocalData(userId, kindA, idA, value)
          expect(await decryptLocalData(userId, kindA, idA, envelope)).toEqual(value)

          if (kindA !== kindB) {
            await expect(decryptLocalData(userId, kindB, idA, envelope)).rejects.toThrow()
          }
          if (idA !== idB) {
            await expect(decryptLocalData(userId, kindA, idB, envelope)).rejects.toThrow()
          }
        },
      ),
      pbtParams(30),
    )
  })

  it('handoffCrypto performs authenticated ECDH P-256 key exchange and binds to requestId/userId', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 1, maxLength: 64 }),
        fc.uuid(),
        fc.uuid(),
        nonEmptyIdArb,
        nonEmptyIdArb,
        async (payload, reqA, reqB, userA, userB) => {
          const sender = await handoffKeys()
          const receiver = await handoffKeys()
          expect(isHandoffPoint(sender.publicKey)).toBe(true)
          expect(isHandoffPoint(receiver.publicKey)).toBe(true)

          const senderCipher = await handoffCipher(sender.privateKey, receiver.publicKey, reqA, userA)
          const receiverCipher = await handoffCipher(receiver.privateKey, sender.publicKey, reqA, userA)

          const { iv, ciphertext } = await senderCipher.encrypt(new Uint8Array(payload))
          const decrypted = await receiverCipher.decrypt(iv, ciphertext)
          expect(decrypted).toEqual(payload)

          if (reqA !== reqB) {
            const wrongReqCipher = await handoffCipher(receiver.privateKey, sender.publicKey, reqB, userA)
            await expect(wrongReqCipher.decrypt(iv, ciphertext)).rejects.toThrow()
          }
          if (userA !== userB) {
            const wrongUserCipher = await handoffCipher(receiver.privateKey, sender.publicKey, reqA, userB)
            await expect(wrongUserCipher.decrypt(iv, ciphertext)).rejects.toThrow()
          }
        },
      ),
      pbtParams(20),
    )
  })

  it('passkeyVault wraps/unwraps master keys, round-trips serialized payloads, and seals metadata', async () => {
    await fc.assert(
      fc.asyncProperty(
        vaultKeyBytesArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        jsonSafeArb,
        async (prfOutput, userId, credA, credB, recordType, value) => {
          const wrapped = await createWrappedMasterKey(prfOutput, userId, credA)
          const createdKey = getVaultKey(userId)
          expect(createdKey).not.toBeNull()
          expect(createdKey!.length).toBe(32)

          const payload = serializeWrappedMasterKey(wrapped)
          const reparsed = parseWrappedMasterKey(payload, credA)
          expect(reparsed).toEqual(wrapped)

          clearVaultKey()
          await unlockWrappedMasterKey(prfOutput, userId, reparsed)
          expect(getVaultKey(userId)).toEqual(createdKey)

          if (credA !== credB) {
            await expect(unlockWrappedMasterKey(prfOutput, userId, { ...reparsed, credentialId: credB })).rejects.toThrow()
          }

          const sealedMeta = await encryptVaultValue(userId, recordType, value)
          expect(await decryptVaultValue(userId, recordType, sealedMeta)).toEqual(value)
          expect(await deriveServerMetadataKey(createdKey!)).toEqual(await deriveServerMetadataKey(createdKey!))
        },
      ),
      pbtParams(15),
    )
  })

  it('accountSession SHA-256 authEventAccountToken matches WebCrypto/Node SHA-256 for arbitrary strings', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 120 }), fc.string({ maxLength: 120 }), (acctA, acctB) => {
        const expectedHex = createHash('sha256').update(`linger-auth-event-v1:${acctA}`).digest('hex')
        const tokenA = authEventAccountToken(acctA)
        expect(tokenA).toBe(`tag:${expectedHex}`)
        expect(matchesAuthEventAccount(tokenA, acctA)).toBe(true)
        if (acctA !== acctB) {
          expect(matchesAuthEventAccount(tokenA, acctB)).toBe(false)
        }
        expect(accountIdentity({ googleSub: acctA || undefined, email: acctB })).toBe(
          acctA ? `sub:${acctA}` : acctB ? `email:${encodeURIComponent(acctB.trim().toLowerCase())}` : null,
        )
      }),
      pbtParams(150),
    )
  })
})
