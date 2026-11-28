import { decodeVaultBytes } from './vaultCrypto'

export const DEVICE_UNLOCK_COOKIE = 'linger_device_unlock'
export const DEVICE_UNLOCK_PATH = '/auth/passkey/device-unlock'
const ID_PATTERN = /^[a-f0-9-]{36}$/
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/

export function validDeviceUnlockId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value)
}

export function isDeviceUnlockDuration(value: unknown): value is 1 | 7 {
  return value === 1 || value === 7
}

export interface ParsedDeviceUnlockCookie {
  id: string
  secret: string
}

export function makeDeviceUnlockCookie(
  id: string,
  secret: string,
  maxAgeSeconds: number,
  secure = true,
): string {
  const secureFlag = secure ? '; Secure' : ''
  const value = `v2.${id}.${secret}`
  return `${DEVICE_UNLOCK_COOKIE}=${encodeURIComponent(value)}; HttpOnly${secureFlag}; SameSite=Strict; Path=${DEVICE_UNLOCK_PATH}; Max-Age=${maxAgeSeconds}`
}

export function clearDeviceUnlockCookie(secure = true): string {
  const secureFlag = secure ? '; Secure' : ''
  return `${DEVICE_UNLOCK_COOKIE}=; HttpOnly${secureFlag}; SameSite=Strict; Path=${DEVICE_UNLOCK_PATH}; Max-Age=0`
}

export function parseDeviceUnlockCookie(request: Request): ParsedDeviceUnlockCookie | null {
  const header = request.headers.get('Cookie') ?? ''
  let raw: string | null = null
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    if (trimmed.slice(0, eq) !== DEVICE_UNLOCK_COOKIE) continue
    const encoded = trimmed.slice(eq + 1)
    if (!encoded) return null
    try { raw = decodeURIComponent(encoded) } catch { return null }
    break
  }
  if (!raw) return null
  const parts = raw.split('.')
  if (parts.length !== 3 || parts[0] !== 'v2') return null
  const [, id, secret] = parts
  if (!validDeviceUnlockId(id) || !SECRET_PATTERN.test(secret)) return null
  try {
    if (decodeVaultBytes(secret).length !== 32) return null
  } catch {
    return null
  }
  return { id, secret }
}
