import type { DiaryWriterService } from './diaryWriter'
import type { DriveFileMeta } from './drive'
import type { S3Config, S3Destination } from './s3Settings'

export type S3SyncState = 'pending' | 'synced' | 'failed' | 'unknown'

export interface EntrySyncStatus {
  date: string
  fileId?: string
  driveVersion?: string
  syncedVersion?: string
  state: S3SyncState
  updatedAt: string
  lastError?: string
}

export type BackfillJobState = 'queued' | 'running' | 'complete' | 'failed' | 'cancelled'

export interface BackfillJob {
  jobId: string
  state: BackfillJobState
  total: number
  completed: number
  failed: number
  failedDates: string[]
  startedAt: string
  finishedAt?: string
  workflowId: string
  error?: string
}

export interface S3WorkflowAuth {
  accessToken?: string // validated request credentials, RPC only
  expiresAt?: number
  idToken?: string
  vaultKey?: string // service RPC only; never durable workflow input
  sessionId: string
  accountKey: string
}

export interface StartBackfillInput extends S3WorkflowAuth {
  requestId: string
  scope?: string[]
}

export interface StartBackfillResult {
  job: BackfillJob
  created: boolean
}

export interface GetJobInput extends S3WorkflowAuth {
  jobId?: string
}

export interface GetEntryStatusInput extends S3WorkflowAuth {
  date: string
  requestedVersion: string
  since?: string
}

export interface SetBackupEnabledInput extends S3WorkflowAuth {
  enabled: boolean
  resetEntries?: boolean
}

export type PublicEntryStatus = 'synced' | 'pending' | 'failed' | 'unconfirmed' | 'disabled'

export interface EntryStatusResult {
  status: PublicEntryStatus
  error?: string
}

export interface MirrorEntryInput extends S3WorkflowAuth {
  date: string
  fileId?: string
  driveVersion?: string
}

export interface DeleteEntryInput extends S3WorkflowAuth {
  date: string
}

export interface MirrorResult {
  ok: boolean
  error?: string
}

// Executed only while the authenticated browser request is alive. Neither the
// credentials nor the vault key may be placed in Workflow inputs or DO storage.
export type S3BackupOperation =
  | { kind: 'settings'; config: S3Config }
  | { kind: 'start'; dates?: string[]; expected?: S3Destination }
  | { kind: 'retry' }
  | { kind: 'continue'; checkpoint?: { done: number; updatedAt: string } }
  | { kind: 'reconcile'; date: string }
  | { kind: 'finish'; id: string; outcomes: boolean[]; reasons?: (import('./s3').S3Failure | null)[] }

export type S3BackupRequest = S3WorkflowAuth & { operation: S3BackupOperation }

export interface WorkflowUsage {
  date: string
  steps: number
  budget: number
  remaining: number
}

/** RPC surface exposed by the dedicated Workflow Worker. */
export interface S3WorkflowService extends DiaryWriterService {
  backup(input: S3BackupRequest): Promise<Response>
  saveSettings(input: S3WorkflowAuth & { config: S3Config }): Promise<{ meta: DriveFileMeta; needsBackfill: boolean }>
  startBackfill(input: StartBackfillInput): Promise<StartBackfillResult>
  resetAllData(input: S3WorkflowAuth): Promise<void>
  getJob(input: GetJobInput): Promise<BackfillJob | null>
  getEntryStatus(input: GetEntryStatusInput): Promise<EntryStatusResult>
  setBackupEnabled(input: SetBackupEnabledInput): Promise<void>
  mirrorEntry(input: MirrorEntryInput): Promise<MirrorResult>
  // Awaited single-entry mirror, for callers that need a synchronous result
  // (e.g. api/s3/entry-resync's manual retry) rather than the fire-and-forget
  // workflow instance mirrorEntry schedules.
  mirrorEntryNow(input: MirrorEntryInput): Promise<MirrorResult>
  deleteEntry(input: DeleteEntryInput): Promise<MirrorResult>
  getWorkflowUsage(): Promise<WorkflowUsage>
}
