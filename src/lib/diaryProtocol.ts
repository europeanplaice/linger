import type { DiaryFolderSharing, DiarySocketClientMessage, DiarySyncChange } from '../types'

export type PublicChange = Exclude<DiarySyncChange, { type: 'DIARY_UPDATED' | 'DIARY_REMOVED' | 'S3_STATUS_UPDATED' | 'S3_BACKFILL_PROGRESS' }>
  | { type: 'SEALED_BACKUP'; payload: string }

// The coordinator can compare entry keys but cannot open any of these envelopes.
export const SEALED = /^v1\.[\w-]{16}\.[\w-]{22,12288}$/
export const ENTRY_KEY = /^[\w-]{43}$/
export const WRITE_LEASE_MS = 60_000
export const MAX_WS_CLIENT_MESSAGE_BYTES = 512
export const MAX_WS_WRITE_RPC_BYTES = 16_384
export const BULK_ID_RE = /^[0-9a-f-]{36}$/
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/

export async function deletionReceipt(pending: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pending))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

export type WriteCommand =
  | { action: 'inspect' }
  | { action: 'retire'; entryKey: string; pending: string; newKey: string; hint: string; event: string | null }
  | { action: 'hint'; entryKey: string }
  | { action: 'acquire'; entryKey: string }
  | ({ entryKey: string; lease: string } & (
      | { action: 'stage'; pending: string }
      | { action: 'finish'; hint: string | null; event: string | null; keep?: true }
      | { action: 'rollover'; hint: string | null; event: string | null }
      | { action: 'release' }
    ))

export type WriteReply =
  | { status: 'busy' | 'stale' }
  | { status: 'legacy'; entryKey: string; pending: string }
  | {
      status: 'ok'; lease?: string; pending?: string; hint?: string; entries?: string[]; active?: boolean
      deletionGeneration?: number; keptDeletion?: string; generations?: Record<string, number>
      folder?: string | null; directFinish?: boolean; rollover?: boolean; writeEpoch?: number
    }

export type DiarySocketWriteRpc = {
  type: 'WRITE_CMD'
  id: string
  command: WriteCommand
}

export function parseCommand(value: unknown): WriteCommand | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { action, entryKey, lease, pending, event, hint, newKey, keep } = value as Record<string, unknown>
  const size = Object.keys(value).length
  if (action === 'inspect' && size === 1) return { action }
  if (typeof entryKey !== 'string' || !ENTRY_KEY.test(entryKey)) return null
  if ((action === 'hint' || action === 'acquire') && size === 2) return { action, entryKey }
  if (action === 'retire' && size === 6 && typeof pending === 'string' && SEALED.test(pending)
    && typeof newKey === 'string' && ENTRY_KEY.test(newKey) && typeof hint === 'string' && SEALED.test(hint)
    && (event === null || (typeof event === 'string' && event.length <= 512 && SEALED.test(event)))) {
    return { action, entryKey, pending, newKey, hint, event }
  }
  if (typeof lease !== 'string' || !UUID.test(lease)) return null
  if (action === 'release' && size === 3) return { action, entryKey, lease }
  if (action === 'stage' && size === 4 && typeof pending === 'string' && SEALED.test(pending)) return { action, entryKey, lease, pending }
  if (action === 'finish'
    && (hint === null || (typeof hint === 'string' && SEALED.test(hint)))
    && (event === null || (typeof event === 'string' && event.length <= 512 && SEALED.test(event)))) {
    if (size === 5 && keep === undefined) return { action, entryKey, lease, hint, event }
    if (size === 6 && keep === true && hint && event) return { action, entryKey, lease, hint, event, keep }
  }
  if (action === 'rollover' && size === 5
    && (hint === null || (typeof hint === 'string' && SEALED.test(hint)))
    && (event === null || (typeof event === 'string' && event.length <= 512 && SEALED.test(event)))) {
    return { action, entryKey, lease, hint, event }
  }
  return null
}

export function parseSocketWriteRpc(raw: string): DiarySocketWriteRpc | null {
  if (!raw || raw.length > MAX_WS_WRITE_RPC_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const msg = parsed as Record<string, unknown>
  if (Object.keys(msg).length !== 3 || msg.type !== 'WRITE_CMD') return null
  if (typeof msg.id !== 'string' || !UUID.test(msg.id)) return null
  const command = parseCommand(msg.command)
  if (!command) return null
  return { type: 'WRITE_CMD', id: msg.id, command }
}

function isValidSharing(value: unknown): value is DiaryFolderSharing {
  return value === 'private' || value === 'shared' || value === 'unknown'
}

export function parseSocketClientMessage(raw: string): DiarySocketClientMessage | null {
  if (!raw || raw === 'ping' || raw.length > MAX_WS_CLIENT_MESSAGE_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) return null
  const msg = parsed as Record<string, unknown>
  if (msg.type === 'EDITING_STATE') {
    if (msg.date === null || (typeof msg.date === 'string' && SEALED.test(msg.date))) {
      return { type: 'EDITING_STATE', date: msg.date }
    }
    return null
  }
  if (msg.type === 'BULK_STATE') {
    if ((msg.kind === 'import' || msg.kind === 'migrate') && typeof msg.operationId === 'string' && BULK_ID_RE.test(msg.operationId)
      && (msg.state === 'started' || msg.state === 'finished')) {
      const count = typeof msg.count === 'number' && Number.isFinite(msg.count) ? Math.max(0, Math.floor(msg.count)) : undefined
      return { type: 'BULK_STATE', operationId: msg.operationId, kind: msg.kind, state: msg.state, ...(count !== undefined ? { count } : {}) }
    }
    return null
  }
  if (msg.type === 'PREFERENCES_UPDATED') return { type: 'PREFERENCES_UPDATED' }
  if (msg.type === 'SHARE_APPENDED') {
    if (typeof msg.date === 'string' && SEALED.test(msg.date)) {
      return { type: 'SHARE_APPENDED', date: msg.date }
    }
    return null
  }
  if (msg.type === 'FOLDER_SHARING_REPORT') {
    if (isValidSharing(msg.sharing)) {
      return { type: 'FOLDER_SHARING_REPORT', sharing: msg.sharing }
    }
    return null
  }
  return null
}
