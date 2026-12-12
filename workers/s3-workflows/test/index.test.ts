import { createTestSession, testSession } from './auth'
import { createExecutionContext, env, runInDurableObject } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionData } from '../../../functions/_shared/session'
import * as drive from '../../../functions/_shared/drive'
import { DAILY_WORKFLOW_STEP_BUDGET } from '../src/runtime'
import type { S3SyncIndex } from '../src/syncIndex'
import type { WorkflowEnv } from '../src/types'

vi.mock('../../../functions/_shared/drive', async importOriginal => ({
  ...await importOriginal<typeof import('../../../functions/_shared/drive')>(),
  ensureFolder: vi.fn(async () => 'folder-1'),
  getEntryMeta: vi.fn(async (_token: string, id: string) => ({ id, name: 'linger_diary', mimeType: 'application/vnd.google-apps.folder' })),
  findJsonFile: vi.fn(async () => 'settings-file-1'),
  readJsonFile: vi.fn(async () => ({ enabled: true, roleArn: 'arn:aws:iam::123456789012:role/linger', bucket: 'my-bucket', region: 'us-east-1' })),
  findEntryMeta: vi.fn(async () => ({ id: 'file-1', name: 'diary-2026-01-01.txt', version: '1' })),
  getDiaryFileMeta: vi.fn(async (_t: string, _s: string, _sess: unknown, _e: unknown, fileId: string) => ({ id: fileId, name: `diary-${fileId}.txt`, version: '1' })),
  getEntryContent: vi.fn(async () => ({ date: '2026-01-01', content: 'hello' })),
  listEntryPage: vi.fn(async () => ({ files: [], nextPageToken: undefined })),
}))

vi.mock('../../../functions/_shared/s3', async importOriginal => ({
  ...await importOriginal<typeof import('../../../functions/_shared/s3')>(),
  isAtLeast: (existing: string, incoming: string) => {
    try { return BigInt(existing) >= BigInt(incoming) } catch { return false }
  },
  assumeRoleWithWebIdentity: vi.fn(async () => ({ accessKeyId: 'AKIA_FAKE', secretAccessKey: 'fake-secret', sessionToken: 'fake-session-token', expiresAt: Date.now() + 3600_000 })),
  putObjectIfNewer: vi.fn(async () => undefined),
  deleteObject: vi.fn(async () => undefined),
  describeError: (e: unknown) => (e instanceof Error ? e.message : 'Unknown error'),
}))

const { default: S3WorkflowsService } = await import('../src/index')

// A startBackfill call kicks off a real (backgrounded, un-awaited) Workflow instance
// that keeps running after the test that started it returns — so every test needs
// its own sessionId, not a shared constant, or a later test overwriting a shared KV
// key out from under a still-running earlier workflow causes spurious cross-test
// "Unauthorized" failures in the background instance.
function sessionIdFor(accountKey: string): string {
  return `session-${accountKey}`
}

const authKeys = new Map<string, string>()
async function seedSession(accountKey: string) {
  const session: SessionData = testSession(accountKey, { access_token: 'access', id_token: 'id-token' })
  await createTestSession(sessionIdFor(accountKey), session, env)
  authKeys.set(sessionIdFor(accountKey), session.vault_key!)
}

function service() {
  const workflowEnv = env as unknown as WorkflowEnv
  return authenticatedService(new S3WorkflowsService(createExecutionContext(), workflowEnv))
}

function authenticatedService(instance: S3WorkflowsService): S3WorkflowsService {
  return new Proxy(instance, {
    get(target, property, receiver) {
      const member = Reflect.get(target, property, receiver)
      if (typeof member !== 'function') return member
      return (input: unknown) => {
        if (input && typeof input === 'object' && 'sessionId' in input && typeof input.sessionId === 'string') {
          const vaultKey = authKeys.get(input.sessionId)
          if (vaultKey) input = { ...input, vaultKey }
        }
        return member.call(target, input)
      }
    },
  })
}

describe('retired durable Workflow entry points', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function withWorkflowSpies() {
    const workflowEnv = {
      ...(env as unknown as WorkflowEnv),
      S3_BACKFILL_WORKFLOW: { create: vi.fn(), get: vi.fn() },
      S3_MIRROR_WORKFLOW: { create: vi.fn(), get: vi.fn() },
    } as unknown as WorkflowEnv
    return { workflowEnv, service: authenticatedService(new S3WorkflowsService(createExecutionContext(), workflowEnv)) }
  }

  it('fails closed on backfill start without creating a Workflow or reserving a job', async () => {
    const accountKey = 'auth-mismatch-1'
    await seedSession(accountKey)
    const { workflowEnv, service: svc } = withWorkflowSpies()
    await expect(svc.startBackfill({ sessionId: sessionIdFor(accountKey), accountKey, requestId: 'req-1' }))
      .rejects.toThrow(/background workflows are disabled/i)
    expect(workflowEnv.S3_BACKFILL_WORKFLOW.create).not.toHaveBeenCalled()
    const index = workflowEnv.S3_SYNC_INDEX.getByName(accountKey)
    expect(await runInDurableObject(index, (instance: S3SyncIndex) => instance.getJob())).toBeNull()
  })

  it('fails closed on mirror scheduling without creating a Workflow or pending record', async () => {
    const accountKey = 'retired-mirror-1'
    await seedSession(accountKey)
    const { workflowEnv, service: svc } = withWorkflowSpies()
    await expect(svc.mirrorEntry({ sessionId: sessionIdFor(accountKey), accountKey, date: '2026-07-03', driveVersion: '9' }))
      .rejects.toThrow(/durable s3 mirroring is disabled/i)
    expect(workflowEnv.S3_MIRROR_WORKFLOW.create).not.toHaveBeenCalled()
    const index = workflowEnv.S3_SYNC_INDEX.getByName(accountKey)
    expect(await index.getProtectedEntry({ sessionId: sessionIdFor(accountKey), accountKey, vaultKey: authKeys.get(sessionIdFor(accountKey)) }, '2026-07-03')).toBeNull()
  })
})

describe('S3WorkflowsService auth scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('getJob refuses a mismatched accountKey', async () => {
    const accountKey = 'entry-auth-1'
    await seedSession(accountKey)
    const svc = service()
    await expect(svc.getJob({ sessionId: sessionIdFor(accountKey), accountKey: 'not-the-owner' })).rejects.toThrow('Unauthorized')
  })

  it('getEntryStatus refuses a mismatched accountKey', async () => {
    const accountKey = 'entry-auth-2'
    await seedSession(accountKey)
    const svc = service()
    await expect(svc.getEntryStatus({ sessionId: sessionIdFor(accountKey), accountKey: 'not-the-owner', date: '2026-01-01', requestedVersion: '1' })).rejects.toThrow('Unauthorized')
  })

  it('getEntryStatus rejects a malformed date before touching the index', async () => {
    const accountKey = 'entry-auth-3'
    await seedSession(accountKey)
    const svc = service()
    await expect(svc.getEntryStatus({ sessionId: sessionIdFor(accountKey), accountKey, date: 'not-a-date', requestedVersion: '1' })).rejects.toThrow('Invalid date')
  })

  it('getEntryStatus reports disabled until setBackupEnabled(true) has run', async () => {
    const accountKey = 'entry-auth-4'
    await seedSession(accountKey)
    const svc = service()
    const status = await svc.getEntryStatus({ sessionId: sessionIdFor(accountKey), accountKey, date: '2026-01-01', requestedVersion: '1' })
    expect(status.status).toBe('disabled')
  })
})

describe('S3WorkflowsService.getWorkflowUsage', () => {
  it('reports the configured daily budget', async () => {
    const svc = service()
    const usage = await svc.getWorkflowUsage()
    expect(usage.budget).toBe(DAILY_WORKFLOW_STEP_BUDGET)
    expect(usage.remaining).toBe(Math.max(0, usage.budget - usage.steps))
  })
})

describe('S3WorkflowsService single-entry mirror RPCs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('mirrorEntryNow refuses to use credentials absent from metadata-only session storage', async () => {
    const accountKey = 'mirror-now-1'
    await seedSession(accountKey)
    const svc = service()
    const result = await svc.mirrorEntryNow({ sessionId: sessionIdFor(accountKey), accountKey, date: '2026-07-01' })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/request-scoped Google credentials/i)

    const index = (env as unknown as WorkflowEnv).S3_SYNC_INDEX.getByName(accountKey)
    const entry = await index.getProtectedEntry({ sessionId: sessionIdFor(accountKey), accountKey, vaultKey: authKeys.get(sessionIdFor(accountKey)) }, '2026-07-01')
    expect(entry).toBeNull()
    expect(drive.findEntryMeta).not.toHaveBeenCalled()
  })

  it('mirrorEntryNow does not persist a failure for an unavailable request credential', async () => {
    const accountKey = 'mirror-now-2'
    await seedSession(accountKey)
    vi.mocked(drive.findEntryMeta).mockImplementationOnce(async () => {
      throw Object.assign(new Error('forbidden'), { status: 403 })
    })
    const svc = service()
    const result = await svc.mirrorEntryNow({ sessionId: sessionIdFor(accountKey), accountKey, date: '2026-07-02' })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/request-scoped Google credentials/i)

    const index = (env as unknown as WorkflowEnv).S3_SYNC_INDEX.getByName(accountKey)
    const entry = await index.getProtectedEntry({ sessionId: sessionIdFor(accountKey), accountKey, vaultKey: authKeys.get(sessionIdFor(accountKey)) }, '2026-07-02')
    expect(entry).toBeNull()
    expect(drive.findEntryMeta).not.toHaveBeenCalled()
  })

  it('mirrorEntry rejects legacy durable scheduling without touching the sync index', async () => {
    const accountKey = 'mirror-ff-1'
    await seedSession(accountKey)
    const workflowEnv = {
      ...(env as unknown as WorkflowEnv),
      S3_MIRROR_WORKFLOW: {
        create: vi.fn().mockResolvedValue(undefined),
        get: vi.fn().mockRejectedValue(new Error('not found')),
      },
    } as unknown as WorkflowEnv
    const svc = authenticatedService(new S3WorkflowsService(createExecutionContext(), workflowEnv))

    await expect(svc.mirrorEntry({ sessionId: sessionIdFor(accountKey), accountKey, date: '2026-07-03', driveVersion: '9' }))
      .rejects.toThrow(/durable S3 mirroring is disabled/i)
    expect(workflowEnv.S3_MIRROR_WORKFLOW.create).not.toHaveBeenCalled()

    const index = (env as unknown as WorkflowEnv).S3_SYNC_INDEX.getByName(accountKey)
    const entry = await index.getProtectedEntry({ sessionId: sessionIdFor(accountKey), accountKey, vaultKey: authKeys.get(sessionIdFor(accountKey)) }, '2026-07-03')
    expect(entry).toBeNull()
  })

  it('deleteEntry does not schedule work without request-scoped Google credentials', async () => {
    const accountKey = 'del-ff-1'
    await seedSession(accountKey)
    const workflowEnv = {
      ...(env as unknown as WorkflowEnv),
      S3_MIRROR_WORKFLOW: {
        create: vi.fn().mockResolvedValue(undefined),
        get: vi.fn().mockRejectedValue(new Error('not found')),
      },
    } as unknown as WorkflowEnv
    const svc = authenticatedService(new S3WorkflowsService(createExecutionContext(), workflowEnv))

    const result = await svc.deleteEntry({ sessionId: sessionIdFor(accountKey), accountKey, date: '2026-07-04' })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/request-scoped Google credentials/i)
    expect(workflowEnv.S3_MIRROR_WORKFLOW.create).not.toHaveBeenCalled()
    const index = (env as unknown as WorkflowEnv).S3_SYNC_INDEX.getByName(accountKey)
    expect(await index.getProtectedEntry({ sessionId: sessionIdFor(accountKey), accountKey, vaultKey: authKeys.get(sessionIdFor(accountKey)) }, '2026-07-04')).toBeNull()
  })
})

describe('getEntryStatus lazy mirror-on-read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function lazyEnv() {
    return {
      ...(env as unknown as WorkflowEnv),
      S3_MIRROR_WORKFLOW: {
        create: vi.fn().mockResolvedValue(undefined),
        get: vi.fn().mockRejectedValue(new Error('not found')),
      },
    } as unknown as WorkflowEnv
  }

  it('fails closed when a plain open would re-arm a missing mirror from stored metadata', async () => {
    const accountKey = 'lazy-open-1'
    await seedSession(accountKey)
    const workflowEnv = lazyEnv()
    const svc = authenticatedService(new S3WorkflowsService(createExecutionContext(), workflowEnv))
    await svc.setBackupEnabled({ sessionId: sessionIdFor(accountKey), accountKey, enabled: true })

    const status = await svc.getEntryStatus({ sessionId: sessionIdFor(accountKey), accountKey, date: '2026-01-05', requestedVersion: '7' })
    expect(status.status).toBe('failed')
    expect('error' in status ? status.error : '').toMatch(/request-scoped Google credentials/i)
    expect(workflowEnv.S3_MIRROR_WORKFLOW.create).not.toHaveBeenCalled()

    const index = (env as unknown as WorkflowEnv).S3_SYNC_INDEX.getByName(accountKey)
    const entry = await index.getProtectedEntry({ sessionId: sessionIdFor(accountKey), accountKey, vaultKey: authKeys.get(sessionIdFor(accountKey)) }, '2026-01-05')
    expect(entry).toBeNull()
  })

  it('fails closed on a since-scoped check past its grace window without re-arming a mirror', async () => {
    const accountKey = 'lazy-open-2'
    await seedSession(accountKey)
    const workflowEnv = lazyEnv()
    const svc = authenticatedService(new S3WorkflowsService(createExecutionContext(), workflowEnv))
    await svc.setBackupEnabled({ sessionId: sessionIdFor(accountKey), accountKey, enabled: true })

    const status = await svc.getEntryStatus({
      sessionId: sessionIdFor(accountKey),
      accountKey,
      date: '2026-01-06',
      requestedVersion: '7',
      since: new Date(Date.now() - 60 * 1000).toISOString(),
    })
    expect(status.status).toBe('failed')
    expect('error' in status ? status.error : '').toMatch(/request-scoped Google credentials/i)
    expect(workflowEnv.S3_MIRROR_WORKFLOW.create).not.toHaveBeenCalled()
  })

  it('fails closed when a plain open finds a stale pending record', async () => {
    const accountKey = 'lazy-open-3'
    await seedSession(accountKey)
    const index = (env as unknown as WorkflowEnv).S3_SYNC_INDEX.getByName(accountKey)
    await index.setBackupEnabled(true)
    await index.updateProtectedEntry({ sessionId: sessionIdFor(accountKey), accountKey, vaultKey: authKeys.get(sessionIdFor(accountKey)) }, '2026-01-07', 'pending', '3', new Date(Date.now() - 10 * 60 * 1000).toISOString())
    const workflowEnv = lazyEnv()
    const svc = authenticatedService(new S3WorkflowsService(createExecutionContext(), workflowEnv))

    const status = await svc.getEntryStatus({ sessionId: sessionIdFor(accountKey), accountKey, date: '2026-01-07', requestedVersion: '3' })
    expect(status.status).toBe('failed')
    expect('error' in status ? status.error : '').toMatch(/request-scoped Google credentials/i)
    expect(workflowEnv.S3_MIRROR_WORKFLOW.create).not.toHaveBeenCalled()
    expect(await index.getProtectedEntry({ sessionId: sessionIdFor(accountKey), accountKey, vaultKey: authKeys.get(sessionIdFor(accountKey)) }, '2026-01-07'))
      .toMatchObject({ state: 'pending' })
  })
})

describe('retired scheduling with exhausted workflow budget', () => {
  // Keep this last because it fills the shared __workflow_usage__ counter.
  it('does not create a durable backfill even when the daily step budget is exhausted', async () => {
    const accountKey = 'backfill-budget-1'
    await seedSession(accountKey)
    const workflowEnv = env as unknown as WorkflowEnv
    const usageStub = workflowEnv.S3_SYNC_INDEX.getByName('__workflow_usage__')
    const today = new Date().toISOString().slice(0, 10)
    await runInDurableObject(usageStub, (instance: S3SyncIndex) => {
      for (let i = 0; i < DAILY_WORKFLOW_STEP_BUDGET; i += 1) instance.recordWorkflowStep(today)
    })

    const svc = service()
    await expect(svc.startBackfill({ sessionId: sessionIdFor(accountKey), accountKey, requestId: 'req-budget' }))
      .rejects.toThrow(/background workflows are disabled/i)

    // No job should have been reserved for this account as a side effect of the refusal.
    const index = workflowEnv.S3_SYNC_INDEX.getByName(accountKey)
    expect(await runInDurableObject(index, (instance: S3SyncIndex) => instance.getJob())).toBeNull()
  })

  it('reports a missing request-scoped credential without creating a failed sync record', async () => {
    const accountKey = 'backfill-budget-arm'
    await seedSession(accountKey)
    const index = (env as unknown as WorkflowEnv).S3_SYNC_INDEX.getByName(accountKey)
    await runInDurableObject(index, (instance: S3SyncIndex) => instance.setBackupEnabled(true))
    const workflowEnv = {
      ...(env as unknown as WorkflowEnv),
      S3_MIRROR_WORKFLOW: {
        create: vi.fn().mockResolvedValue(undefined),
        get: vi.fn().mockRejectedValue(new Error('not found')),
      },
    } as unknown as WorkflowEnv
    const svc = authenticatedService(new S3WorkflowsService(createExecutionContext(), workflowEnv))

    const status = await svc.getEntryStatus({
      sessionId: sessionIdFor(accountKey),
      accountKey,
      date: '2026-01-09',
      requestedVersion: '7',
      since: new Date(Date.now() - 60 * 1000).toISOString(),
    })

    expect(status.status).toBe('failed')
    expect('error' in status ? status.error : '').toMatch(/request-scoped Google credentials/i)
    // Nothing was scheduled and no persistent failed record was written.
    expect(workflowEnv.S3_MIRROR_WORKFLOW.create).not.toHaveBeenCalled()
    expect(await index.getProtectedEntry({ sessionId: sessionIdFor(accountKey), accountKey, vaultKey: authKeys.get(sessionIdFor(accountKey)) }, '2026-01-09')).toBeNull()
  })
})
