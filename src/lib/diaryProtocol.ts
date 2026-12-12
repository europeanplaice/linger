import type { DiarySyncChange } from '../types'

export type PublicChange = Exclude<DiarySyncChange, { type: 'DIARY_UPDATED' | 'DIARY_REMOVED' | 'S3_STATUS_UPDATED' | 'S3_BACKFILL_PROGRESS' }>
  | { type: 'SEALED_BACKUP'; payload: string }

// The coordinator can compare entry keys but cannot open any of these envelopes.
export const SEALED = /^v1\.[\w-]{16}\.[\w-]{22,12288}$/
export const ENTRY_KEY = /^[\w-]{43}$/
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/

export type WriteCommand =
  | { action: 'inspect' }
  | { action: 'retire'; entryKey: string; pending: string; newKey: string; hint: string; event: string | null }
  | { action: 'hint'; entryKey: string }
  | { action: 'acquire'; entryKey: string }
  | ({ entryKey: string; lease: string } & (
      | { action: 'stage'; pending: string }
      | { action: 'finish'; hint: string | null; event: string | null }
      | { action: 'release' }
    ))

export type WriteReply =
  | { status: 'busy' | 'stale' }
  | { status: 'legacy'; entryKey: string; pending: string }
  | { status: 'ok'; lease?: string; pending?: string; hint?: string; entries?: string[]; active?: boolean }

export function parseCommand(value: unknown): WriteCommand | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { action, entryKey, lease, pending, event, hint, newKey } = value as Record<string, unknown>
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
  if (action === 'finish' && size === 5
    && (hint === null || (typeof hint === 'string' && SEALED.test(hint)))
    && (event === null || (typeof event === 'string' && event.length <= 512 && SEALED.test(event)))) {
    return { action, entryKey, lease, hint, event }
  }
  return null
}
