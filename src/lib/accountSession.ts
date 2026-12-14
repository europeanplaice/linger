import { broadcastMessage, subscribeTabSync } from '../utils/tabSync'
import { clearSeen } from '../utils/serendipitySeen'
import { clearOAuthCredentials } from './oauthCredentials'

export const ACCOUNT_HEADER = 'X-Linger-Account'
export const AUTH_EVENT_KEY = 'linger_auth_event'
export const ACCOUNT_INVALIDATED_EVENT = 'linger-account-invalidated'
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  const h = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      hh = g; g = f; f = e; e = (d + temp1) >>> 0
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0
  }

  return h.map(word => word.toString(16).padStart(8, '0')).join('')
}

export function authEventAccountToken(account: string | null): string | null {
  if (account === null) return null
  return `tag:${sha256Hex(`linger-auth-event-v1:${account}`)}`
}

export function matchesAuthEventAccount(eventAccount: string | null, account: string | null): boolean {
  return eventAccount === authEventAccountToken(account)
}

interface AuthEvent { id: string; account: string | null; persisted?: boolean }
interface AccountSnapshot { account: string | null; clearSharedData: boolean; verifiedEmail: string | null }
let current: AccountSnapshot = { account: null, clearSharedData: true, verifiedEmail: null }
let lastAnnouncedId: string | undefined

export function accountIdentity(info: { googleSub?: string | null; email?: string | null }): string | null {
  if (info.googleSub) return `sub:${info.googleSub}`
  return info.email ? `email:${encodeURIComponent(info.email.trim().toLowerCase())}` : null
}

export function getAccountSnapshot(): AccountSnapshot { return current }

export function setActiveAccount(account: string | null, clearSharedData = false, verifiedEmail: string | null = null): void {
  const email = account ? verifiedEmail : null
  if (current.account !== account || current.verifiedEmail !== email || (!account && clearSharedData)) clearSeen()
  if (current.account === account && current.clearSharedData === clearSharedData && current.verifiedEmail === email) return
  current = { account, clearSharedData, verifiedEmail: email }
}

export function invalidateAccount(): void {
  clearOAuthCredentials()
  setActiveAccount(null)
  window.dispatchEvent(new Event(ACCOUNT_INVALIDATED_EVENT))
}

export function readAuthEvent(): AuthEvent | null {
  try {
    const value = JSON.parse(localStorage.getItem(AUTH_EVENT_KEY) ?? 'null')
    return value && typeof value.id === 'string' && (value.account === null || typeof value.account === 'string') ? value : null
  } catch { return null }
}

export function announceAccount(account: string | null): void {
  const token = authEventAccountToken(account)
  if (token !== null && readAuthEvent()?.account === token) return
  const event = { id: crypto.randomUUID(), account: token, persisted: true }
  lastAnnouncedId = event.id
  try { localStorage.setItem(AUTH_EVENT_KEY, JSON.stringify(event)) } catch { event.persisted = false }
  broadcastMessage({ type: 'AUTH_CHANGED', ...event })
}

export function subscribeAccountChanges(onChange: (event: AuthEvent) => void, onInvalidated: () => void): () => void {
  let lastId = readAuthEvent()?.id
  const receive = (event: AuthEvent | null) => {
    // An older BroadcastChannel message can arrive after a newer storage event,
    // or a BroadcastChannel message can arrive before localStorage syncs across tabs.
    // Prefer the shared record only when it holds an unseen event.
    const latest = readAuthEvent()
    if (latest && event && event.persisted !== false && latest.id !== event.id && latest.id !== lastId && latest.id !== lastAnnouncedId) {
      event = latest
    }
    if (!event || event.id === lastId) return
    lastId = event.id
    // Focus can rediscover this tab's own logout while a new login is underway.
    if (event.id === lastAnnouncedId) return
    onChange(event)
  }
  const onStorage = (event: StorageEvent) => { if (event.key === AUTH_EVENT_KEY || event.key === null) receive(readAuthEvent()) }
  const onFocus = () => { if (document.visibilityState !== 'hidden') receive(readAuthEvent()) }
  const unsubscribe = subscribeTabSync(event => { if (event.type === 'AUTH_CHANGED') receive(event) })
  window.addEventListener('storage', onStorage)
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', onFocus)
  window.addEventListener(ACCOUNT_INVALIDATED_EVENT, onInvalidated)
  return () => {
    unsubscribe()
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('focus', onFocus)
    document.removeEventListener('visibilitychange', onFocus)
    window.removeEventListener(ACCOUNT_INVALIDATED_EVENT, onInvalidated)
  }
}

// Capture once per operation, so retries retain the original account even when
// the browser's shared session cookie changes in another tab.
export function accountRequest(init?: RequestInit): { init: RequestInit; assertCurrent: () => void } {
  const snapshot = current
  const headers = new Headers(init?.headers)
  headers.set(ACCOUNT_HEADER, snapshot.account ?? 'unbound')
  return {
    init: { ...init, headers },
    assertCurrent: () => {
      if (current !== snapshot) throw new DOMException('Account changed', 'AbortError')
    },
  }
}
