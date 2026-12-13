// Both sides generate a fresh P-256 pair per exchange. Only the public points
// and an authenticated ciphertext cross the channel. This protects passive
// listeners, not arbitrary code running in an unlocked origin.
const ECDH = { name: 'ECDH', namedCurve: 'P-256' }
type Bytes = Uint8Array<ArrayBuffer>

export async function handoffKeys() {
  const pair = await crypto.subtle.generateKey(ECDH, false, ['deriveBits'])
  return {
    privateKey: pair.privateKey,
    publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
  }
}

export function isHandoffPoint(value: unknown): value is Bytes {
  return value instanceof Uint8Array && value.length === 65 && value[0] === 4
}

export async function handoffCipher(privateKey: CryptoKey, point: Bytes, requestId: string, userId: string) {
  const peer = await crypto.subtle.importKey('raw', point, ECDH, false, [])
  const additionalData = new TextEncoder().encode(JSON.stringify(['linger/handoff/v2', requestId, userId]))
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256))
  let key: CryptoKey
  try {
    const ikm = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
    key = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: additionalData },
      ikm,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
  } finally {
    shared.fill(0)
  }
  return {
    async encrypt(raw: Bytes) {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, raw)
      return { iv, ciphertext: new Uint8Array(ciphertext) }
    },
    async decrypt(iv: Bytes, ciphertext: Bytes) {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, ciphertext))
    },
  }
}
