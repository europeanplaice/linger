import { handoffCipher, handoffKeys, isHandoffPoint } from './handoffCrypto'
import { canHandOffVault, disableVaultHandoff, getVaultHandoffKey, getVaultRevision, getVaultUserId, setVaultKeyHeader } from './passkeyVault'

const CHANNEL_NAME = 'linger_vault_handoff'

const HANDOFF_SETTING = 'linger_tab_handoff'
const CHECK_TIMEOUT = 5_000

export function handoffEnabled(): boolean {
  try { return localStorage.getItem(HANDOFF_SETTING) !== 'off' } catch { return false }
}

export function setHandoffEnabled(enabled: boolean): void {
  localStorage.setItem(HANDOFF_SETTING, enabled ? 'on' : 'off')
}

// New message types keep older tabs from responding with an unwrapped key.
type Bytes = Uint8Array<ArrayBuffer>
type VaultHandoffMessage =
  | { type: 'HANDOFF_REQUEST'; requestId: string; publicKey: Bytes }
  | { type: 'HANDOFF_CHECKING'; requestId: string }
  | { type: 'HANDOFF_RESPONSE'; requestId: string; userId: string; publicKey: Bytes; iv: Bytes; ciphertext: Bytes }
  | { type: 'VAULT_LOCKED'; userId?: string }
  | { type: 'DEVICE_SESSION_CHANGED'; userId: string }

export interface VaultHandoffHandlers {
  respondToRequests?: boolean
  onLocked?: () => void
  onDeviceSessionChanged?: () => void
}

function openChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null
  try {
    return new BroadcastChannel(CHANNEL_NAME)
  } catch {
    return null
  }
}

export function broadcastVaultLock(userId?: string): void {
  const channel = openChannel()
  if (!channel) return
  try {
    channel.postMessage({ type: 'VAULT_LOCKED', ...(userId ? { userId } : {}) } satisfies VaultHandoffMessage)
  } catch { /* Ignore closed or unavailable channel. */ } finally {
    channel.close()
  }
}

export function broadcastDeviceSessionChanged(userId: string): void {
  const channel = openChannel()
  if (!channel) return
  try {
    channel.postMessage({ type: 'DEVICE_SESSION_CHANGED', userId } satisfies VaultHandoffMessage)
  } catch { /* Ignore closed or unavailable channel. */ } finally {
    channel.close()
  }
}

async function respond(channel: BroadcastChannel, requestId: string, peer: Bytes) {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return
  const userId = getVaultUserId()
  if (!userId || !canHandOffVault(userId) || !handoffEnabled()) return
  const revision = getVaultRevision()
  const current = () => revision === getVaultRevision() && canHandOffVault(userId) && handoffEnabled()
  channel.postMessage({ type: 'HANDOFF_CHECKING', requestId } satisfies VaultHandoffMessage)

  // Check the current cookie with the server metadata subkey before copying
  // the master key. A locked, switched or expired session cannot respond.
  const headers = new Headers()
  setVaultKeyHeader(headers, userId)
  const response = await fetch('/auth/passkey/session', {
    credentials: 'include', cache: 'no-store', redirect: 'error', headers,
    signal: AbortSignal.timeout(CHECK_TIMEOUT),
  })
  if (!response.ok) { await response.body?.cancel(); return }
  const session = await response.json() as { valid?: unknown } | null
  if (session?.valid !== true || !current()) return
  const { privateKey, publicKey } = await handoffKeys()
  const cipher = await handoffCipher(privateKey, peer, requestId, userId)
  if (!current()) return
  const key = getVaultHandoffKey(userId)
  if (!key) return
  try {
    const sealed = await cipher.encrypt(key)
    if (current()) channel.postMessage({
      type: 'HANDOFF_RESPONSE', requestId, userId, publicKey, ...sealed,
    } satisfies VaultHandoffMessage)
  } finally {
    key.fill(0)
  }
}

export function subscribeVaultHandoff(handlers: VaultHandoffHandlers): () => void {
  const channel = openChannel()
  if (!channel) return () => {}

  const onMessage = (event: MessageEvent<unknown>) => {
    const data = event.data as Partial<VaultHandoffMessage> | null | undefined
    if (!data || typeof data !== 'object') return

    if (data.type === 'HANDOFF_REQUEST' && handlers.respondToRequests &&
        typeof data.requestId === 'string' && data.requestId.length === 36 && isHandoffPoint(data.publicKey)) {
      void respond(channel, data.requestId, data.publicKey).catch(() => {})
      return
    }

    if (data.type === 'VAULT_LOCKED') {
      if (typeof data.userId === 'string' && getVaultUserId() !== data.userId) return
      handlers.onLocked?.()
      return
    }

    if (data.type === 'DEVICE_SESSION_CHANGED') {
      if (typeof data.userId === 'string') disableVaultHandoff(data.userId)
      handlers.onDeviceSessionChanged?.()
    }
  }

  channel.addEventListener('message', onMessage)
  return () => {
    channel.removeEventListener('message', onMessage)
    channel.close()
  }
}

/**
 * Requests the in-memory vault key from another open same-origin Linger tab.
 * Callers must verify the returned key against `/auth/passkey/session` and zero
 * `key` in a `finally` block.
 */
export async function requestVaultKeyFromSiblingTab(
  timeoutMs = 120,
): Promise<{ userId: string; key: Uint8Array<ArrayBuffer> } | null> {
  if (!handoffEnabled() || typeof BroadcastChannel === 'undefined') return null
  const keys = await handoffKeys().catch(() => null)
  if (!keys) return null
  const channel = openChannel()
  if (!channel) return null

  const requestId = crypto.randomUUID()
  return new Promise(resolve => {
    let settled = false
    const finish = (result: { userId: string; key: Uint8Array<ArrayBuffer> } | null) => {
      if (settled) { result?.key.fill(0); return }
      settled = true
      clearTimeout(timer)
      channel.removeEventListener('message', onMessage)
      channel.close()
      resolve(result)
    }

    let checking = false
    const onMessage = (event: MessageEvent<unknown>) => {
      const data = event.data as Partial<VaultHandoffMessage> | null
      if (!data || typeof data !== 'object') return
      if (data.type === 'VAULT_LOCKED' || data.type === 'DEVICE_SESSION_CHANGED' || !handoffEnabled()) {
        finish(null)
        return
      }
      if (data.type === 'HANDOFF_CHECKING' && data.requestId === requestId && !checking) {
        // Keep the no-sibling path short. Only wait for the network once.
        checking = true
        clearTimeout(timer)
        timer = setTimeout(() => finish(null), CHECK_TIMEOUT)
        return
      }
      if (data.type !== 'HANDOFF_RESPONSE' || data.requestId !== requestId) return
      const { userId, publicKey, iv, ciphertext } = data
      if (typeof userId !== 'string' || !userId || !isHandoffPoint(publicKey) ||
          !(iv instanceof Uint8Array) || iv.length !== 12 ||
          !(ciphertext instanceof Uint8Array) || ciphertext.length !== 48) return

      void handoffCipher(keys.privateKey, publicKey, requestId, userId)
        .then(cipher => cipher.decrypt(iv, ciphertext))
        .then(key => {
          if (!handoffEnabled()) { key.fill(0); finish(null) }
          else finish({ userId, key })
        }).catch(() => {}) // Ignore invalid messages and allow another sender.
    }

    let timer = setTimeout(() => finish(null), timeoutMs)
    channel.addEventListener('message', onMessage)
    try {
      channel.postMessage({ type: 'HANDOFF_REQUEST', requestId, publicKey: keys.publicKey } satisfies VaultHandoffMessage)
    } catch {
      finish(null)
    }
  })
}
