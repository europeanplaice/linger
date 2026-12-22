export type SyncBadgeStatus =
  | 'synced'
  | 'pending'
  | 'failed'
  | 'backfilling'
  | 'unconfirmed'
  | 'unverified'

export type SyncBadgeDirection = 'read' | 'write'

export type SyncBadgeStatusIconKey = 'synced' | 'failed' | 'read' | 'write' | 'conflict' | 'unconfirmed' | 'unverified' | null

/**
 * Resolves the single mutually-exclusive icon shown inside `.editor-meta-badge-status`.
 * Terminal states (`synced`, `failed`, `unconfirmed`, `unverified`/`conflict`) take precedence over transfer `direction`.
 */
export function resolveSyncBadgeStatusIcon(
  status: SyncBadgeStatus,
  direction?: SyncBadgeDirection,
  isConflict?: boolean,
): SyncBadgeStatusIconKey {
  if (status === 'synced') return 'synced'
  if (status === 'failed') return 'failed'
  if (status === 'unconfirmed') return 'unconfirmed'
  if (status === 'unverified') return isConflict ? 'conflict' : 'unverified'
  if ((status === 'pending' || status === 'backfilling') && (direction === 'read' || direction === 'write')) {
    return direction
  }
  return null
}

export type SaveStatusIconKind = 'saving' | 'device' | 'saved' | 'error' | 'dot'

/**
 * Resolves the icon slot kind for `SaveStatusSlot` so in-phase transitions
 * (e.g. `offline` pending -> `offlineSaved`) animate cleanly.
 */
export function resolveSaveStatusIconKind(
  savePhase: string,
  offlineSaved: boolean,
): SaveStatusIconKind {
  if (savePhase === 'saving') return 'saving'
  if (savePhase === 'local' || offlineSaved) return 'device'
  if (savePhase === 'saved') return 'saved'
  if (savePhase === 'error' || savePhase === 'draft-error') return 'error'
  return 'dot'
}

export type SaveActionIconKind = 'folder' | 'cloud' | null

/**
 * Resolves the leading icon for `SaveActionSlot` based on action and storage mode.
 */
export function resolveSaveActionIconKind(
  saveAction: 'save' | 'save-now' | 'retry',
  localMode: boolean,
): SaveActionIconKind {
  if (saveAction !== 'save') return null
  return localMode ? 'folder' : 'cloud'
}
