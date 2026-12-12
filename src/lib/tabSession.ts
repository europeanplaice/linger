import { disableVaultHandoff, getVaultKey, getVaultRevision, getVaultUserId, setVaultHeadersForKey, unlockVaultWithKey } from './passkeyVault'
import { migrateLegacyVaultKey } from '../api/passkeys'
import { broadcastDeviceSessionChanged, handoffEnabled, requestVaultKeyFromSiblingTab } from './vaultHandoff'

export type RememberDays = 0 | 1 | 7
export type TabSessionRestore = 'restored' | 'missing' | 'unavailable' | 'expired'
export interface RestoredDeviceAccount { userId: string; googleSub: string }

const LEGACY_TAB_KEY = 'linger_tab_session_v1'
const LEGACY_DEVICE_KEY = 'linger_device_session_v1'

const DB_NAME = 'linger-device-unlock'
const DB_VERSION = 1
const STORE_NAME = 'sessions'
const RECORD_KEY = 'current'
const DEVICE_UNLOCK_ENDPOINT = '/auth/passkey/device-unlock'
const DEVICE_UNLOCK_HEADER = 'X-Linger-Device-Unlock'
const PASSKEY_SESSION_ENDPOINT = '/auth/passkey/session'
const MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000
const CLOCK_SKEW_MS = 60_000
const REQUEST_TIMEOUT_MS = 10_000

const HKDF_SALT = new TextEncoder().encode('linger/device-unlock/hkdf-salt/v1')
const HKDF_INFO = new TextEncoder().encode('linger/device-unlock/aes-gcm/v1')

interface StoredDeviceUnlock {
  version: 2
  id: string
  userId: string
  expiresAt: number
  // Kept so the passkey gate can re-offer the same window after expiry.
  days?: 1 | 7
  encrypted: { iv: string; ciphertext: string } | null
}

interface DeviceUnlockServerPayload {
  id?: unknown
  userId?: unknown
  expiresAt?: unknown
  secret?: unknown
}

let sessionGeneration = 0
let deviceOperations: Promise<unknown> = Promise.resolve()

function withDeviceSessionLock<T>(operation: () => Promise<T>): Promise<T> {
  const result = deviceOperations.then(() => globalThis.navigator?.locks
    ? navigator.locks.request(DB_NAME, operation)
    : operation())
  deviceOperations = result.catch(() => {})
  return result
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  return fromBase64(padded)
}

function deviceAad(id: string, userId: string, expiresAt: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`linger:v2:device-unlock:${id}:${userId}:${expiresAt}`)
}

async function deriveDeviceWrappingKey(secretBytes: Uint8Array): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey('raw', toArrayBuffer(secretBytes), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: toArrayBuffer(HKDF_SALT), info: toArrayBuffer(HKDF_INFO) },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

async function encryptVaultKeyForDevice(
  rawKey: Uint8Array,
  secretBytes: Uint8Array,
  id: string,
  userId: string,
  expiresAt: number,
): Promise<{ iv: string; ciphertext: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const wrappingKey = await deriveDeviceWrappingKey(secretBytes)
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(deviceAad(id, userId, expiresAt)), tagLength: 128 },
    wrappingKey,
    toArrayBuffer(rawKey),
  ))
  return { iv: toBase64(iv), ciphertext: toBase64(ciphertext) }
}

async function decryptVaultKeyFromDevice(
  record: StoredDeviceUnlock & { encrypted: NonNullable<StoredDeviceUnlock['encrypted']> },
  secretBytes: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = fromBase64(record.encrypted.iv)
  const ciphertext = fromBase64(record.encrypted.ciphertext)
  if (iv.length !== 12 || ciphertext.length < 16) throw new Error('Invalid stored device unlock record')
  const wrappingKey = await deriveDeviceWrappingKey(secretBytes)
  const plaintext = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(deviceAad(record.id, record.userId, record.expiresAt)), tagLength: 128 },
    wrappingKey,
    toArrayBuffer(ciphertext),
  ))
  if (plaintext.length !== 32) {
    plaintext.fill(0)
    throw new Error('Invalid unwrapped vault key length')
  }
  return plaintext
}

function removeLegacyStorage(): void {
  try { sessionStorage.removeItem(LEGACY_TAB_KEY) } catch { /* Storage may be unavailable. */ }
  try { localStorage.removeItem(LEGACY_DEVICE_KEY) } catch { /* Retry on the next launch. */ }
}

function openDeviceDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise(resolve => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME)
      }
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => db.close()
        resolve(db)
      }
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function readStoredRecord(strict = false): Promise<StoredDeviceUnlock | null> {
  const db = await openDeviceDatabase()
  if (!db) {
    if (strict) throw new Error('IndexedDB is unavailable in this browser')
    return null
  }
  try {
    return await new Promise<StoredDeviceUnlock | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const req = tx.objectStore(STORE_NAME).get(RECORD_KEY)
      req.onsuccess = () => resolve((req.result as StoredDeviceUnlock | undefined) ?? null)
      req.onerror = () => reject(req.error)
      tx.onabort = () => reject(tx.error)
    })
  } catch (error) {
    if (strict) throw error
    return null
  } finally {
    db.close()
  }
}

async function writeStoredRecord(record: StoredDeviceUnlock): Promise<void> {
  const db = await openDeviceDatabase()
  if (!db) throw new Error('IndexedDB is unavailable in this browser')
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).put(record, RECORD_KEY)
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error ?? new Error('Failed to save device unlock record'))
      tx.onerror = () => reject(tx.error ?? new Error('Failed to save device unlock record'))
    })
  } finally {
    db.close()
  }
}

async function updateStoredRecord(expected: StoredDeviceUnlock, replacement?: StoredDeviceUnlock): Promise<boolean> {
  const db = await openDeviceDatabase()
  if (!db) throw new Error('IndexedDB is unavailable in this browser')
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      let updated = false
      const getReq = store.get(RECORD_KEY)
      getReq.onsuccess = () => {
        const current = getReq.result as StoredDeviceUnlock | undefined
        if (!current || current.id !== expected.id || current.version !== expected.version ||
            !Object.is(current.expiresAt, expected.expiresAt) || current.userId !== expected.userId ||
            Boolean(current.encrypted) !== Boolean(expected.encrypted)) return
        if (replacement) store.put(replacement, RECORD_KEY)
        else store.delete(RECORD_KEY)
        updated = true
      }
      tx.oncomplete = () => resolve(updated)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
}

function validExpiry(expiresAt: unknown, now = Date.now()): expiresAt is number {
  return typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) &&
    expiresAt > now && expiresAt <= now + MAX_LIFETIME_MS + CLOCK_SKEW_MS
}

function validDays(days: unknown): days is 1 | 7 | undefined {
  return days === undefined || days === 1 || days === 7
}

function isCurrentRecord(record: StoredDeviceUnlock): boolean {
  return record.version === 2 && validId(record.id) && typeof record.userId === 'string' &&
    validExpiry(record.expiresAt) && validDays(record.days) && (record.encrypted === null ||
      (typeof record.encrypted?.iv === 'string' && typeof record.encrypted.ciphertext === 'string'))
}

// A record we wrote ourselves that has aged past its server deadline. It is
// safe to announce to the user (it explains why the passkey is being asked
// again) and then discard.
function isExpiredRecord(record: StoredDeviceUnlock, now = Date.now()): boolean {
  return record.version === 2 && validId(record.id) && typeof record.userId === 'string' &&
    typeof record.encrypted?.iv === 'string' && typeof record.encrypted.ciphertext === 'string' &&
    validDays(record.days) &&
    typeof record.expiresAt === 'number' && Number.isSafeInteger(record.expiresAt) &&
    record.expiresAt > 0 && record.expiresAt <= now
}

async function verifyVaultWithServer(userId: string, rawKey: Uint8Array): Promise<
  { status: 'ok'; googleSub: string | null } | { status: 'rejected' | 'unavailable' }
> {
  try {
    const headers = new Headers()
    await setVaultHeadersForKey(headers, userId, rawKey)
    const requestSession = () => fetch(PASSKEY_SESSION_ENDPOINT, {
      headers,
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    let response = await requestSession()
    if (response.status === 409 || response.status === 401) {
      const conflict = await response.json().catch(() => null) as { code?: unknown } | null
      if (conflict?.code === 'vault_key_migration_required' || conflict?.code === 'vault_key_mismatch') {
        await migrateLegacyVaultKey(userId, rawKey, AbortSignal.timeout(REQUEST_TIMEOUT_MS))
        response = await requestSession()
      }
    }
    if (response.ok) {
      const payload = await response.json().catch(() => null) as { valid?: unknown; googleSub?: unknown } | null
      if (payload?.valid !== true) return { status: 'rejected' }
      return { status: 'ok', googleSub: typeof payload?.googleSub === 'string' ? payload.googleSub : null }
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) return { status: 'unavailable' }
    return { status: 'rejected' }
  } catch {
    return { status: 'unavailable' }
  }
}

function parseServerPayload(data: unknown): { id: string; userId: string; expiresAt: number; secretBytes: Uint8Array<ArrayBuffer> } | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const { id, userId, expiresAt, secret } = data as DeviceUnlockServerPayload
  if (!validId(id)) return null
  if (typeof userId !== 'string' || !userId) return null
  if (!validExpiry(expiresAt)) return null
  if (typeof secret !== 'string' || !secret) return null
  try {
    const secretBytes = decodeBase64Url(secret)
    if (secretBytes.length !== 32) {
      secretBytes.fill(0)
      return null
    }
    return { id, userId, expiresAt, secretBytes }
  } catch {
    return null
  }
}

async function revokeDeviceGrant(id: string): Promise<boolean> {
  try {
    const response = await fetch(DEVICE_UNLOCK_ENDPOINT, {
      method: 'DELETE',
      headers: { [DEVICE_UNLOCK_HEADER]: id },
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    return response.ok
  } catch {
    return false
  }
}

export interface DeviceSessionStatus {
  id: string
  expiresAt: number
  days: 1 | 7 | null
  revocationPending: boolean
}

export async function readDeviceSession(userId: string): Promise<DeviceSessionStatus | null> {
  const record = await readStoredRecord()
  if (!record || record.userId !== userId || !isCurrentRecord(record)) return null
  return { id: record.id, expiresAt: record.expiresAt, days: record.days ?? null, revocationPending: record.encrypted === null }
}

export function forgetDeviceSession(userId?: string, expectedId?: string): Promise<'revoked' | 'pending' | 'changed'> {
  sessionGeneration++
  return withDeviceSessionLock(async () => {
    const record = await readStoredRecord(true)
    if (!record || (userId && record.userId !== userId)) return 'revoked'
    if (expectedId && record.id !== expectedId) return 'changed'
    disableVaultHandoff(record.userId)
    if (!isCurrentRecord(record)) {
      await updateStoredRecord(record)
      return 'revoked'
    }
    // Commit a local disable first so a reload while offline cannot restore the vault.
    const pending = { ...record, encrypted: null }
    if (record.encrypted && !await updateStoredRecord(record, pending)) return 'changed'
    broadcastDeviceSessionChanged(record.userId)
    if (!await revokeDeviceGrant(record.id)) return 'pending'
    return await updateStoredRecord(pending) ? 'revoked' : 'changed'
  })
}

export function clearTabSession(options?: { keepCookie?: boolean; userId?: string }): Promise<void> {
  removeLegacyStorage()
  if (options?.keepCookie) {
    // Only cancel in-flight work in this tab. Another tab may already have a
    // new session, and server-issued grants are bound to their original session.
    sessionGeneration++
    return Promise.resolve()
  }
  return forgetDeviceSession(options?.userId).then(() => {}, () => {})
}

export function enableTabSession(
  days: 1 | 7,
  confirm?: (userId: string, days: 1 | 7) => Promise<void>,
): Promise<number> {
  const userId = getVaultUserId()
  const revision = getVaultRevision()
  const generation = sessionGeneration
  const isCurrent = () => generation === sessionGeneration && revision === getVaultRevision()
  const requireCurrent = () => {
    if (!isCurrent()) throw new DOMException('Device unlock cancelled', 'AbortError')
  }
  return withDeviceSessionLock(async () => {
    requireCurrent()
    if (!userId) throw new Error('Unlock the passkey vault first')
    // Check storage before prompting or replacing an existing server grant.
    await readStoredRecord(true)
    requireCurrent()
    await confirm?.(userId, days)
    requireCurrent()
    const rawKey = getVaultKey(userId)
    if (!rawKey) throw new Error('Unlock the passkey vault first')

    const id = crypto.randomUUID()
    let secretBytes: Uint8Array<ArrayBuffer> | undefined
    let record: StoredDeviceUnlock | undefined
    try {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      await setVaultHeadersForKey(headers, userId, rawKey)
      const response = await fetch(DEVICE_UNLOCK_ENDPOINT, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers,
        body: JSON.stringify({ days, id }),
      })
      if (!response.ok) throw new Error(`Failed to enable device unlock (${response.status})`)

      const payload = parseServerPayload(await response.json())
      secretBytes = payload?.secretBytes
      if (!payload || payload.id !== id || payload.userId !== userId) throw new Error('Invalid device unlock response')

      const encrypted = await encryptVaultKeyForDevice(rawKey, payload.secretBytes, id, userId, payload.expiresAt)
      requireCurrent()
      record = { version: 2, id, userId, expiresAt: payload.expiresAt, days, encrypted }
      await writeStoredRecord(record)
      requireCurrent()
      disableVaultHandoff(userId)
      broadcastDeviceSessionChanged(userId)
      return payload.expiresAt
    } catch (error) {
      // A failed response can arrive after the server has committed the grant.
      // Revoke only this attempt and leave newer browser settings alone.
      if (record) await updateStoredRecord(record).catch(() => {})
      await revokeDeviceGrant(id)
      throw error
    } finally {
      rawKey.fill(0)
      secretBytes?.fill(0)
    }
  })
}

async function restoreDeviceRecord(record: StoredDeviceUnlock, isCurrent: () => boolean, onAccountRestored?: (account: RestoredDeviceAccount) => void, onDeviceUnlockExpired?: (days: 1 | 7 | null) => void): Promise<TabSessionRestore> {
  if (!isCurrentRecord(record)) {
    // v1 records lack a server-bound grant. Discard them without restoring.
    const days = record.days ?? null
    if (isExpiredRecord(record)) {
      await updateStoredRecord(record)
      onDeviceUnlockExpired?.(days)
      return 'expired'
    }
    await updateStoredRecord(record)
    return 'missing'
  }
  if (!record.encrypted) return 'missing'

  let response: Response
  try {
    response = await fetch(DEVICE_UNLOCK_ENDPOINT, {
      headers: { [DEVICE_UNLOCK_HEADER]: record.id },
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    return 'unavailable'
  }

  if (!isCurrent()) return 'missing'
  if (response.status === 408 || response.status === 429 || response.status >= 500) return 'unavailable'
  if (!response.ok) {
    await updateStoredRecord(record)
    return 'missing'
  }

  const payload = parseServerPayload(await response.json().catch(() => null))
  let rawKey: Uint8Array<ArrayBuffer> | undefined
  try {
    if (!payload || payload.id !== record.id || payload.userId !== record.userId || payload.expiresAt !== record.expiresAt) {
      await updateStoredRecord(record)
      return 'missing'
    }
    try {
      rawKey = await decryptVaultKeyFromDevice({ ...record, encrypted: record.encrypted }, payload.secretBytes)
    } catch {
      await updateStoredRecord(record)
      return 'missing'
    }
    const check = await verifyVaultWithServer(record.userId, rawKey)
    if (check.status === 'unavailable') return 'unavailable'
    if (check.status !== 'ok') {
      await updateStoredRecord(record)
      return 'missing'
    }
    if (!isCurrent() || !validExpiry(record.expiresAt)) return 'missing'
    const latest = await readStoredRecord()
    if (!isCurrent() || latest?.id !== record.id || !latest.encrypted || !validExpiry(record.expiresAt)) return 'missing'

    // A new tab must use the saved grant independently. Sharing this key in
    // memory would bypass the grant check once the deadline passes.
    await unlockVaultWithKey(record.userId, rawKey, false)
    if (check.googleSub) onAccountRestored?.({ userId: record.userId, googleSub: check.googleSub })
    return 'restored'
  } finally {
    payload?.secretBytes.fill(0)
    rawKey?.fill(0)
  }
}

export function restoreTabSession(
  stillCurrent: () => boolean = () => true,
  onDeviceAccountRestored?: (account: RestoredDeviceAccount) => void,
  onDeviceUnlockExpired?: (days: 1 | 7 | null) => void,
): Promise<TabSessionRestore> {
  removeLegacyStorage()
  const generation = sessionGeneration
  const revision = getVaultRevision()
  const isCurrent = () => stillCurrent() && generation === sessionGeneration && revision === getVaultRevision()
  return withDeviceSessionLock(async (): Promise<TabSessionRestore> => {
    if (!isCurrent() || getVaultUserId()) return 'missing'
    const record = await readStoredRecord()
    if (!isCurrent()) return 'missing'
    if (record) return restoreDeviceRecord(record, isCurrent, onDeviceAccountRestored, onDeviceUnlockExpired)

    const handoff = await requestVaultKeyFromSiblingTab()
    if (!handoff) return 'missing'
    try {
      if (!isCurrent()) return 'missing'
      const check = await verifyVaultWithServer(handoff.userId, handoff.key)
      if (check.status === 'unavailable') return 'unavailable'
      if (check.status !== 'ok' || !isCurrent() || await readStoredRecord() || !isCurrent() || !handoffEnabled()) return 'missing'
      await unlockVaultWithKey(handoff.userId, handoff.key, false)
      return 'restored'
    } finally {
      handoff.key.fill(0)
    }
  }).catch(() => 'unavailable')
}
