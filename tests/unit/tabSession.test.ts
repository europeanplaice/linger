import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearTabSession, enableTabSession, forgetDeviceSession, readDeviceSession, restoreTabSession } from '../../src/lib/tabSession'
import { clearVaultKey, deriveServerMetadataKey, getVaultHandoffKey, getVaultKey, getVaultUserId, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import { broadcastVaultLock, requestVaultKeyFromSiblingTab, setHandoffEnabled, subscribeVaultHandoff } from '../../src/lib/vaultHandoff'

const DAY_MS = 24 * 60 * 60 * 1000

const channels = new Set<MockBroadcastChannel>()

class MockBroadcastChannel {
  listeners: Array<(e: { data: unknown }) => void> = []
  constructor(public name: string) { channels.add(this) }
  postMessage(data: unknown) {
    for (const ch of channels) {
      if (ch !== this && ch.name === this.name) {
        // Clone byte fields into the receiving jsdom realm.
        const cloned = Object.fromEntries(Object.entries(data as object).map(([field, value]) =>
          [field, value instanceof Uint8Array ? new Uint8Array(value) : value],
        ))
        queueMicrotask(() => ch.listeners.forEach(listener => listener({ data: cloned })))
      }
    }
  }
  addEventListener(type: string, listener: (e: { data: unknown }) => void) {
    if (type === 'message') this.listeners.push(listener)
  }
  removeEventListener(type: string, listener: (e: { data: unknown }) => void) {
    if (type === 'message') this.listeners = this.listeners.filter(l => l !== listener)
  }
  close() { channels.delete(this) }
}

async function readIdbRecord(): Promise<{ version: number; userId: string; expiresAt: number; iv: string; ciphertext: string } | undefined> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('linger-device-unlock', 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('sessions')) req.result.createObjectStore('sessions')
    }
    req.onsuccess = () => {
      const db = req.result
      const getReq = db.transaction('sessions', 'readonly').objectStore('sessions').get('current')
      getReq.onsuccess = () => { db.close(); resolve(getReq.result) }
      getReq.onerror = () => { db.close(); reject(getReq.error) }
    }
    req.onerror = () => reject(req.error)
  })
}

async function writeIdbRecord(record: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('linger-device-unlock', 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('sessions')) req.result.createObjectStore('sessions')
    }
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction('sessions', 'readwrite')
      tx.objectStore('sessions').put(record, 'current')
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); reject(tx.error) }
    }
    req.onerror = () => reject(req.error)
  })
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  channels.clear()
})

afterEach(async () => {
  await clearTabSession()
  clearVaultKey()
  channels.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('split-key device unlock and cross-tab handoff', () => {
  it('removes legacy saved keys without unlocking or contacting the server', async () => {
    localStorage.setItem('linger_device_session_v1', JSON.stringify({ userId: 'old', key: 'secret' }))
    sessionStorage.setItem('linger_tab_session_v1', JSON.stringify({ userId: 'old', key: 'secret' }))
    localStorage.setItem('unrelated-draft', 'keep')
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    expect(await restoreTabSession()).toBe('missing')
    expect(getVaultUserId()).toBeNull()
    expect(localStorage.getItem('linger_device_session_v1')).toBeNull()
    expect(sessionStorage.getItem('linger_tab_session_v1')).toBeNull()
    expect(localStorage.getItem('unrelated-draft')).toBe('keep')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('skips device and sibling-tab restoration when the vault is already unlocked in memory', async () => {
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)
    const siblingListener = vi.fn()
    const sibling = new MockBroadcastChannel('linger_vault_handoff')
    sibling.addEventListener('message', siblingListener)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    unlockVaultWithKey('already-unlocked', new Uint8Array(32).fill(3))
    expect(await restoreTabSession()).toBe('missing')
    expect(getVaultUserId()).toBe('already-unlocked')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(siblingListener).not.toHaveBeenCalled()

    sibling.close()
  })

  it('encrypts the vault key in IndexedDB with the server-issued secret and restores on reload', async () => {
    const userId = 'vault-user-1'
    const rawKey = new Uint8Array(32).map((_, i) => i + 1)
    const secret = encodeBase64Url(new Uint8Array(32).fill(9))
    const expiresAt = Date.now() + 7 * DAY_MS
    let id: string

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/auth/passkey/device-unlock' && init?.method === 'POST') {
        id = JSON.parse(String(init.body)).id
        expect(JSON.parse(String(init.body))).toMatchObject({ days: 7 })
        return new Response(JSON.stringify({ id, userId, expiresAt, secret }), { status: 200 })
      }
      if (url === '/auth/passkey/device-unlock' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ id, userId, expiresAt, secret }), { status: 200 })
      }
      if (url === '/auth/passkey/session') {
        const headers = init?.headers as Headers
        expect(headers.get('X-Linger-Vault-User')).toBe(userId)
        const expectedServerKey = encodeBase64Url(await deriveServerMetadataKey(rawKey))
        expect(headers.get('X-Linger-Vault-Key')).toBe(expectedServerKey)
        expect(headers.get('X-Linger-Vault-Key')).not.toBe(encodeBase64Url(rawKey))
        return new Response(JSON.stringify({ valid: true }), { status: 200 })
      }
      if (url === '/auth/passkey/device-unlock' && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      throw new Error(`Unexpected fetch: ${url} ${init?.method ?? 'GET'}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    unlockVaultWithKey(userId, rawKey)
    const savedExpiry = await enableTabSession(7)
    expect(savedExpiry).toBe(expiresAt)
    expect(await readDeviceSession(userId)).toMatchObject({ expiresAt, days: 7, revocationPending: false })

    const idbRecord = await readIdbRecord()
    expect(idbRecord).toMatchObject({ version: 2, userId, expiresAt })
    expect(JSON.stringify(idbRecord)).not.toContain(encodeBase64Url(rawKey))
    expect(JSON.stringify(idbRecord)).not.toContain(secret)
    expect(localStorage.getItem('linger_device_session_v1')).toBeNull()
    expect(sessionStorage.getItem('linger_tab_session_v1')).toBeNull()

    // Simulate reload: clear in-memory key and restore via Split-Key
    clearVaultKey()
    expect(getVaultUserId()).toBeNull()

    expect(await restoreTabSession()).toBe('restored')
    expect(getVaultUserId()).toBe(userId)
    expect(getVaultHandoffKey(userId)).toBeNull()
    const restoredKey = getVaultKey(userId)
    expect(restoredKey).toEqual(rawKey)
    restoredKey?.fill(0)

    vi.setSystemTime(expiresAt + 1)
    expect(getVaultKey(userId)).toEqual(rawKey)
    expect(getVaultHandoffKey(userId)).toBeNull()
    clearVaultKey()
    fetchMock.mockClear()
    const onExpired = vi.fn()
    expect(await restoreTabSession(() => true, undefined, onExpired)).toBe('expired')
    expect(onExpired).toHaveBeenCalledWith(7)
    expect(await readDeviceSession(userId)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()

    // Legacy v2 record written without a stored `days` field still reports expiry.
    await writeIdbRecord({
      version: 2,
      id: crypto.randomUUID(),
      userId,
      expiresAt: Date.now() - 1000,
      encrypted: { iv: 'iv', ciphertext: 'ciphertext' },
    })
    const onLegacyExpired = vi.fn()
    expect(await restoreTabSession(() => true, undefined, onLegacyExpired)).toBe('expired')
    expect(onLegacyExpired).toHaveBeenCalledWith(null)
    expect(await readDeviceSession(userId)).toBeNull()
  })

  it('rejects a tampered IndexedDB record whose expiresAt or userId fails AAD verification', async () => {
    const userId = 'vault-user-1'
    const rawKey = new Uint8Array(32).fill(5)
    const secret = encodeBase64Url(new Uint8Array(32).fill(11))
    const expiresAt = Date.now() + DAY_MS
    let id: string

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/auth/passkey/device-unlock' && init?.method === 'POST') {
        id = JSON.parse(String(init.body)).id
        return new Response(JSON.stringify({ id, userId, expiresAt, secret }), { status: 200 })
      }
      if (url === '/auth/passkey/device-unlock' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ id, userId, expiresAt: expiresAt + 5000, secret }), { status: 200 })
      }
      if (url === '/auth/passkey/device-unlock' && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }))

    unlockVaultWithKey(userId, rawKey)
    await enableTabSession(1)
    const record = await readIdbRecord()
    await writeIdbRecord({ ...record!, expiresAt: expiresAt + 5000 })

    clearVaultKey()
    expect(await restoreTabSession()).toBe('missing')
    expect(getVaultUserId()).toBeNull()
    expect(await readIdbRecord()).toBeUndefined()
  })

  it('discards a legacy v1 grant without using the device endpoint', async () => {
    const expiresAt = Date.now() - 1000
    await writeIdbRecord({
      version: 1,
      userId: 'expired-user',
      expiresAt,
      iv: btoa('123456789012'),
      ciphertext: btoa('12345678901234567890'),
    })
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)

    expect(await restoreTabSession()).toBe('missing')
    expect(await readIdbRecord()).toBeUndefined()
    expect(await readDeviceSession('expired-user')).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('clears the local record on 401 and preserves it on 503/network outage', async () => {
    const userId = 'vault-user-2'
    const rawKey = new Uint8Array(32).fill(8)
    const secret = encodeBase64Url(new Uint8Array(32).fill(14))
    const expiresAt = Date.now() + DAY_MS
    let id: string

    let mode: '503' | '401' = '503'
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/auth/passkey/device-unlock' && init?.method === 'POST') {
        id = JSON.parse(String(init.body)).id
        return new Response(JSON.stringify({ id, userId, expiresAt, secret }), { status: 200 })
      }
      if (url === '/auth/passkey/device-unlock' && (!init?.method || init.method === 'GET')) {
        return new Response('{}', { status: mode === '503' ? 503 : 401 })
      }
      if (url === '/auth/passkey/device-unlock' && init?.method === 'DELETE') {
        return new Response('{}', { status: 200 })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }))

    unlockVaultWithKey(userId, rawKey)
    await enableTabSession(1)
    clearVaultKey()

    expect(await restoreTabSession()).toBe('unavailable')
    expect(await readIdbRecord()).toBeDefined()

    mode = '401'
    expect(await restoreTabSession()).toBe('missing')
    expect(await readIdbRecord()).toBeUndefined()
  })

  it('disables automatic restore locally before retrying server revocation for the same grant', async () => {
    const userId = 'vault-user-1'
    const expiresAt = Date.now() + DAY_MS
    let offline = true
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/auth/passkey/device-unlock')
      if (init?.method === 'POST') {
        const { id } = JSON.parse(String(init.body))
        return Response.json({ id, userId, expiresAt, secret: encodeBase64Url(new Uint8Array(32).fill(9)) })
      }
      if (init?.method === 'DELETE') return Response.json({}, { status: offline ? 503 : 200 })
      throw new Error('Restore must stop at the local revocation record')
    })
    vi.stubGlobal('fetch', fetchMock)
    unlockVaultWithKey(userId, new Uint8Array(32).fill(7))
    await enableTabSession(1)
    const current = (await readDeviceSession(userId))!
    expect(await forgetDeviceSession(userId, crypto.randomUUID())).toBe('changed')
    expect(await readDeviceSession(userId)).toEqual(current)
    expect(await forgetDeviceSession(userId, current.id)).toBe('pending')
    expect(await readDeviceSession(userId)).toEqual({ ...current, revocationPending: true })
    expect(await readIdbRecord()).toMatchObject({ encrypted: null })
    expect(getVaultHandoffKey(userId)).toBeNull()
    clearVaultKey()

    expect(await restoreTabSession()).toBe('missing')
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'DELETE'])
    offline = false
    expect(await forgetDeviceSession(userId, current.id)).toBe('revoked')
    expect(await readDeviceSession(userId)).toBeNull()
  })

  it('shares the in-memory vault key across open tabs via BroadcastChannel after server verification', async () => {
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)
    const userId = 'sibling-user'
    const rawKey = new Uint8Array(32).map((_, i) => 200 - i)
    // Load a second module instance to give the sender independent vault state.
    vi.resetModules()
    const sender = await import('../../src/lib/passkeyVault')
    const handoff = await import('../../src/lib/vaultHandoff')
    handoff.setHandoffEnabled(true)
    await sender.unlockVaultWithKey(userId, rawKey)
    const stop = handoff.subscribeVaultHandoff({ respondToRequests: true })
    const sibling = new MockBroadcastChannel('linger_vault_handoff')
    const seen: unknown[] = []
    sibling.addEventListener('message', event => { seen.push(event.data) })

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/auth/passkey/session') {
        const headers = init?.headers as Headers
        const expectedServerKey = encodeBase64Url(await deriveServerMetadataKey(rawKey))
        if (headers.get('X-Linger-Vault-User') === userId && headers.get('X-Linger-Vault-Key') === expectedServerKey) {
          return new Response(JSON.stringify({ valid: true }), { status: 200 })
        }
        return new Response('{}', { status: 401 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    expect(await restoreTabSession()).toBe('restored')
    expect(getVaultUserId()).toBe(userId)
    expect(getVaultKey(userId)).toEqual(rawKey)

    expect(getVaultHandoffKey(userId)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(seen).toMatchObject([
      { type: 'HANDOFF_REQUEST' }, { type: 'HANDOFF_CHECKING' }, { type: 'HANDOFF_RESPONSE' },
    ])
    expect(seen[2]).not.toHaveProperty('key')
    expect((seen[2] as { ciphertext: Uint8Array }).ciphertext).toHaveLength(48)

    // Receiver independently rejects invalid sessions after sender approval.
    clearVaultKey()
    fetchMock.mockResolvedValueOnce(Response.json({ valid: true })).mockResolvedValueOnce(new Response('{}', { status: 401 }))
    expect(await restoreTabSession()).toBe('missing')
    expect(getVaultUserId()).toBeNull()

    fetchMock.mockResolvedValueOnce(Response.json({ valid: true }))
    // Sibling handoff upgrades a legacy vault on 409 vault_key_migration_required
    clearVaultKey()
    const migratedServerKey = encodeBase64Url(await deriveServerMetadataKey(rawKey))
    let migratedOnServer = false
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/auth/passkey/session') {
        const headers = init?.headers as Headers
        expect(headers.get('X-Linger-Vault-Key')).toBe(migratedServerKey)
        return migratedOnServer
          ? new Response(JSON.stringify({ valid: true }), { status: 200 })
          : new Response(JSON.stringify({ code: 'vault_key_migration_required' }), { status: 409 })
      }
      if (url === '/auth/passkey/migrate-vault-key' && init?.method === 'POST') {
        const headers = init.headers as Headers
        expect(headers.get('X-Linger-Vault-Key')).toBe(migratedServerKey)
        expect(JSON.parse(String(init.body))).toEqual({ legacyVaultKey: encodeBase64Url(rawKey) })
        migratedOnServer = true
        return new Response(JSON.stringify({ ok: true, migrated: true }), { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    expect(await restoreTabSession()).toBe('restored')
    expect(migratedOnServer).toBe(true)

    // Sibling lock broadcast triggers onLocked handler
    const onLocked = vi.fn()
    const unsubscribe = subscribeVaultHandoff({ onLocked })
    broadcastVaultLock()
    await Promise.resolve()
    expect(onLocked).toHaveBeenCalledOnce()

    unsubscribe()
    stop()
    sender.clearVaultKey()
    sibling.close()
  })

  it('binds ciphertext to the intended tab, request and account', async () => {
    const { handoffKeys, handoffCipher } = await import('../../src/lib/handoffCrypto')
    const sender = await handoffKeys()
    const receiver = await handoffKeys()
    const other = await handoffKeys()
    const cipher = await handoffCipher(sender.privateKey, receiver.publicKey, 'request', 'owner')
    const { iv, ciphertext } = await cipher.encrypt(new Uint8Array(32).fill(1))
    for (const [tab, id, user] of [
      [other, 'request', 'owner'],
      [receiver, 'replayed', 'owner'],
      [receiver, 'request', 'switched'],
    ] as const) {
      const wrong = await handoffCipher(tab.privateKey, sender.publicKey, id, user)
      await expect(wrong.decrypt(iv, ciphertext)).rejects.toThrow()
    }
    const correct = await handoffCipher(receiver.privateKey, sender.publicKey, 'request', 'owner')
    ciphertext[0] ^= 1
    await expect(correct.decrypt(iv, ciphertext)).rejects.toThrow()
  })

  it('does not request keys when disabled or accept legacy unwrapped replies', async () => {
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)
    const listener = vi.fn()
    const sibling = new MockBroadcastChannel('linger_vault_handoff')
    sibling.addEventListener('message', event => {
      listener()
      const { requestId } = event.data as { requestId: string }
      sibling.postMessage({ type: 'VAULT_KEY_RESPONSE', requestId, userId: 'user', key: new Uint8Array(32) })
    })
    setHandoffEnabled(false)
    expect(await requestVaultKeyFromSiblingTab()).toBeNull()
    expect(listener).not.toHaveBeenCalled()
    setHandoffEnabled(true)
    expect(await requestVaultKeyFromSiblingTab(30)).toBeNull()
    expect(listener).toHaveBeenCalledOnce()
    sibling.close()
  })

  it.each(['invalid', 'locked', 'disabled', 'switched'])('withholds the encrypted response if the sender is %s', async condition => {
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)
    setHandoffEnabled(true)
    await unlockVaultWithKey('sender', new Uint8Array(32).fill(9))
    const stop = subscribeVaultHandoff({ respondToRequests: true })
    const { handoffKeys } = await import('../../src/lib/handoffCrypto')
    const { publicKey } = await handoffKeys()
    const observer = new MockBroadcastChannel('linger_vault_handoff')
    const listener = vi.fn()
    observer.addEventListener('message', event => listener(event.data))
    const fetchMock = vi.fn(async () => {
      if (condition === 'locked') clearVaultKey()
      if (condition === 'disabled') setHandoffEnabled(false)
      if (condition === 'switched') await unlockVaultWithKey('other', new Uint8Array(32).fill(7))
      return Response.json({ valid: condition !== 'invalid' })
    })
    vi.stubGlobal('fetch', fetchMock)
    observer.postMessage({ type: 'HANDOFF_REQUEST', requestId: crypto.randomUUID(), publicKey })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    expect(listener.mock.calls).toEqual([[expect.objectContaining({ type: 'HANDOFF_CHECKING' })]])
    observer.close()
    stop()
  })

  it('skips HANDOFF_CHECKING when offline and resolves promptly if sharing is disabled mid-decrypt', async () => {
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)
    setHandoffEnabled(true)
    await unlockVaultWithKey('sender', new Uint8Array(32).fill(9))
    const stop = subscribeVaultHandoff({ respondToRequests: true })
    const observer = new MockBroadcastChannel('linger_vault_handoff')
    const seen: unknown[] = []
    observer.addEventListener('message', event => seen.push(event.data))

    vi.stubGlobal('navigator', { onLine: false })
    expect(await requestVaultKeyFromSiblingTab(30)).toBeNull()
    expect(seen).toEqual([expect.objectContaining({ type: 'HANDOFF_REQUEST' })])
    vi.unstubAllGlobals()
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)
    stop()
    observer.close()
    clearVaultKey()

    // Disable sharing while the receiver is decrypting HANDOFF_RESPONSE.
    const { handoffKeys, handoffCipher } = await import('../../src/lib/handoffCrypto')
    const responder = await handoffKeys()
    const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle)
    const spy = vi.spyOn(crypto.subtle, 'decrypt').mockImplementation((...args) => {
      setHandoffEnabled(false)
      return originalDecrypt(...args)
    })
    const sibling = new MockBroadcastChannel('linger_vault_handoff')
    sibling.addEventListener('message', event => {
      const msg = event.data as { type?: string; requestId?: string; publicKey?: Uint8Array<ArrayBuffer> }
      if (msg.type === 'HANDOFF_REQUEST' && msg.requestId && msg.publicKey) {
        sibling.postMessage({ type: 'HANDOFF_CHECKING', requestId: msg.requestId })
        void handoffCipher(responder.privateKey, msg.publicKey, msg.requestId, 'sender').then(cipher =>
          cipher.encrypt(new Uint8Array(32).fill(5)),
        ).then(sealed => {
          sibling.postMessage({
            type: 'HANDOFF_RESPONSE', requestId: msg.requestId, userId: 'sender',
            publicKey: responder.publicKey, ...sealed,
          })
        })
      }
    })
    const start = Date.now()
    expect(await requestVaultKeyFromSiblingTab(30)).toBeNull()
    expect(Date.now() - start).toBeLessThan(1000)
    spy.mockRestore()
    sibling.close()
  })

  it('scopes VAULT_LOCKED by userId when provided', async () => {
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)
    await unlockVaultWithKey('vault-b', new Uint8Array(32).fill(4))
    const onLocked = vi.fn()
    const unsubscribe = subscribeVaultHandoff({ onLocked })

    broadcastVaultLock('vault-a')
    await Promise.resolve()
    expect(onLocked).not.toHaveBeenCalled()

    broadcastVaultLock('vault-b')
    await Promise.resolve()
    expect(onLocked).toHaveBeenCalledOnce()

    unsubscribe()
  })
})
