import { getSession, invalidateSession, saveSession } from '../../../functions/_shared/session'
import { env, createExecutionContext, runInDurableObject } from 'cloudflare:test'
import { sessionStorageId } from '../../../functions/_shared/authStore'
import { describe, expect, it } from 'vitest'
import type { DiaryWriter } from '../src/diaryWriter'
import type { S3SyncIndex } from '../src/syncIndex'
import type { WorkflowEnv } from '../src/types'
import { openVaultValue, sealVaultValue, vaultLookupKey } from '../../../functions/_shared/vaultCrypto'
import { createTestSession, testSession, vaultKey } from './auth'

import Service from '../src/index'
const date = '2026-10-31'

async function account() {
  const accountKey = crypto.randomUUID()
  const workflowEnv = env as WorkflowEnv
  const auth = {
    accountKey,
    sessionId: `session-${accountKey}`,
    vaultKey: vaultKey(),
    accessToken: 'test-access-token',
    expiresAt: Date.now() + 3_600_000,
    idToken: 'test-id-token',
  }
  await createTestSession(auth.sessionId, testSession(accountKey, { vault_key: auth.vaultKey, access_token: 'test' }), workflowEnv)
  await workflowEnv.S3_SYNC_INDEX.getByName(accountKey).setBackupEnabled(false)
  const service = new Service(createExecutionContext(), workflowEnv)
  return { auth, service, writer: workflowEnv.DIARY_WRITER.getByName(accountKey), handle: await sessionStorageId(auth.sessionId) }
}

describe('opaque diary locks', () => {
  const entryKey = 'a'.repeat(43)
  const acquire = { action: 'acquire' as const, entryKey }
  const pending = 'v1.' + 'A'.repeat(16) + '.' + 'B'.repeat(55)

  it('serializes competing sessions and keeps independent entries available', async () => {
    const { writer, auth, handle } = await account()
    const other = 'second-' + auth.sessionId
    await createTestSession(other, (await getSession(auth.sessionId, env, auth.vaultKey))!, env)
    const handles = [handle, await sessionStorageId(other)]
    const results = await Promise.all(handles.map(id => writer.coordinate(acquire, id)))
    expect(results.map(r => r.status).sort()).toEqual(['busy', 'ok'])
    const i = results.findIndex(r => r.status === 'ok')
    const owner = { entryKey, lease: (results[i] as { lease: string }).lease }
    expect(await writer.coordinate({ ...owner, action: 'release' }, handles[1-i])).toEqual({ status: 'stale' })
    expect(await writer.coordinate({ ...acquire, entryKey: 'b'.repeat(43) }, handle)).toMatchObject({ status: 'ok' })
    await invalidateSession(auth.sessionId, undefined, env)
    expect(await writer.coordinate(acquire, handle)).toEqual({ status: 'stale' })
  })

  it('hands off pending ciphertext on expiry, fences old writes and blocks folder switches until settled', async () => {
    const { writer, handle, auth, service } = await account()
    await service.claimDiaryFolder({ ...auth, folderId: 'original' })
    const first = await writer.coordinate(acquire, handle) as { lease: string }
    expect(await writer.coordinate({ action: 'stage', entryKey, lease: first.lease, pending }, handle)).toEqual({ status: 'ok' })
    await runInDurableObject(writer, async (_instance: DiaryWriter, state) => {
      const key = 'lock:v3:' + entryKey
      const value = await state.storage.get<object>(key)
      await state.storage.put(key, { ...value, until: 0 })
    })
    await expect(service.selectDiaryFolder({ ...auth, folderId: 'other' })).rejects.toThrow(/in progress/)
    const next = await writer.coordinate(acquire, handle) as { lease: string; pending: string }
    expect(next.pending).toBe(pending)
    expect(next.lease).not.toBe(first.lease)
    const finish = { action: 'finish' as const, entryKey, lease: first.lease, event: null, hint: pending }
    expect(await writer.coordinate(finish, handle)).toEqual({ status: 'stale' })
    expect(await writer.coordinate({ action: 'stage', entryKey, lease: next.lease, pending: pending + 'A' }, handle)).toEqual({ status: 'stale' })
    expect(await writer.coordinate({ ...finish, lease: next.lease }, handle)).toEqual({ status: 'ok' })
    expect(await writer.coordinate({ action: 'hint', entryKey }, handle)).toMatchObject({ status: 'ok', hint: pending })
    expect(await service.selectDiaryFolder({ ...auth, folderId: 'other' })).toBe('other')
    expect(await writer.coordinate({ action: 'hint', entryKey }, handle)).toMatchObject({ status: 'ok', hint: undefined })
  })

  it('requires settlement of legacy sessions before first acquire and retires old caches', async () => {
    const { auth, writer, service, handle } = await account()
    await runInDurableObject(writer, (_instance: DiaryWriter, state) => state.storage.put({
      ['upload:pending:' + entryKey]: pending, ['file:' + date]: 'old', ['create:' + date]: 'old',
    }))
    await service.getDiaryFolderId(auth)
    const keys = await runInDurableObject(writer, async (_instance: DiaryWriter, state) => [...(await state.storage.list()).keys()])
    expect(JSON.stringify(keys)).not.toContain(date)
    expect(await writer.coordinate(acquire, handle)).toEqual({ status: 'legacy', entryKey, pending })
    expect(await writer.coordinate({ action: 'retire', entryKey, newKey: acquire.entryKey, event: null, hint: pending, pending: pending + 'A' }, handle)).toEqual({ status: 'stale' })
    await writer.coordinate({ action: 'retire', entryKey, newKey: acquire.entryKey, event: null, hint: pending, pending }, handle)
    expect(await writer.coordinate(acquire, handle)).toMatchObject({ status: 'ok' })
  })

  it('advances the deletion generation only when the current lease keeps a pending entry', async () => {
    const { writer, handle } = await account()
    const first = await writer.coordinate(acquire, handle) as { lease: string; deletionGeneration?: number }
    expect(first.deletionGeneration).toBeUndefined()
    await writer.coordinate({ action: 'stage', entryKey, lease: first.lease, pending }, handle)
    await writer.coordinate({ action: 'release', entryKey, lease: first.lease }, handle)

    const review = await writer.coordinate(acquire, handle) as { lease: string; pending: string }
    expect(review.pending).toBe(pending)
    const keep = { action: 'finish' as const, entryKey, hint: pending, event: pending, keep: true as const }
    expect(await writer.coordinate({ ...keep, lease: first.lease }, handle)).toEqual({ status: 'stale' })
    expect(await writer.coordinate({ ...keep, lease: review.lease }, handle)).toEqual({ status: 'ok', deletionGeneration: 1 })
    expect(await writer.coordinate({ ...keep, lease: review.lease }, handle)).toEqual({ status: 'stale' })
    expect(await writer.coordinate({ action: 'inspect' }, handle)).toEqual({
      status: 'ok',
      entries: [],
      active: false,
      generations: { [entryKey]: 1 },
    })
    expect(await writer.coordinate({ action: 'hint', entryKey }, handle)).toMatchObject({
      status: 'ok',
      hint: pending,
      deletionGeneration: 1,
    })

    const next = await writer.coordinate(acquire, handle) as {
      lease: string; pending?: string; deletionGeneration: number; keptDeletion: string
    }
    expect(next.pending).toBeUndefined()
    expect(next.deletionGeneration).toBe(1)
    expect(next.keptDeletion).toMatch(/^[a-f0-9]{64}$/)
    expect(await writer.coordinate({ action: 'stage', entryKey, lease: first.lease, pending }, handle)).toEqual({ status: 'stale' })
    await writer.coordinate({ action: 'stage', entryKey, lease: next.lease, pending }, handle)
    await writer.coordinate({ action: 'finish', entryKey, lease: next.lease, hint: null, event: null }, handle)
    expect(await writer.coordinate(acquire, handle)).toMatchObject({ deletionGeneration: 1 })
  })

  it('allows direct finish on an active lease without staging, unless expired or keep is set', async () => {
    const { writer, handle, auth, service } = await account()
    const beforeClaim = await writer.coordinate(acquire, handle) as { lease: string; folder?: string | null; directFinish?: boolean }
    expect(beforeClaim.folder).toBeNull()
    expect(beforeClaim.directFinish).toBe(true)
    expect(await writer.coordinate({ action: 'finish', entryKey, lease: beforeClaim.lease, hint: pending, event: pending, keep: true }, handle))
      .toEqual({ status: 'stale' })
    expect(await writer.coordinate({ action: 'finish', entryKey, lease: beforeClaim.lease, hint: pending, event: null }, handle))
      .toEqual({ status: 'ok' })
    expect(await writer.coordinate({ action: 'hint', entryKey }, handle)).toMatchObject({ status: 'ok', hint: pending })

    await service.claimDiaryFolder({ ...auth, folderId: 'folder-abc' })
    const afterClaim = await writer.coordinate(acquire, handle) as { lease: string; folder?: string | null; directFinish?: boolean }
    expect(afterClaim.folder).toMatch(/^v1\./)
    expect(afterClaim.folder).not.toContain('folder-abc')
    expect(afterClaim.directFinish).toBe(true)

    await runInDurableObject(writer, async (_instance: DiaryWriter, state) => {
      const key = 'lock:v3:' + entryKey
      const value = await state.storage.get<object>(key)
      await state.storage.put(key, { ...value, until: 0 })
    })
    expect(await writer.coordinate({ action: 'finish', entryKey, lease: afterClaim.lease, hint: pending, event: null }, handle))
      .toEqual({ status: 'stale' })
  })

  it('increments writeEpoch monotonically on acquire and swapPointer, and omits it from hint while locked', async () => {
    const { writer, handle, auth, service } = await account()
    expect(await writer.coordinate({ action: 'hint', entryKey }, handle)).toMatchObject({ status: 'ok', writeEpoch: 0 })

    const first = await writer.coordinate(acquire, handle) as { lease: string; writeEpoch?: number }
    expect(first.writeEpoch).toBe(0)
    // While the lease is active, hint must omit writeEpoch so readers cannot cache an in-flight epoch.
    const hintWhileActive = await writer.coordinate({ action: 'hint', entryKey }, handle) as { writeEpoch?: number }
    expect(hintWhileActive.writeEpoch).toBeUndefined()
    await writer.coordinate({ action: 'release', entryKey, lease: first.lease }, handle)

    expect(await writer.coordinate({ action: 'hint', entryKey }, handle)).toMatchObject({ status: 'ok', writeEpoch: 1 })
    const second = await writer.coordinate(acquire, handle) as { lease: string; writeEpoch?: number }
    expect(second.writeEpoch).toBe(1)
    await writer.coordinate({ action: 'stage', entryKey, lease: second.lease, pending }, handle)
    await runInDurableObject(writer, async (_instance: DiaryWriter, state) => {
      const key = 'lock:v3:' + entryKey
      const value = await state.storage.get<object>(key)
      await state.storage.put(key, { ...value, until: 0 })
    })
    // Even if the lease expired, pending state keeps the lock active for hint fencing.
    const hintWhilePending = await writer.coordinate({ action: 'hint', entryKey }, handle) as { writeEpoch?: number }
    expect(hintWhilePending.writeEpoch).toBeUndefined()
    const recovery = await writer.coordinate(acquire, handle) as { lease: string; writeEpoch?: number }
    expect(recovery.writeEpoch).toBe(2)
    await writer.coordinate({ action: 'finish', entryKey, lease: recovery.lease, hint: pending, event: null }, handle)
    expect(await writer.coordinate({ action: 'hint', entryKey }, handle)).toMatchObject({ status: 'ok', writeEpoch: 3 })

    const folder1 = await service.claimDiaryFolder({ ...auth, folderId: 'folder-1' })
    expect(folder1).toBe('folder-1')
    await service.selectDiaryFolder({ ...auth, folderId: 'folder-2' })

    const third = await writer.coordinate(acquire, handle) as { lease: string; writeEpoch?: number }
    expect(third.writeEpoch).toBe(4)
    await writer.coordinate({ action: 'finish', entryKey, lease: third.lease, hint: pending, event: null }, handle)

    await service.selectDiaryFolder({ ...auth, folderId: 'folder-1' })
    const fourth = await writer.coordinate(acquire, handle) as { lease: string; writeEpoch?: number }
    expect(fourth.writeEpoch).toBe(6)
  })

  it('supports atomic rollover while preserving newer hints when already unlocked and isolating foreign/pending locks', async () => {
    const { writer, handle, auth, service } = await account()
    const otherSession = 'second-' + auth.sessionId
    await createTestSession(otherSession, (await getSession(auth.sessionId, env, auth.vaultKey))!, env)
    const otherHandle = await sessionStorageId(otherSession)
    const hint1 = 'v1.' + 'A'.repeat(16) + '.' + '1'.repeat(24)
    const hint2 = 'v1.' + 'B'.repeat(16) + '.' + '2'.repeat(24)
    const hint3 = 'v1.' + 'C'.repeat(16) + '.' + '3'.repeat(24)

    const first = await writer.coordinate(acquire, handle) as { lease: string; rollover?: boolean; writeEpoch?: number }
    expect(first.rollover).toBe(true)
    expect(first.writeEpoch).toBe(0)

    // Atomic rollover from first.lease applies hint1 and issues a fresh lease without 429 busy.
    const second = await writer.coordinate({
      action: 'rollover', entryKey, lease: first.lease, hint: hint1, event: null,
    }, handle) as { status: string; lease: string; hint?: string; writeEpoch?: number; rollover?: boolean }
    expect(second.status).toBe('ok')
    expect(second.rollover).toBe(true)
    expect(second.lease).not.toBe(first.lease)
    expect(second.hint).toBe(hint1)
    expect(second.writeEpoch).toBe(1)

    // Late finish/release carrying first.lease cannot clobber second.lease.
    expect(await writer.coordinate({ action: 'finish', entryKey, lease: first.lease, hint: null, event: null }, handle)).toEqual({ status: 'stale' })
    expect(await writer.coordinate({ action: 'release', entryKey, lease: first.lease }, handle)).toEqual({ status: 'stale' })

    // Foreign handle attempting rollover while second.lease is active gets busy, not steal.
    expect(await writer.coordinate({
      action: 'rollover', entryKey, lease: second.lease, hint: hint2, event: null,
    }, otherHandle)).toEqual({ status: 'busy' })

    // Finish second.lease, then let another handle acquire and write hint2.
    expect(await writer.coordinate({ action: 'finish', entryKey, lease: second.lease, hint: hint1, event: null }, handle)).toEqual({ status: 'ok' })
    const third = await writer.coordinate(acquire, otherHandle) as { lease: string }
    expect(await writer.coordinate({ action: 'finish', entryKey, lease: third.lease, hint: hint2, event: null }, otherHandle)).toEqual({ status: 'ok' })

    // Now first handle sends rollover with stale second.lease after lock is unlocked:
    // must behave as plain acquire and preserve hint2 (NOT overwrite with hint1).
    const fourth = await writer.coordinate({
      action: 'rollover', entryKey, lease: second.lease, hint: hint1, event: null,
    }, handle) as { status: string; lease: string; hint?: string; writeEpoch?: number }
    expect(fourth.status).toBe('ok')
    expect(fourth.hint).toBe(hint2)
    expect(fourth.writeEpoch).toBe(3)
    expect(await writer.coordinate({ action: 'hint', entryKey }, handle)).toMatchObject({ status: 'ok', hint: hint2 })

    // If pending state exists on the lock, rollover must surface pending (never bypass it).
    await writer.coordinate({ action: 'stage', entryKey, lease: fourth.lease, pending: hint3 }, handle)
    await writer.coordinate({ action: 'release', entryKey, lease: fourth.lease }, handle)
    const fifth = await writer.coordinate({
      action: 'rollover', entryKey, lease: fourth.lease, hint: hint1, event: null,
    }, handle) as { status: string; lease: string; pending?: string }
    expect(fifth.status).toBe('ok')
    expect(fifth.pending).toBe(hint3)
    void service
  })
})

describe('preference write coordination', () => {
  it('grants a single writer and retains its reserved ID for the next device', async () => {
    const { auth, service, writer } = await account()
    const folderId = await service.claimDiaryFolder({ ...auth, folderId: 'test-folder' })
    const requests = [0, 1].map(() => ({ ...auth, folderId, operationId: crypto.randomUUID() }))
    const results = await Promise.all(requests.map(r => service.coordinatePreferenceWrite({ ...r, action: 'acquire' })))
    expect(results.map(r => r.status).sort()).toEqual(['busy', 'ok'])
    const owner = requests[results.findIndex(r => r.status === 'ok')]
    const other = requests[results.findIndex(r => r.status === 'busy')]
    expect(await service.coordinatePreferenceWrite({ ...other, action: 'release' })).toEqual({ status: 'stale' })
    expect(await service.coordinatePreferenceWrite({ ...owner, action: 'reserve', fileId: 'settings-id' })).toEqual({ status: 'ok' })
    expect(await service.coordinatePreferenceWrite({ ...other, action: 'acquire' })).toEqual({ status: 'busy' })
    await expect(service.selectDiaryFolder({ ...auth, folderId: 'other-folder' })).rejects.toThrow(/in progress/)
    await service.coordinatePreferenceWrite({ ...owner, action: 'release' })
    expect(await service.coordinatePreferenceWrite({ ...other, action: 'acquire' })).toEqual({ status: 'ok', reservedId: 'settings-id' })
    expect(await service.coordinatePreferenceWrite({ ...owner, action: 'reserve', fileId: 'wrong' })).toEqual({ status: 'stale' })
    expect(await service.coordinatePreferenceWrite({ ...other, folderId: 'wrong', action: 'acquire' })).toEqual({ status: 'stale' })
  })

  it('recovers an abandoned lease and rejects late release from the previous owner', async () => {
    const { auth, service, writer } = await account()
    const folderId = await service.claimDiaryFolder({ ...auth, folderId: 'test-folder' })
    const previous = { ...auth, folderId, operationId: crypto.randomUUID() }
    await service.coordinatePreferenceWrite({ ...previous, action: 'acquire' })
    await service.coordinatePreferenceWrite({ ...previous, action: 'reserve', fileId: 'reserved' })
    await runInDurableObject(writer, async (_instance: DiaryWriter, state) => {
      const key = 'preferences:writer'
      const value = await state.storage.get<string>(key)
      expect(value).not.toContain('reserved')
      const record = await openVaultValue<Record<string, unknown>>(auth.vaultKey, auth.accountKey, 'diary-writer:' + key, value!)
      await state.storage.put(key, await sealVaultValue(auth.vaultKey, auth.accountKey, 'diary-writer:' + key, { ...record, expiresAt: 0 }))
    })
    const next = { ...previous, operationId: crypto.randomUUID() }
    expect(await service.coordinatePreferenceWrite({ ...next, action: 'acquire' })).toEqual({ status: 'ok', reservedId: 'reserved' })
    expect(await service.coordinatePreferenceWrite({ ...previous, action: 'release' })).toEqual({ status: 'stale' })
    expect(await service.coordinatePreferenceWrite({ ...previous, action: 'acquire' })).toEqual({ status: 'busy' })
  })
})

describe('account-scoped diary mutations', () => {
  it('resetVaultMetadata clears the folder, file-id pool and per-date caches', async () => {
    const { auth, writer } = await account()
    const dateKey = await vaultLookupKey(auth.vaultKey, auth.accountKey, 'diary-writer-date', date)
    const folder = await sealVaultValue(auth.vaultKey, auth.accountKey, 'diary-writer:folder', 'folder-id')
    const pool = await sealVaultValue(auth.vaultKey, auth.accountKey, 'diary-writer:file-id-pool:v1', ['pooled-1'])
    const file = await sealVaultValue(auth.vaultKey, auth.accountKey, `diary-writer:file:v2:${dateKey}`, 'file-id')
    await runInDurableObject(writer, (_instance: DiaryWriter, state) => state.storage.put({
      folder,
      'file-id-pool:v1': pool,
      [`file:v2:${dateKey}`]: file,
    }))

    await writer.resetVaultMetadata(auth.accountKey)

    const stored = await runInDurableObject(writer, async (_instance: DiaryWriter, state) => ({
      folder: await state.storage.get('folder'),
      pool: await state.storage.get('file-id-pool:v1'),
      file: await state.storage.get(`file:v2:${dateKey}`),
    }))
    expect(stored.folder).toBeUndefined()
    expect(stored.pool).toBeUndefined()
    expect(stored.file).toBeUndefined()
  })

  it('resetVaultMetadata still clears writer caches when the S3 reset is refused', async () => {
    const { auth, writer } = await account()
    const index = env.S3_SYNC_INDEX.getByName(auth.accountKey)
    await runInDurableObject(index, (_instance: S3SyncIndex, state) => state.storage.sql.exec(
      "INSERT INTO jobs (job_id, request_id, state, started_at, workflow_id) VALUES ('job-1', 'req-1', 'running', ?, 'wf-1')",
      new Date().toISOString(),
    ))
    await runInDurableObject(writer, (_instance: DiaryWriter, state) => state.storage.put({
      folder: 'stale-folder',
      'file-id-pool:v1': 'stale-pool',
    }))

    await writer.resetVaultMetadata(auth.accountKey)

    const stored = await runInDurableObject(writer, async (_instance: DiaryWriter, state) => ({
      folder: await state.storage.get('folder'),
      pool: await state.storage.get('file-id-pool:v1'),
    }))
    expect(stored.folder).toBeUndefined()
    expect(stored.pool).toBeUndefined()
    // The refused S3 reset is marked pending on the index so superseded-key
    // envelopes there are dropped on read instead of failing closed.
    const pending = await runInDurableObject(index, (_instance: S3SyncIndex, state) => state.storage.sql.exec(
      "SELECT value FROM account_config WHERE key = 'vault_reset_pending'",
    ).toArray())
    expect(pending).toEqual([{ value: '1' }])
  })

  it('updates folder pointer token-free without calling Drive APIs and keeps S3 index clean on selectDiaryFolder', async () => {
    const { auth, service } = await account()
    const index = env.S3_SYNC_INDEX.getByName(auth.accountKey)
    await index.updateProtectedEntry(auth, date, 'pending', '7', new Date().toISOString())

    const selected = await service.selectDiaryFolder({
      sessionId: auth.sessionId,
      accountKey: auth.accountKey,
      vaultKey: auth.vaultKey,
      folderId: 'chosen-folder',
    })
    expect(selected).toBe('chosen-folder')
    expect((await getSession(auth.sessionId, env, auth.vaultKey))!.folder_id).toBe('chosen-folder')
    expect(await index.getProtectedEntry(auth, date)).toBeNull()
  })

  it('supports token-free getDiaryFolderId, atomic first-writer claimDiaryFolder, and matching invalidateDiaryFolder', async () => {
    const { auth, service } = await account()
    const tokenFree = { sessionId: auth.sessionId, accountKey: auth.accountKey, vaultKey: auth.vaultKey }

    expect(await service.getDiaryFolderId(tokenFree)).toBeNull()
    expect(await service.claimDiaryFolder({ ...tokenFree, folderId: 'folder-first' })).toBe('folder-first')
    expect(await service.claimDiaryFolder({ ...tokenFree, folderId: 'folder-second' })).toBe('folder-first')
    expect(await service.getDiaryFolderId(tokenFree)).toBe('folder-first')

    // Mismatched invalidation leaves the current folder intact
    await service.invalidateDiaryFolder({ ...tokenFree, expectedFolderId: 'folder-other' })
    expect(await service.getDiaryFolderId(tokenFree)).toBe('folder-first')

    // Matching invalidation clears it so a new folder can be claimed
    await service.invalidateDiaryFolder({ ...tokenFree, expectedFolderId: 'folder-first' })
    expect(await service.getDiaryFolderId(tokenFree)).toBeNull()
    expect(await service.claimDiaryFolder({ ...tokenFree, folderId: 'folder-replacement' })).toBe('folder-replacement')
  })

  it('rejects a folder selection with credentials for a different account', async () => {
    const { auth, service } = await account()
    await expect(service.selectDiaryFolder({ ...auth, accountKey: 'other-account', folderId: 'visible-folder' })).rejects.toThrow()
  })

  it('clears folder-scoped S3 caches when a session adopts the account folder', async () => {
    const { auth, service } = await account()
    const accountFolder = await service.claimDiaryFolder({ ...auth, folderId: 'original' })
    const session = (await getSession(auth.sessionId, env, auth.vaultKey))!
    session.folder_id = 'old-device-folder'
    session.s3_settings_file_id = 'old-settings-file'
    session.s3_status_file_id = 'old-status-file'
    session.s3_settings_negative_cache_at = Date.now()
    session.s3_status_negative_cache_at = Date.now()
    await saveSession(auth.sessionId, session, env)

    expect(await service.ensureDiaryFolder(auth)).toBe(accountFolder)
    const reconciled = (await getSession(auth.sessionId, env, auth.vaultKey))!
    expect(reconciled.folder_id).toBe(accountFolder)
    expect(reconciled.s3_settings_file_id).toBeUndefined()
    expect(reconciled.s3_status_file_id).toBeUndefined()
    expect(reconciled.s3_settings_negative_cache_at).toBeUndefined()
    expect(reconciled.s3_status_negative_cache_at).toBeUndefined()
  })

  it('reconciles a second device session to the account folder pointer', async () => {
    const { auth, service, writer } = await account()
    const firstSession = (await getSession(auth.sessionId, env, auth.vaultKey))!
    firstSession.folder_id = 'legacy-folder-a'
    await saveSession(auth.sessionId, firstSession, env)
    const firstFolder = await service.ensureDiaryFolder(auth)
    const secondSessionId = `other-${auth.sessionId}`
    await createTestSession(secondSessionId, { ...firstSession, folder_id: 'legacy-folder-b' }, env)

    const secondFolder = await service.ensureDiaryFolder({ ...auth, sessionId: secondSessionId })

    expect(firstFolder).toBe('legacy-folder-a')
    expect(secondFolder).toBe(firstFolder)
    expect((await getSession(secondSessionId, env, auth.vaultKey))?.folder_id).toBe(firstFolder)
    const folderEnvelope = await runInDurableObject(writer, async (_instance: DiaryWriter, state) => state.storage.get<string>('folder'))
    expect(folderEnvelope).toMatch(/^v1\./)
    expect(await openVaultValue<string>(auth.vaultKey, auth.accountKey, 'diary-writer:folder', folderEnvelope!)).toBe(firstFolder)
  })

  it('migrates old sync dates when the user opens their diary', async () => {
    const { auth, service } = await account()
    const index = env.S3_SYNC_INDEX.getByName(auth.accountKey)
    await runInDurableObject(index, (instance: S3SyncIndex, state) => {
      state.storage.sql.exec("INSERT INTO entries (date, drive_version, synced_version, state, updated_at) VALUES (?, '1', '1', 'synced', ?)", date, new Date().toISOString())
      instance.startJob('legacy-request', 'legacy-job', 'legacy-workflow', true, new Date().toISOString())
      state.storage.sql.exec('UPDATE jobs SET failed_dates = ? WHERE job_id = ?', JSON.stringify([date]), 'legacy-job')
      instance.finishJob('legacy-job', new Date().toISOString())
    })
    await service.getDiaryFolderId(auth)
    expect(await index.getProtectedEntry(auth, date)).toMatchObject({ date, syncedVersion: '1' })
    expect(await index.getProtectedJob(auth, 'legacy-job')).toMatchObject({ failedDates: [date] })
    await runInDurableObject(index, (_instance: S3SyncIndex, state) => {
      const rows = { entries: state.storage.sql.exec('SELECT * FROM entries').toArray(), jobs: state.storage.sql.exec('SELECT * FROM jobs').toArray(), dates: state.storage.sql.exec('SELECT * FROM protected_job_dates').toArray() }
      expect(rows.entries).toEqual([])
      expect(JSON.stringify(rows)).not.toContain(date)
    })
  })

  it('rejects an incorrect vault key before changing legacy sync records', async () => {
    const { auth, service } = await account()
    const index = env.S3_SYNC_INDEX.getByName(auth.accountKey)
    await runInDurableObject(index, (_instance: S3SyncIndex, state) => {
      state.storage.sql.exec("INSERT INTO entries (date, state, updated_at) VALUES (?, 'pending', ?)", date, new Date().toISOString())
    })
    await expect(service.ensureDiaryFolder({ ...auth, vaultKey: vaultKey() })).rejects.toThrow(/unauthorized/i)
    await runInDurableObject(index, (_instance: S3SyncIndex, state) => {
      expect(state.storage.sql.exec('SELECT date FROM entries').toArray()).toEqual([{ date }])
      expect(state.storage.sql.exec('SELECT * FROM protected_entries').toArray()).toEqual([])
    })
  })

  it('skips lock prefix scans on unlocked acquire while liveLockUpperBound is below 32', async () => {
    const { writer, handle } = await account()
    const key1 = 'B'.repeat(43)
    const key2 = 'C'.repeat(43)
    let lockScans = 0

    await runInDurableObject(writer, async (_instance: DiaryWriter, state) => {
      const origList = state.storage.list.bind(state.storage)
      state.storage.list = ((options?: DurableObjectListOptions) => {
        if (options?.prefix === 'lock:v3:') lockScans++
        return origList(options)
      }) as typeof state.storage.list
    })

    const first = await writer.coordinate({ action: 'acquire', entryKey: key1 }, handle) as { lease: string }
    expect(lockScans).toBe(1)
    await writer.coordinate({ action: 'release', entryKey: key1, lease: first.lease }, handle)

    const second = await writer.coordinate({ action: 'acquire', entryKey: key2 }, handle) as { lease: string }
    expect(lockScans).toBe(1)
    await writer.coordinate({ action: 'release', entryKey: key2, lease: second.lease }, handle)
  })
})
