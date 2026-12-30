export interface DiaryEntry {
  date: string        // "YYYY-MM-DD"
  content: string
}

export interface DiaryExportResult {
  entries: DiaryEntry[]
  missing: string[]
  failed: { date: string; error: string }[]
}

export interface DriveFileMeta {
  appProperties?: Record<string, string>
  shared?: boolean
  ownedByMe?: boolean
  driveId?: string
  sha256Checksum?: string
  id: string
  name: string
  modifiedTime?: string
  version?: string
  mimeType?: string
  parents?: string[]
  trashed?: boolean
}

export interface DriveChange {
  fileId: string
  removed: boolean
  file?: DriveFileMeta
}

export interface ChangesResult {
  changes: DriveChange[]
  newStartPageToken: string
  reset?: boolean
}

export interface LoadedDiaryEntry {
  entry: DiaryEntry
  meta: DriveFileMeta
}

export interface BulkOperation {
  operationId: string
  kind: 'import' | 'migrate'
}

export type DiarySyncChange =
  | { type: 'DIARY_UPDATED'; date: string; version?: string; source?: 'share' }
  | { type: 'DIARY_REMOVED'; date: string }
  | { type: 'MILESTONES_UPDATED' }
  | { type: 'PREFERENCES_UPDATED' }
  | { type: 'S3_STATUS_UPDATED'; date: string }
  | { type: 'S3_SETTINGS_UPDATED' }
  | { type: 'S3_BACKFILL_PROGRESS'; progress: BackfillProgress | null; lastSyncError?: string | null; lastSyncErrorAt?: string | null }
  | { type: 'PASSKEYS_UPDATED'; action: 'added' | 'renamed' | 'deleted' }
  | { type: 'FOLDER_CHANGED' }
  | { type: 'FOLDER_SHARING_UPDATED'; sharing: DiaryFolderSharing }
  | ({ type: 'BULK_OPERATION_STARTED' } & BulkOperation)
  | ({ type: 'BULK_OPERATION_FINISHED'; count: number } & BulkOperation)

export type DiarySocketEvent =
  | DiarySyncChange
  | { type: 'SESSION_REVOKED' }
  | { type: 'EDITING_PRESENCE'; dates: string[] }
  | { type: 'CONNECTED_SESSIONS'; count: number }
  | { type: 'BULK_OPERATIONS_ACTIVE'; operations: BulkOperation[] }

export type DiarySocketClientMessage =
  | { type: 'PREFERENCES_UPDATED' }
  | { type: 'EDITING_STATE'; date: string | null }
  | { type: 'BULK_STATE'; operationId: string; kind: 'import' | 'migrate'; state: 'started' | 'finished'; count?: number }
  | { type: 'SHARE_APPENDED'; date: string }
  | { type: 'FOLDER_SHARING_REPORT'; sharing: DiaryFolderSharing }

export type StorageMode = 'drive' | 'local'

// Self-hosted S3 mirror connection (see self-hosted/aws-s3/). Stored per-user in
// Drive, not in linger's own infra — linger holds no AWS credentials for this.
// Progress of the one-time initial backfill (or a retry of just its failed
// entries). `failed` holds the dates that errored on the most recent run;
// `finishedAt` is absent while still running.
export interface BackfillProgress {
  reasons?: Record<string, import('../functions/_shared/s3').S3Failure>
  remaining?: string[]
  total: number
  done: number
  failed: string[]
  finishedAt?: string // ISO timestamp
  updatedAt?: string // ISO timestamp
}

export interface S3Settings {
  lastSyncErrorDate?: string
  enabled: boolean
  roleArn: string
  bucket: string
  region: string
  lastSyncError?: string
  lastSyncErrorAt?: string // ISO timestamp
  backfillProgress?: BackfillProgress
}

// The browser checks S3 object metadata against the current Drive identity.
// Unverified means no reliable check succeeded. Unconfirmed means the check
// succeeded but could not establish that the current version was backed up.
export type S3EntrySyncStatus = 'disabled' | 'pending' | 'synced' | 'failed' | 'backfilling' | 'unconfirmed' | 'unverified'

export interface S3EntryStatusResult {
  status: S3EntrySyncStatus
  error?: string
  staleVersion?: boolean
}

export interface DriveRevisionMeta {
  id: string
  modifiedTime: string
  size?: string
}

export interface Milestone {
  id: string
  label: string
  date: string   // YYYY-MM-DD
  showBadge?: boolean
  emoji?: string       // custom emoji, default 🎀
  yearUnknown?: boolean // legacy monthDay, stored with placeholder year 2000
  recurring?: boolean  // false = one-time; true/undefined = yearly (shows Nth year)
}

export function editMilestone(a: Milestone, label: string, date: string, emoji?: string, recurring?: boolean): Milestone {
  const next = { ...a, label, date, ...(emoji ? { emoji } : {}), ...(recurring !== undefined ? { recurring } : {}) }
  if (a.date !== date) delete next.yearUnknown
  return next
}

export const MAX_MILESTONES = 50
export const MAX_MILESTONE_BADGES = 5
export const MAX_MILESTONE_LABEL_LENGTH = 100

function hasValidMilestoneFields(v: unknown): v is {
  id: string
  label: string
  showBadge?: boolean
  emoji?: string
  recurring?: boolean
} {
  const a = v as Milestone
  return typeof v === 'object' && v !== null
    && typeof a.id === 'string'
    && typeof a.label === 'string'
    && (a.showBadge === undefined || typeof a.showBadge === 'boolean')
    && (a.emoji === undefined || typeof a.emoji === 'string')
    && (a.yearUnknown === undefined || typeof a.yearUnknown === 'boolean')
    && (a.recurring === undefined || typeof a.recurring === 'boolean')
}

function isValidMilestoneDate(date: unknown): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const [year, month, day] = date.split('-').map(Number)
  const parsed = new Date(year, month - 1, day)
  return parsed.getFullYear() === year
    && parsed.getMonth() === month - 1
    && parsed.getDate() === day
}

export function isMilestone(v: unknown): v is Milestone {
  return hasValidMilestoneFields(v)
    && isValidMilestoneDate((v as { date?: unknown }).date)
}

export function normalizeMilestone(v: unknown): Milestone | null {
  if (!hasValidMilestoneFields(v)) return null
  const candidate = v as {
    yearUnknown?: boolean
    id: string
    label: string
    date?: unknown
    monthDay?: unknown
    showBadge?: boolean
    emoji?: string
    recurring?: boolean
  }
  if (isValidMilestoneDate(candidate.date)) {
    return {
      id: candidate.id,
      label: candidate.label,
      date: candidate.date,
      ...(candidate.yearUnknown && candidate.date.startsWith('2000-') ? { yearUnknown: true } : {}),
      ...(candidate.showBadge === undefined ? {} : { showBadge: candidate.showBadge }),
      ...(candidate.emoji === undefined ? {} : { emoji: candidate.emoji }),
      ...(candidate.recurring === undefined ? {} : { recurring: candidate.recurring }),
    }
  }
  if (typeof candidate.monthDay !== 'string' || !/^\d{2}-\d{2}$/.test(candidate.monthDay)) {
    return null
  }
  // Legacy records did not retain a year. Use a leap year so 02-29 remains valid.
  const legacyDate = `2000-${candidate.monthDay}`
  if (!isValidMilestoneDate(legacyDate)) return null
  return {
    id: candidate.id,
    label: candidate.label,
    date: legacyDate,
    yearUnknown: true,
    ...(candidate.showBadge === undefined ? {} : { showBadge: candidate.showBadge }),
    ...(candidate.emoji === undefined ? {} : { emoji: candidate.emoji }),
    ...(candidate.recurring === undefined ? {} : { recurring: candidate.recurring }),
  }
}

export function normalizeMilestones(v: unknown): Milestone[] {
  if (!Array.isArray(v)) return []
  const result: Milestone[] = []
  let enabledBadges = 0

  for (const value of v) {
    if (result.length >= MAX_MILESTONES) break
    const milestone = normalizeMilestone(value)
    if (!milestone) continue
    if (milestone.showBadge !== false) {
      if (enabledBadges >= MAX_MILESTONE_BADGES) {
        result.push({ ...milestone, showBadge: false })
        continue
      }
      enabledBadges += 1
    }
    result.push(milestone)
  }

  return result
}


export interface MilestoneProximity {
  id: string
  label: string
  date: string
  distance: number
  emoji?: string
  recurring?: boolean
  nthYear?: number  // computed: how many years since the milestone date (only for recurring)
}

export type DiaryFolderSharing = 'private' | 'shared' | 'unknown'
