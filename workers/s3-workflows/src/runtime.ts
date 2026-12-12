import type { WorkflowStep, WorkflowStepConfig } from 'cloudflare:workers'
import { NonRetryableError } from 'cloudflare:workflows'
import type { SessionData } from '../../../functions/_shared/session'
import { getSession, getSessionByStorageId, getValidAccessToken, getValidIdToken, invalidateFolderScopedS3Cache } from '../../../functions/_shared/session'
import {
  findEntryMeta,
  findJsonFile,
  readJsonFile,
} from '../../../functions/_shared/drive'
import { isAtLeast, safeProviderCode } from '../../../functions/_shared/s3'
import type { GetEntryStatusInput, GetJobInput, MirrorResult, S3WorkflowAuth } from '../../../functions/_shared/s3Workflow'
import type { WorkflowEnv } from './types'
import type { S3SyncIndex } from './syncIndex'
import type { DiaryWriterAuth } from '../../../functions/_shared/diaryWriter'

export interface S3Config {
  enabled: boolean
  roleArn: string
  bucket: string
  region: string
}

const S3_ROLE_ARN_RE = /^arn:aws:iam::\d{12}:role\/[\w+=,.@-]{1,64}$/
const S3_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
const S3_REGION_RE = /^[a-z]{2}-[a-z]+-\d$/
const DIARY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const PENDING_GRACE_MS = 20_000
// Request-scoped mirror operations write pending before external I/O. A later
// authenticated status request retries pending work that outlives the request.
const MIRROR_STALE_PENDING_MS = 5 * 60 * 1000

export function entryKey(date: string): string {
  return `diary-${date}.txt`
}

export function isValidDate(date: string): boolean {
  return DIARY_DATE_RE.test(date)
}

export async function authorizedSession(env: WorkflowEnv, auth: S3WorkflowAuth): Promise<SessionData> {
  if (!auth.sessionId || !auth.accountKey) throw new Error('Unauthorized')
  // A digest can only arrive here through a trusted workflow/DO payload. Pages
  // requests authenticate their raw cookie sessionId before making this RPC.
  const session = auth.sessionId.startsWith('sha256:')
    ? await getSessionByStorageId(auth.sessionId, env, auth.vaultKey)
    : await getSession(auth.sessionId, env, auth.vaultKey)
  if (!session || session.user_id !== auth.accountKey) throw new Error('Unauthorized')
  // These credentials arrive only on the trusted request-scoped service RPC.
  // They are attached to this in-memory session object and never saved.
  if (auth.accessToken) session.access_token = auth.accessToken
  if (auth.expiresAt !== undefined) session.expires_at = auth.expiresAt
  if (auth.idToken) {
    session.id_token = auth.idToken
    session.id_token_verified = true
  }
  return session
}

export async function ensureAccountDiaryFolder(
  env: WorkflowEnv,
  sessionId: string,
  session: SessionData,
  vaultKey?: string,
): Promise<string> {
  const accountKey = session.user_id
  if (!accountKey) throw new Error('Linger account identity missing; sign in again')
  if (!session.access_token || !session.expires_at) throw new Error('Request-scoped Google credentials are required')
  const auth: DiaryWriterAuth = {
    sessionId,
    accountKey,
    accessToken: session.access_token,
    expiresAt: session.expires_at,
    ...(session.id_token ? { idToken: session.id_token } : {}),
    ...(vaultKey ? { vaultKey } : {}),
  }
  const folderId = await env.DIARY_WRITER.getByName(accountKey).ensureFolder(auth)
  if (session.folder_id !== folderId) invalidateFolderScopedS3Cache(session)
  session.folder_id = folderId
  return folderId
}

export function indexFor(env: WorkflowEnv, accountKey: string): DurableObjectStub<S3SyncIndex> {
  return env.S3_SYNC_INDEX.getByName(accountKey)
}

// Namespaces are per user_id. This reserved name is separate from random
// user principals and reuses S3SyncIndex as an account-wide usage counter.
const USAGE_TRACKER_KEY = '__workflow_usage__'

// Cloudflare's Free plan includes 3,000 Workflow steps/day per account
// (https://developers.cloudflare.com/workflows/reference/pricing/). Budgeted
// below that so a runaway backfill can't silently consume the account's
// entire daily allowance for other Workers too; new backfills are refused
// once crossed, but jobs already running are left to finish.
export const DAILY_WORKFLOW_STEP_BUDGET = 2500

export function usageTrackerStub(env: WorkflowEnv): DurableObjectStub<S3SyncIndex> {
  return env.S3_SYNC_INDEX.getByName(USAGE_TRACKER_KEY)
}

export function todayUTC(): string {
  return new Date().toISOString().slice(0, 10)
}

export interface WorkflowUsage {
  date: string
  steps: number
  budget: number
  remaining: number
}

export async function getWorkflowUsage(env: WorkflowEnv): Promise<WorkflowUsage> {
  const date = todayUTC()
  const steps = await usageTrackerStub(env).getWorkflowStepUsage(date)
  return { date, steps, budget: DAILY_WORKFLOW_STEP_BUDGET, remaining: Math.max(0, DAILY_WORKFLOW_STEP_BUDGET - steps) }
}

export async function assertWithinDailyStepBudget(env: WorkflowEnv): Promise<void> {
  const usage = await getWorkflowUsage(env)
  if (usage.steps >= usage.budget) {
    throw new Error(`Daily Workflow step budget (${usage.budget}) reached — try again after 00:00 UTC`)
  }
}

// Called from inside a Workflow step.do() callback only, so it runs exactly once
// per step even across replays (step.do memoizes a successful callback) — see
// `countedStep` below, which every step.do callback goes through.
export async function recordWorkflowStep(env: WorkflowEnv): Promise<void> {
  await usageTrackerStub(env).recordWorkflowStep(todayUTC())
}

// Every step.do() call either Workflow makes goes through here instead of calling
// step.do() directly, so the account-wide daily step counter (see
// recordWorkflowStep above) has a single choke point. Note it is NOT a mirror of
// what Cloudflare bills: CF's step billing excludes retries, while this counter
// increments inside the callback — which step.do re-runs on every retry — so the
// local count over-counts vs the real bill. That's deliberate: the budget is a
// self-imposed cap (assertWithinDailyStepBudget) sized under the Free allowance,
// and over-counting makes it strictly conservative. Counting inside the callback
// (rather than around step.do itself) still matters because step.do's wrapper
// re-executes on every replay and would overcount even more wildly.
export function countedStep<T extends Rpc.Serializable<T>>(env: WorkflowEnv, step: WorkflowStep, name: string, fn: () => Promise<T>): Promise<T>
export function countedStep<T extends Rpc.Serializable<T>>(env: WorkflowEnv, step: WorkflowStep, name: string, config: WorkflowStepConfig, fn: () => Promise<T>): Promise<T>
export function countedStep<T extends Rpc.Serializable<T>>(
  env: WorkflowEnv,
  step: WorkflowStep,
  name: string,
  configOrFn: WorkflowStepConfig | (() => Promise<T>),
  maybeFn?: () => Promise<T>,
): Promise<T> {
  const runSafely = async (fn: () => Promise<T>): Promise<T> => {
    try {
      await recordWorkflowStep(env)
      return await fn()
    } catch (error) {
      const message = safeError(error)
      if (error instanceof NonRetryableError) throw new NonRetryableError(message)
      // eslint-disable-next-line preserve-caught-error -- intentionally strips raw error to prevent credential/diary leakage in Workflows logs
      throw new Error(message)
    }
  }
  if (typeof configOrFn === 'function') {
    return step.do(name, () => runSafely(configOrFn))
  }
  const fn = maybeFn as () => Promise<T>
  return step.do(name, configOrFn, () => runSafely(fn))
}

function parseS3Config(value: unknown): S3Config | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record.enabled !== 'boolean') return null
  if (typeof record.roleArn !== 'string' || !S3_ROLE_ARN_RE.test(record.roleArn)) return null
  if (typeof record.bucket !== 'string' || !S3_BUCKET_RE.test(record.bucket)) return null
  if (typeof record.region !== 'string' || !S3_REGION_RE.test(record.region)) return null
  return {
    enabled: record.enabled,
    roleArn: record.roleArn,
    bucket: record.bucket,
    region: record.region,
  }
}

export async function loadS3Config(
  accessToken: string,
  sessionId: string,
  session: SessionData,
  env: WorkflowEnv,
  vaultKey?: string,
): Promise<S3Config | null> {
  const folderId = await ensureAccountDiaryFolder(env, sessionId, session, vaultKey)
  const fileId = await findJsonFile(accessToken, folderId, 's3_settings.json')
  if (!fileId) return null
  return parseS3Config(await readJsonFile<unknown>(accessToken, fileId))
}

export async function freshGoogleTokens(
  sessionId: string,
  session: SessionData,
  env: WorkflowEnv,
): Promise<{ accessToken: string; idToken: string }> {
  const accessToken = await getValidAccessToken(sessionId, session, env)
  const idToken = await getValidIdToken(sessionId, session, env)
  if (!idToken) throw new Error('Google identity token unavailable')
  return { accessToken, idToken }
}

export function safeError(error: unknown): string {
  // Error messages can contain OAuth/AWS credentials or diary content. Keep only
  // stable error metadata when recording retry/status information.
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
    const code = error instanceof Error ? safeProviderCode(error.message) : null
    return code ?? `Request failed (HTTP ${error.status})`
  }
  if (error instanceof Error) {
    const code = safeProviderCode(error.message)
    if (code) return code
  }
  if (error instanceof Error && error.message === 'No Google ID token in this session — sign out and sign in again') {
    return 'No Google ID token in this session — sign out and sign in again'
  }
  if (error instanceof Error) return 'Error occurred'
  return 'Unknown error'
}

// Drive quota errors (userRateLimitExceeded/rateLimitExceeded/quotaExceeded) and
// STS throttling/expiry (ThrottlingException/ExpiredTokenException) both come back
// as a plain 4xx status (403 and 400 respectively, not 429) — DriveError/S3Error's
// `message` carries the raw response body (see drive.ts's driveWithRetry and
// s3.ts), so matching against it here is the only way to tell these apart from a
// genuinely permanent 4xx (bad request, forbidden-for-real, etc). Without this, a
// transient quota bump or a stale id_token gets recorded as the entry's permanent,
// un-retriable failure instead of the next attempt (with a refreshed token, past
// the quota window) just working.
const RETRYABLE_ERROR_SIGNATURE = /rateLimitExceeded|quotaExceeded|ThrottlingException|ExpiredTokenException/i

export function isPermanentEntryError(error: unknown): boolean {
  if (error instanceof Error && 'status' in error) {
    const status = Number((error as { status: number }).status)
    if (!(status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 409 && status !== 429)) return false
    return !RETRYABLE_ERROR_SIGNATURE.test(error.message)
  }
  return false
}

export function isMissingEntryError(error: unknown): boolean {
  return error instanceof Error && 'status' in error && Number((error as { status: number }).status) === 404
}

export async function getJobForAuth(env: WorkflowEnv, input: GetJobInput) {
  await authorizedSession(env, input)
  return indexFor(env, input.accountKey).getProtectedJob(input, input.jobId)
}

export async function entryStatusForAuth(env: WorkflowEnv, input: GetEntryStatusInput) {
  await authorizedSession(env, input)
  const index = indexFor(env, input.accountKey)
  const enabled = await index.getBackupEnabled()
  if (enabled !== true) return { status: 'disabled' as const }

  const record = await index.getProtectedEntry(input, input.date)
  if (record?.syncedVersion && isAtLeast(record.syncedVersion, input.requestedVersion)) {
    return { status: 'synced' as const }
  }
  const since = input.since ? Date.parse(input.since) : NaN
  if (record?.state === 'pending') {
    const withinSaveGrace = !Number.isNaN(since) && Date.now() - since < PENDING_GRACE_MS
    const recordAge = Number.isFinite(record.updatedAt ? Date.parse(record.updatedAt) : NaN) ? Date.now() - Date.parse(record.updatedAt) : NaN
    // A fresh save's short grace window, plus the workflow's own retry budget
    // above — either means something is (or very recently was) actively working
    // toward this date, so keep reporting 'pending'. Once both have elapsed, the
    // pending record is stale (a never-started workflow, or one whose create
    // failed): re-arm the mirror here so the entry self-heals — for a since
    // (save) check just as for a plain open — and report the arm's outcome.
    if (withinSaveGrace || (Number.isFinite(recordAge) && recordAge < MIRROR_STALE_PENDING_MS)) {
      return { status: 'pending' as const }
    }
    return { status: 'failed' as const, error: 'Request-scoped Google credentials cannot perform S3 transfers on the server' }
  }
  if (record?.state === 'failed') return { status: 'failed' as const, error: record.lastError }

  if (!Number.isNaN(since) && Date.now() - since < PENDING_GRACE_MS) return { status: 'pending' as const }
  // No record at all: this date was never mirrored (it predates S3 backup, was
  // created on another device after the last backfill, or the index was reset).
  // Re-arm it (a plain historic date that was never mirrored) — again for since
  // (save) checks no less than plain opens — and report the outcome.
  return { status: 'failed' as const, error: 'Request-scoped Google credentials cannot perform S3 transfers on the server' }
}

export async function setBackupEnabledForAuth(
  env: WorkflowEnv,
  input: S3WorkflowAuth & { enabled: boolean; resetEntries?: boolean },
): Promise<void> {
  await authorizedSession(env, input)
  await indexFor(env, input.accountKey).setBackupEnabled(input.enabled, input.resetEntries ?? false)
}

export interface MirrorEntryCoreInput extends S3WorkflowAuth {
  date: string
  driveVersion?: string
  expectedBucket?: string
  jobId?: string
}

// Retired RPCs fail closed even when an older caller supplies valid tokens.
export async function mirrorEntryForAuthNow(env: WorkflowEnv, input: MirrorEntryCoreInput): Promise<MirrorResult> {
  const session = await authorizedSession(env, input)
  if (!session.access_token) return { ok: false, error: 'Request-scoped Google credentials are required' }
  return { ok: false, error: 'Use the browser for S3 transfers' }
}

export const deleteEntryForAuth = mirrorEntryForAuthNow

export async function findCurrentEntry(
  accessToken: string,
  sessionId: string,
  session: SessionData,
  env: WorkflowEnv,
  date: string,
) {
  return findEntryMeta(accessToken, sessionId, session, env, date)
}
