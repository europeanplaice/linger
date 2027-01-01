// A browser-local hint to prevent accidental creation of a second vault.
// Never send this history to the server or use it as proof of identity.
const LEGACY_PREFIX = 'linger_passkey_registered_v1:'
const PREFIX = 'linger_passkey_registered_v2:'
const KEY_DB_NAME = 'linger_local_hints'
const KEY_STORE_NAME = 'keys'
const HMAC_KEY_ID = 'passkey-registration-hint-hmac-v1'
export const PASSKEY_REGISTRATION_HISTORY_PREFIX = PREFIX

export function isPasskeyRegistrationHistoryKey(key: string | null): boolean {
  return key === null || key.startsWith(PREFIX) || key.startsWith(LEGACY_PREFIX)
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('')
}

function openHintDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise(resolve => {
    try {
      const request = indexedDB.open(KEY_DB_NAME, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(KEY_STORE_NAME)) {
          db.createObjectStore(KEY_STORE_NAME)
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function getOrCreateHmacKey(): Promise<CryptoKey | null> {
  const db = await openHintDb()
  if (!db) return null
  try {
    const existing = await new Promise<CryptoKey | null>(resolve => {
      try {
        const tx = db.transaction(KEY_STORE_NAME, 'readonly')
        const req = tx.objectStore(KEY_STORE_NAME).get(HMAC_KEY_ID)
        req.onsuccess = () => resolve(req.result instanceof CryptoKey ? req.result : null)
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
    if (existing) return existing
    const generated = await crypto.subtle.generateKey(
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign'],
    )
    const stored = await new Promise<boolean>(resolve => {
      try {
        const tx = db.transaction(KEY_STORE_NAME, 'readwrite')
        const req = tx.objectStore(KEY_STORE_NAME).put(generated, HMAC_KEY_ID)
        req.onsuccess = () => resolve(true)
        req.onerror = () => resolve(false)
      } catch {
        resolve(false)
      }
    })
    return stored ? generated : null
  } catch {
    return null
  } finally {
    try { db.close() } catch { /* Ignore close errors. */ }
  }
}

async function legacyHistoryKey(email: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${LEGACY_PREFIX}${email.trim().toLowerCase()}`)
  return LEGACY_PREFIX + toHex(await crypto.subtle.digest('SHA-256', bytes))
}

async function historyKey(email: string): Promise<{ key: string; hmacBacked: boolean }> {
  const normalized = email.trim().toLowerCase()
  const hmacKey = await getOrCreateHmacKey()
  if (hmacKey) {
    const bytes = new TextEncoder().encode(`${PREFIX}${normalized}`)
    const mac = await crypto.subtle.sign('HMAC', hmacKey, bytes)
    return { key: PREFIX + toHex(mac), hmacBacked: true }
  }
  return { key: await legacyHistoryKey(normalized), hmacBacked: false }
}

export function hasAnyRegisteredPasskey(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if ((key?.startsWith(PREFIX) || key?.startsWith(LEGACY_PREFIX)) && localStorage.getItem(key) === '1') return true
    }
    return false
  } catch {
    return false
  }
}

export async function hasRegisteredPasskey(email: string): Promise<boolean> {
  try {
    const { key, hmacBacked } = await historyKey(email)
    if (localStorage.getItem(key) === '1') return true
    if (hmacBacked) {
      const legacy = await legacyHistoryKey(email)
      if (localStorage.getItem(legacy) === '1') {
        localStorage.setItem(key, '1')
        localStorage.removeItem(legacy)
        return true
      }
    }
    return false
  } catch {
    return false
  }
}

export async function rememberPasskeyRegistration(email: string): Promise<void> {
  if (!email.trim()) return
  try {
    const { key, hmacBacked } = await historyKey(email)
    localStorage.setItem(key, '1')
    if (hmacBacked) {
      localStorage.removeItem(await legacyHistoryKey(email))
    }
  } catch {
    /* Unavailable browser storage must not prevent sign-in or recovery. */
  }
}
