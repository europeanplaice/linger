export const DRIVE_KEEPALIVE_MAX_BYTES = 60_000

/**
 * Use `fetch(..., { keepalive: true })` for Drive writes within the browser's
 * 64 KiB keepalive body budget when keepalive is requested (e.g. local-first
 * background sync or pagehide flush).
 */
export function shouldUseKeepaliveForSave(contentBytes: number, requestedKeepalive?: boolean): boolean {
  return Boolean(requestedKeepalive) && contentBytes >= 0 && contentBytes <= DRIVE_KEEPALIVE_MAX_BYTES
}

export type DriveSyncBadgeState = 'synced' | 'pending' | 'failed' | 'conflict'

export interface DriveBadgeInput {
  localCommitted: boolean
  driveSyncing: boolean
  driveSynced: boolean
  hasConflict: boolean
  syncFailed: boolean
  isOnline: boolean
}

/**
 * Resolves the Google Drive badge state for the active entry.
 * Priority: conflict > online sync failure > syncing/pending > synced.
 */
export function resolveDriveSyncBadgeState(input: DriveBadgeInput): DriveSyncBadgeState {
  if (input.hasConflict) return 'conflict'
  if (input.syncFailed && input.isOnline) return 'failed'
  if (input.driveSyncing || (input.localCommitted && !input.driveSynced)) return 'pending'
  if (input.driveSynced) return 'synced'
  return 'pending'
}

// A listing cannot establish whether a draft exists. While the body or
// draft is unresolved, retain only the logo, never the previous check.
export function driveBadgeForFrame(
  wasSynced: boolean, waiting: boolean, ready: DriveSyncBadgeState | null,
) {
  if (waiting) return wasSynced ? 'loading' : null
  return ready === 'conflict' ? null : ready
}

/**
 * Policy A: Warn on tab close (`beforeunload`) only when there are edits not yet
 * committed to encrypted local storage, or an unresolved conflict.
 */
export function shouldWarnBeforeUnload(input: {
  hasUncommittedLocalEdits: boolean
  hasConflict: boolean
}): boolean {
  return input.hasUncommittedLocalEdits || input.hasConflict
}

/**
 * CAS guard for deleting a local draft after a Drive write settles: only delete
 * if the stored draft still matches the exact `(content, savedAt)` snapshot.
 */
export function matchesDraftCas(
  draft: { content: string; savedAt: number } | null | undefined,
  expectedContent: string,
  expectedSavedAt: number,
): boolean {
  return Boolean(draft && draft.content === expectedContent && draft.savedAt === expectedSavedAt)
}
