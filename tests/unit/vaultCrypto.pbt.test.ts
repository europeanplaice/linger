// @vitest-environment node
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  decodeVaultBytes,
  encodeVaultBytes,
  openVaultValue,
  sealVaultValue,
  validVaultKey,
  vaultLookupKey,
} from '../../functions/_shared/vaultCrypto'
import { pbtParams, vaultKeyBytesArb } from './_helpers/pbt'

const nonEmptyIdArb = fc.string({ minLength: 1, maxLength: 40 })
const jsonSafeArb = fc.jsonValue().map(v => JSON.parse(JSON.stringify(v)))

describe('vaultCrypto property tests', () => {
  it('encodeVaultBytes / decodeVaultBytes round-trips arbitrary non-empty byte arrays and rejects empty/invalid strings', async () => {
    expect(encodeVaultBytes(new Uint8Array(0))).toBe('')
    expect(() => decodeVaultBytes('')).toThrow()

    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 128 }), (bytes) => {
        const encoded = encodeVaultBytes(bytes)
        expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
        expect(decodeVaultBytes(encoded)).toEqual(bytes)
      }),
      pbtParams(200),
    )

    await fc.assert(
      fc.property(fc.string({ maxLength: 64 }).filter(s => /[^A-Za-z0-9_-]/.test(s)), (bad) => {
        expect(() => decodeVaultBytes(bad)).toThrow()
      }),
      pbtParams(100),
    )
  })

  it('validVaultKey accepts only 32-byte base64url keys', async () => {
    await fc.assert(
      fc.property(vaultKeyBytesArb, (keyBytes) => {
        expect(validVaultKey(encodeVaultBytes(keyBytes))).toBe(true)
      }),
      pbtParams(100),
    )

    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 64 }).filter(b => b.length !== 32), (wrongLen) => {
        expect(validVaultKey(encodeVaultBytes(wrongLen))).toBe(false)
      }),
      pbtParams(100),
    )
  })

  it('sealVaultValue / openVaultValue round-trips JSON values and enforces AAD & ciphertext integrity', async () => {
    await fc.assert(
      fc.asyncProperty(
        vaultKeyBytesArb,
        vaultKeyBytesArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        jsonSafeArb,
        async (keyBytes, otherKeyBytes, userA, userB, purposeA, purposeB, value) => {
          const key = encodeVaultBytes(keyBytes)
          const otherKey = encodeVaultBytes(otherKeyBytes)
          const envelope = await sealVaultValue(key, userA, purposeA, value)

          expect(await openVaultValue(key, userA, purposeA, envelope)).toEqual(value)

          if (otherKey !== key) {
            await expect(openVaultValue(otherKey, userA, purposeA, envelope)).rejects.toThrow()
          }
          if (userA !== userB) {
            await expect(openVaultValue(key, userB, purposeA, envelope)).rejects.toThrow()
          }
          if (purposeA !== purposeB) {
            await expect(openVaultValue(key, userA, purposeB, envelope)).rejects.toThrow()
          }
        },
      ),
      pbtParams(30),
    )
  })

  it('vaultLookupKey is deterministic and domain-separated by user and purpose', async () => {
    await fc.assert(
      fc.asyncProperty(
        vaultKeyBytesArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        nonEmptyIdArb,
        fc.string({ maxLength: 40 }),
        async (keyBytes, userA, userB, purposeA, purposeB, input) => {
          const key = encodeVaultBytes(keyBytes)
          const first = await vaultLookupKey(key, userA, purposeA, input)
          const second = await vaultLookupKey(key, userA, purposeA, input)
          expect(first).toBe(second)

          if (userA !== userB) {
            expect(await vaultLookupKey(key, userB, purposeA, input)).not.toBe(first)
          }
          if (purposeA !== purposeB) {
            expect(await vaultLookupKey(key, userA, purposeB, input)).not.toBe(first)
          }
        },
      ),
      pbtParams(25),
    )
  })
})
