import { getVaultLocalDerivationKey } from './passkeyVault'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

export const PASSKEY_NAME_ENVELOPE_PREFIX = 'v1.'
const MIN_ENVELOPE_LENGTH = 40
const MAX_ENVELOPE_LENGTH = 4096

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid encoding')
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4))
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0))
  if (encodeBase64Url(bytes) !== value) throw new Error('Invalid encoding')
  return bytes
}

function additionalData(userId: string, credentialId: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(encoder.encode(JSON.stringify(['linger-passkey-name', 1, userId, credentialId])))
}

async function derivePasskeyNameKey(userId: string): Promise<CryptoKey> {
  const materialPromise = getVaultLocalDerivationKey(userId)
  if (!materialPromise) throw new Error('Passkey vault is locked')
  const material = await materialPromise
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(userId),
      info: encoder.encode('linger-passkey-name/v1'),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export function isClientPasskeyNameEnvelope(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(PASSKEY_NAME_ENVELOPE_PREFIX)
    || value.length < MIN_ENVELOPE_LENGTH || value.length > MAX_ENVELOPE_LENGTH) {
    return false
  }
  const parts = value.split('.')
  return parts.length === 3 && /^[A-Za-z0-9_-]+$/.test(parts[1]) && /^[A-Za-z0-9_-]+$/.test(parts[2])
}

const PASSKEY_NAME_PAD_BLOCK = 256

/**
 * Encrypts a passkey display label with a browser-only HKDF subkey derived from
 * the unlocked master key so the server never sees or can decrypt the label.
 */
export async function sealPasskeyName(userId: string, credentialId: string, name: string): Promise<string> {
  const trimmed = name.trim()
  if (!userId || !credentialId || !trimmed || trimmed.length > 80) {
    throw new Error('Invalid passkey name')
  }
  const key = await derivePasskeyNameKey(userId)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const raw = encoder.encode(JSON.stringify({ name: trimmed }))
  const target = Math.ceil(raw.length / PASSKEY_NAME_PAD_BLOCK) * PASSKEY_NAME_PAD_BLOCK
  const plaintext = new Uint8Array(target)
  plaintext.set(raw)
  plaintext.fill(0x20, raw.length)
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: additionalData(userId, credentialId) },
    key,
    plaintext,
  )
  return `${PASSKEY_NAME_ENVELOPE_PREFIX}${encodeBase64Url(iv)}.${encodeBase64Url(new Uint8Array(ciphertext))}`
}

export async function openPasskeyName(userId: string, credentialId: string, envelope: string): Promise<string | undefined> {
  if (!userId || !credentialId || !isClientPasskeyNameEnvelope(envelope)) return undefined
  const parts = envelope.split('.')
  try {
    const iv = decodeBase64Url(parts[1])
    const ciphertext = decodeBase64Url(parts[2])
    if (iv.length !== 12 || ciphertext.length < 16) return undefined
    const key = await derivePasskeyNameKey(userId)
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: additionalData(userId, credentialId) },
      key,
      ciphertext,
    )
    const parsed = JSON.parse(decoder.decode(plaintext)) as { name?: unknown }
    return typeof parsed?.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined
  } catch {
    return undefined
  }
}
