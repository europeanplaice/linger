import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { verifyGoogleAccessToken, verifyGoogleIdToken } from '../../functions/_shared/google'

const clientId = 'linger-client'
const now = 1_800_000_000
let keys: CryptoKeyPair
let publicJwk: JsonWebKey
let cache: Map<string, Response>
let openedCaches: Set<string>
let fetchMock: ReturnType<typeof vi.fn>

function encode(value: unknown): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
}

async function token(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, signingKey = keys.privateKey) {
  const payload = {
    iss: 'https://accounts.google.com', aud: clientId, sub: 'account-a',
    exp: now + 3600, iat: now, email: 'a@example.com', email_verified: true,
    nonce: 'login-nonce', ...claims,
  }
  const message = `${encode({ alg: 'RS256', kid: 'key-1', ...header })}.${encode(payload)}`
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signingKey, new TextEncoder().encode(message))
  const encodedSignature = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  return `${message}.${encodedSignature}`
}

beforeAll(async () => {
  keys = await crypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['sign', 'verify']) as CryptoKeyPair
  publicJwk = await crypto.subtle.exportKey('jwk', keys.publicKey)
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(now * 1000)
  cache = new Map()
  openedCaches = new Set()
  const cacheKey = (request: Request) => request.url.split('#')[0]
  vi.stubGlobal('caches', { open: vi.fn(async (name: string) => {
    openedCaches.add(name)
    return {
      match: async (request: Request) => cache.get(cacheKey(request))?.clone(),
      put: async (request: Request, response: Response) => { cache.set(cacheKey(request), response.clone()) },
    }
  }) })
  fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({
    keys: [{ ...publicJwk, kid: 'key-1' }],
  })))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('Google ID token verification with real RSA signatures', () => {
  it('verifies the signature and claims of a valid login token', async () => {
    await expect(verifyGoogleIdToken(await token(), clientId, 'login-nonce')).resolves.toMatchObject({ sub: 'account-a' })
  })

  it('rejects a payload changed after signing', async () => {
    const [header, , signature] = (await token()).split('.')
    const payload = encode({ iss: 'https://accounts.google.com', aud: clientId, sub: 'account-b', exp: now + 3600 })
    await expect(verifyGoogleIdToken(`${header}.${payload}.${signature}`, clientId)).rejects.toThrow('signature invalid')
  })

  it('rejects tampered signature bytes', async () => {
    const [header, payload, signature] = (await token()).split('.')
    const tampered = `${signature.slice(0, 100)}${signature[100] === 'A' ? 'B' : 'A'}${signature.slice(101)}`
    await expect(verifyGoogleIdToken(`${header}.${payload}.${tampered}`, clientId)).rejects.toThrow('signature invalid')
  })

  it('rejects a signature made by a different private key', async () => {
    const other = await crypto.subtle.generateKey({
      name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['sign', 'verify']) as CryptoKeyPair
    await expect(verifyGoogleIdToken(await token({}, {}, other.privateKey), clientId)).rejects.toThrow('signature invalid')
  })

  it.each([
    { iss: 'https://attacker.example' }, { aud: 'other-client' }, { aud: ['other-client'] },
    { exp: now }, { exp: now - 1 }, { exp: undefined }, { sub: '' },
    { iat: now + 61 }, { iat: 'invalid' }, { email_verified: false },
  ])('rejects invalid signed claims %j', async (claims) => {
    await expect(verifyGoogleIdToken(await token(claims), clientId)).rejects.toThrow()
  })

  it.each([{ nonce: 'another-login' }, { nonce: undefined }])('rejects a login nonce mismatch %j', async (claims) => {
    await expect(verifyGoogleIdToken(await token(claims), clientId, 'login-nonce')).rejects.toThrow('nonce mismatch')
  })

  it('accepts an audience array containing the expected client when azp matches', async () => {
    await expect(verifyGoogleIdToken(await token({ aud: ['other-client', clientId], azp: clientId }), clientId)).resolves.toMatchObject({ sub: 'account-a' })
  })

  it('rejects a multi-element audience array without a matching azp', async () => {
    await expect(verifyGoogleIdToken(await token({ aud: ['other-client', clientId] }), clientId)).rejects.toThrow('issuer or audience invalid')
    await expect(verifyGoogleIdToken(await token({ aud: ['other-client', clientId], azp: 'other-client' }), clientId)).rejects.toThrow('issuer or audience invalid')
  })

  it.each(['', 'a.b', '!.!.!', 'e30.e30.e30'])('rejects malformed tokens %j', async (jwt) => {
    await expect(verifyGoogleIdToken(jwt, clientId)).rejects.toThrow()
  })

  it.each([{ alg: 'none' }, { alg: 'HS256' }, { kid: undefined }])('rejects an invalid token header %j', async (header) => {
    await expect(verifyGoogleIdToken(await token({}, header), clientId)).rejects.toThrow('header')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('caches JWKS keys without caching ID token claims or PII', async () => {
    const verifySpy = vi.spyOn(crypto.subtle, 'verify')
    const jwt = await token()
    await expect(verifyGoogleIdToken(jwt, clientId)).resolves.toMatchObject({ sub: 'account-a' })
    await expect(verifyGoogleIdToken(jwt, clientId)).resolves.toMatchObject({ sub: 'account-a' })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(verifySpy).toHaveBeenCalledTimes(2)
    expect(openedCaches.has('google-id-token-claims')).toBe(false)
    for (const [key, res] of cache.entries()) {
      expect(key).not.toContain('a@example.com')
      expect(key).not.toContain('account-a')
      const body = await res.clone().text()
      expect(body).not.toContain('a@example.com')
      expect(body).not.toContain('account-a')
    }

    cache.clear()
    await expect(verifyGoogleIdToken(jwt, clientId)).resolves.toMatchObject({ sub: 'account-a' })
    expect(verifySpy).toHaveBeenCalledTimes(3)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not poison cached JWKS when a force-refresh fails and enforces the bounded 60s refresh budget', async () => {
    await expect(verifyGoogleIdToken(await token(), clientId)).resolves.toMatchObject({ sub: 'account-a' })
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }))
    for (let i = 1; i <= 4; i++) {
      await expect(verifyGoogleIdToken(await token({}, { kid: `missing-${i}` }), clientId)).rejects.toThrow('JWKS fetch failed')
    }
    expect(fetchMock).toHaveBeenCalledTimes(5)

    await expect(verifyGoogleIdToken(await token(), clientId)).resolves.toMatchObject({ sub: 'account-a' })
    expect(fetchMock).toHaveBeenCalledTimes(5)

    // Budget exhausted: returns a transient cooldown error instead of hammering Google or returning 401.
    await expect(verifyGoogleIdToken(await token({}, { kid: 'missing-5' }), clientId)).rejects.toMatchObject({
      message: 'Google JWKS force refresh cooldown active',
      transient: true,
    })
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('refreshes cached keys for a newly rotated kid even after a single bogus kid', async () => {
    await verifyGoogleIdToken(await token(), clientId)
    await expect(verifyGoogleIdToken(await token({}, { kid: 'bogus-kid' }), clientId)).rejects.toThrow('key not found')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Repeating the same bogus kid hits the per-kid negative cache without fetching.
    await expect(verifyGoogleIdToken(await token({}, { kid: 'bogus-kid' }), clientId)).rejects.toThrow('key not found')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ keys: [{ ...publicJwk, kid: 'key-2' }] })))
    await expect(verifyGoogleIdToken(await token({}, { kid: 'key-2' }), clientId)).resolves.toMatchObject({ sub: 'account-a' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('negatively caches an absent kid and bounds distinct unknown-kid refreshes per 60s window', async () => {
    for (let i = 1; i <= 4; i++) {
      await expect(verifyGoogleIdToken(await token({}, { kid: `missing-${i}` }), clientId)).rejects.toThrow('key not found')
    }
    // 1 initial fetch + 4 force refreshes (all allowed within window budget)
    expect(fetchMock).toHaveBeenCalledTimes(5)
    // Repeating an already-absent kid returns key not found without fetching
    await expect(verifyGoogleIdToken(await token({}, { kid: 'missing-1' }), clientId)).rejects.toThrow('key not found')
    expect(fetchMock).toHaveBeenCalledTimes(5)
    // A 5th distinct unknown kid hits the transient cooldown error
    await expect(verifyGoogleIdToken(await token({}, { kid: 'missing-5' }), clientId)).rejects.toMatchObject({
      message: 'Google JWKS force refresh cooldown active',
      transient: true,
    })
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('fails closed when the key endpoint is unavailable', async () => {
    fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    await expect(verifyGoogleIdToken(await token(), clientId)).rejects.toThrow('JWKS fetch failed')
  })
})

describe('Google access token verification caching', () => {
  it('caches a valid tokeninfo result briefly and revalidates after TTL', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({
      aud: clientId,
      sub: 'account-a',
      scope: 'https://www.googleapis.com/auth/drive.file',
      expires_in: 3600,
    })))

    await expect(verifyGoogleAccessToken('access-tok', clientId, 'account-a')).resolves.toBe(3600)
    await expect(verifyGoogleAccessToken('access-tok', clientId, 'account-a')).resolves.toBe(3600)
    expect(fetchMock).toHaveBeenCalledOnce()

    // Simulate cache expiry (e.g. Cache API evicted after 30s)
    cache.clear()
    await expect(verifyGoogleAccessToken('access-tok', clientId, 'account-a')).resolves.toBe(3600)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
