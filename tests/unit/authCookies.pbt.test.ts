// @vitest-environment node
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  DEVICE_UNLOCK_COOKIE,
  makeDeviceUnlockCookie,
  parseDeviceUnlockCookie,
  SECURE_DEVICE_UNLOCK_COOKIE,
} from '../../functions/_shared/deviceUnlock'
import {
  makeOAuthPkceCookie,
  makeOAuthStateCookie,
  openPendingRefreshToken,
  parseOAuthPkceCookie,
  parseOAuthStateCookie,
  parsePendingRefreshCookie,
  makePendingRefreshCookie,
  sealPendingRefreshToken,
  type Env,
} from '../../functions/_shared/session'
import { encodeVaultBytes } from '../../functions/_shared/vaultCrypto'
import { pbtParams, vaultKeyBytesArb } from './_helpers/pbt'

const uuidArb = fc.uuid()
const cookieNoiseArb = fc.array(
  fc.tuple(
    fc.stringMatching(/^[a-zA-Z0-9_-]{1,16}$/).filter(
      name =>
        name !== DEVICE_UNLOCK_COOKIE &&
        name !== SECURE_DEVICE_UNLOCK_COOKIE &&
        !name.startsWith('linger_') &&
        !name.startsWith('__Secure-linger_') &&
        !name.startsWith('__Host-linger_'),
    ),
    fc.stringMatching(/^[a-zA-Z0-9_.-]{0,24}$/),
  ).map(([k, v]) => `${k}=${v}`),
  { maxLength: 5 },
)

const testEnv = {
  GOOGLE_CLIENT_SECRET: 'test-client-secret-for-pbt',
} as unknown as Env

describe('authCookies and pending refresh token property tests', () => {
  it('makeDeviceUnlockCookie / parseDeviceUnlockCookie round-trips with arbitrary surrounding cookies', async () => {
    await fc.assert(
      fc.property(
        uuidArb,
        vaultKeyBytesArb,
        fc.integer({ min: 1, max: 604_800 }),
        fc.boolean(),
        cookieNoiseArb,
        cookieNoiseArb,
        (id, secretBytes, maxAge, secure, before, after) => {
          const secret = encodeVaultBytes(secretBytes)
          const setCookie = makeDeviceUnlockCookie(id, secret, maxAge, secure)
          const pair = setCookie.split(';', 1)[0]
          const cookieHeader = [...before, pair, ...after].join('; ')
          const req = new Request('https://example.com/auth/passkey/device-unlock', {
            headers: { Cookie: cookieHeader },
          })

          expect(parseDeviceUnlockCookie(req)).toEqual({ id, secret })
        },
      ),
      pbtParams(150),
    )
  })

  it('parseDeviceUnlockCookie never throws on arbitrary Cookie headers and rejects malformed formats', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (rawCookie) => {
        const req = new Request('https://example.com/auth/passkey/device-unlock', {
          headers: { Cookie: rawCookie },
        })
        const parsed = parseDeviceUnlockCookie(req)
        if (parsed !== null) {
          expect(parsed.id).toMatch(/^[a-f0-9-]{36}$/)
          expect(parsed.secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
        }
      }),
      pbtParams(250),
    )
  })

  it('makeOAuthStateCookie / makeOAuthPkceCookie round-trip with valid UUIDv4 state and reject non-UUIDv4 state', async () => {
    await fc.assert(
      fc.property(
        fc.uuid({ version: 4 }),
        fc.stringMatching(/^[A-Za-z0-9._~-]{43,128}$/),
        fc.boolean(),
        cookieNoiseArb,
        (state, verifier, secure, noise) => {
          const statePair = makeOAuthStateCookie(state, secure).split(';', 1)[0]
          const pkcePair = makeOAuthPkceCookie(verifier, secure, state).split(';', 1)[0]
          const req = new Request('https://example.com/auth/callback', {
            headers: { Cookie: [...noise, statePair, pkcePair].join('; ') },
          })

          expect(parseOAuthStateCookie(req, state)).toBe(state)
          expect(parseOAuthPkceCookie(req, state)).toBe(verifier)
        },
      ),
      pbtParams(100),
    )

    await fc.assert(
      fc.property(
        fc.string({ maxLength: 50 }).filter(
          s => !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s),
        ),
        (badState) => {
          expect(() => makeOAuthStateCookie(badState)).toThrow()
          expect(() => makeOAuthPkceCookie('verifier', true, badState)).toThrow()
        },
      ),
      pbtParams(80),
    )
  })

  it('sealPendingRefreshToken / openPendingRefreshToken round-trips, binds to googleSub, and rejects tampering', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 120 }),
        fc.string({ minLength: 1, maxLength: 60 }),
        fc.string({ minLength: 1, maxLength: 60 }),
        fc.boolean(),
        async (refreshToken, subA, subB, secure) => {
          const sealed = await sealPendingRefreshToken(refreshToken, subA, testEnv)
          expect(await openPendingRefreshToken(sealed, subA, testEnv)).toBe(refreshToken)

          if (subA !== subB) {
            expect(await openPendingRefreshToken(sealed, subB, testEnv)).toBeNull()
          }

          // Cookie serialization round-trip
          const pair = makePendingRefreshCookie(sealed, secure).split(';', 1)[0]
          const req = new Request('https://example.com/auth/refresh', { headers: { Cookie: pair } })
          const extracted = parsePendingRefreshCookie(req, secure)
          expect(extracted).toBe(sealed)
          expect(await openPendingRefreshToken(extracted!, subA, testEnv)).toBe(refreshToken)

          // Flip a character inside the sealed ciphertext segment
          const parts = sealed.split('.')
          const body = parts[2]
          const flipped = (body[0] === 'A' ? 'B' : 'A') + body.slice(1)
          const tampered = `${parts[0]}.${parts[1]}.${flipped}`
          expect(await openPendingRefreshToken(tampered, subA, testEnv)).toBeNull()
        },
      ),
      pbtParams(40),
    )
  })

  it('binds v2 pending refresh tokens to both googleSub and passkey userId', async () => {
    const sealed = await sealPendingRefreshToken('refresh-123', 'sub-A', testEnv, 'user-1')
    expect(sealed.startsWith('v2.')).toBe(true)
    expect(await openPendingRefreshToken(sealed, 'sub-A', testEnv, 'user-1')).toBe('refresh-123')
    expect(await openPendingRefreshToken(sealed, 'sub-A', testEnv, 'user-2')).toBeNull()
    expect(await openPendingRefreshToken(sealed, 'sub-A', testEnv)).toBeNull()
    expect(await openPendingRefreshToken(sealed, 'sub-B', testEnv, 'user-1')).toBeNull()
  })
})
