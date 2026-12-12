import { accountRequest } from './accountSession'
import { decodeVaultBytes, encodeVaultBytes, openVaultValue } from '../../functions/_shared/vaultCrypto'
import { getVaultInternalUserId, getVaultLocalDerivationKey, getVaultRevision, vaultKeyHeader } from './passkeyVault'

const encoder = new TextEncoder()

// These keys share no material with the server metadata subkey. Context binds
// each encrypted record to its purpose and (for writes) its opaque entry key.
export function diaryCrypto() {
  const user = getVaultInternalUserId()
  const account = accountRequest()
  const revision = getVaultRevision()
  const material = user && getVaultLocalDerivationKey(user)
  if (!user || !material) throw new Error('Unlock the diary first')
  const salt = encoder.encode(user)
  const params = (label: string) => ({
    name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('linger/diary/v1/' + label),
  })
  const assertCurrent = () => {
    account.assertCurrent()
    if (getVaultRevision() !== revision) throw new DOMException('Vault changed', 'AbortError')
  }
  const key = async () => crypto.subtle.deriveKey(params('records'), await material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  return {
    assertCurrent,
    async entryKey(date: string) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid date')
      const mac = await crypto.subtle.deriveKey(params('locks'), await material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
      return encodeVaultBytes(new Uint8Array(await crypto.subtle.sign('HMAC', mac, encoder.encode(date))))
    },
    async seal(context: string, value: unknown) {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
        await key(), encoder.encode(JSON.stringify(value)))
      assertCurrent()
      return `v1.${encodeVaultBytes(iv)}.${encodeVaultBytes(new Uint8Array(data))}`
    },
    async open<T>(context: string, sealed: string): Promise<T> {
      const [version, iv, body, extra] = sealed.split('.')
      if (version !== 'v1' || extra !== undefined) throw new Error('Invalid envelope')
      const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decodeVaultBytes(iv), additionalData: encoder.encode(context) },
        await key(), decodeVaultBytes(body))
      assertCurrent()
      return JSON.parse(new TextDecoder().decode(data)) as T
    },
    async openServerRecord<T>(purpose: string, envelope: string) {
      assertCurrent()
      const serverKey = vaultKeyHeader(user)
      if (!serverKey) throw new Error('Vault locked')
      const result = await openVaultValue<T>(serverKey, user, purpose, envelope)
      assertCurrent()
      return result
    },
  }
}
