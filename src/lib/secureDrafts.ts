import { getAccountSnapshot } from './accountSession'
import { getAllDrafts as getAllLegacyDrafts } from './diaryCache'
import type { DraftEntry } from './diaryCache'
import {
  deleteEncryptedLocal, listEncryptedLocal, LocalWriteConflictError, migrateEncryptedDraft,
  readEncryptedLocal, writeEncryptedLocal,
} from './encryptedLocalStore'
import type { DraftKeyGuard } from './encryptedLocalStore'
import { getVaultRevision, getVaultUserId } from './passkeyVault'
import { prepareLocalContext } from './secureLocalContext'

const KIND = 'draft'
const pendingWrites = new Map<string, Promise<void>>()

function sameOwner(a: string, b: string): boolean { return a.trim().toLowerCase() === b.trim().toLowerCase() }

/** Bind every operation to the server-verified Google account and this vault. */
function context(owner: string): { userId: string; assertCurrent: () => void } {
  const account = getAccountSnapshot()
  const userId = getVaultUserId()
  const revision = getVaultRevision()
  if (!owner || !account.account || !account.verifiedEmail || !sameOwner(account.verifiedEmail, owner) || !userId) {
    throw new Error('A verified account and unlocked passkey are required for drafts')
  }
  return {
    userId,
    assertCurrent: () => {
      if (getAccountSnapshot() !== account || getVaultUserId() !== userId || getVaultRevision() !== revision) {
        throw new Error('Account or passkey changed during draft operation')
      }
    },
  }
}

async function prepare(owner: string) {
  const state = context(owner)
  const prepared = await prepareLocalContext(owner)
  state.assertCurrent()
  return { ...state, guard: prepared.guard }
}

// Legacy plaintext drafts are migrated once per unlocked vault session,
// mirroring secureCache.ts so every checkpoint/delete skips redundant IDB reads.
let migrated: { key: string; promise: Promise<void> } | null = null

function migrateKey(owner: string, userId: string): string {
  return JSON.stringify([userId, owner.trim().toLowerCase(), getVaultRevision(), getAccountSnapshot().account])
}

/** Move any unchanged legacy copies before returning an encrypted result. */
async function migrate(owner: string, userId: string, guard: DraftKeyGuard, assertCurrent: () => void): Promise<void> {
  const key = migrateKey(owner, userId)
  if (migrated?.key === key) {
    await migrated.promise
    assertCurrent()
    return
  }
  const promise = (async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const legacy = await getAllLegacyDrafts(owner)
      assertCurrent()
      if (legacy.length === 0) return
      for (const draft of legacy) {
        if (!draft.owner || !sameOwner(draft.owner, owner)) throw new Error('Legacy draft owner does not match')
        await migrateEncryptedDraft(userId, draft, guard, assertCurrent)
        assertCurrent()
      }
    }
    throw new Error('A legacy draft keeps changing; retry after closing other tabs')
  })()
  migrated = { key, promise }
  promise.catch(() => { if (migrated?.promise === promise) migrated = null })
  await promise
  assertCurrent()
}

function writeQueueKey(userId: string, owner: string, date: string): string {
  return JSON.stringify([userId, owner.trim().toLowerCase(), date])
}

async function withDraftWriteLock<T>(
  owner: string,
  date: string,
  task: (captured: { userId: string; assertCurrent: () => void }) => Promise<T>,
): Promise<T> {
  const captured = context(owner)
  const key = writeQueueKey(captured.userId, owner, date)
  const previous = pendingWrites.get(key) ?? Promise.resolve()
  const pending = previous.catch(() => {}).then(async () => {
    captured.assertCurrent()
    return task(captured)
  })
  const settled = pending.then(() => {}, () => {})
  pendingWrites.set(key, settled)
  try {
    return await pending
  } finally {
    if (pendingWrites.get(key) === settled) pendingWrites.delete(key)
  }
}

export async function getSecureDraft(owner: string, date: string): Promise<DraftEntry | undefined> {
  const captured = context(owner)
  const key = writeQueueKey(captured.userId, owner, date)
  while (true) {
    const pending = pendingWrites.get(key)
    if (!pending) break
    await pending
    captured.assertCurrent()
  }
  const state = await prepare(owner)
  await migrate(owner, state.userId, state.guard, state.assertCurrent)
  const result = await readEncryptedLocal<DraftEntry>(state.userId, KIND, date)
  state.assertCurrent()
  if (result && (!result.value.owner || !sameOwner(result.value.owner, owner))) throw new Error('Stored draft owner does not match')
  return result?.value
}

export async function getAllSecureDrafts(owner: string): Promise<DraftEntry[]> {
  const captured = context(owner)
  const ownerPrefix = JSON.stringify([captured.userId, owner.trim().toLowerCase()]).slice(0, -1) + ','
  while (true) {
    const active = Array.from(pendingWrites.entries())
      .filter(([key]) => key.startsWith(ownerPrefix))
      .map(([, promise]) => promise)
    if (active.length === 0) break
    await Promise.all(active)
    captured.assertCurrent()
  }
  const state = await prepare(owner)
  await migrate(owner, state.userId, state.guard, state.assertCurrent)
  const result = await listEncryptedLocal<DraftEntry>(state.userId, KIND)
  state.assertCurrent()
  if (result.some(row => !row.value.owner || !sameOwner(row.value.owner, owner))) throw new Error('Stored draft owner does not match')
  return result.map(row => row.value).sort((a, b) => a.date.localeCompare(b.date))
}

export async function putSecureDraft(draft: DraftEntry): Promise<void> {
  if (!draft.owner) throw new Error('A verified draft owner is required')
  const owner = draft.owner
  await withDraftWriteLock(owner, draft.date, async () => {
    const state = await prepare(owner)
    await migrate(owner, state.userId, state.guard, state.assertCurrent)
    for (let attempt = 0; attempt < 4; attempt++) {
      const existing = await readEncryptedLocal<DraftEntry>(state.userId, KIND, draft.date)
      state.assertCurrent()
      if (existing && (!existing.value.owner || !sameOwner(existing.value.owner, owner))) throw new Error('Stored draft owner does not match')
      if (existing && (existing.value.savedAt > draft.savedAt ||
          (existing.value.savedAt === draft.savedAt && existing.value.content !== draft.content))) {
        throw new Error('A newer or concurrent draft already exists')
      }
      try {
        // A late lifecycle flush of the same snapshot must retain its retry identity.
        const old = existing?.value
        const snapshot = !draft.operationId && old?.operationId && old.content === draft.content &&
          old.baseVersion === draft.baseVersion && old.baseFileId === draft.baseFileId
          ? { ...draft, operationId: old.operationId } : draft
        await writeEncryptedLocal(state.userId, KIND, draft.date, snapshot, existing?.revision ?? null, state.guard, state.assertCurrent)
        state.assertCurrent()
        return
      } catch (error) {
        if (!(error instanceof LocalWriteConflictError) || attempt === 3) throw error
        state.assertCurrent()
      }
    }
  })
}

export async function deleteSecureDraft(owner: string, date: string, expectedContent?: string, expectedSavedAt?: number): Promise<boolean> {
  return withDraftWriteLock(owner, date, async () => {
    const state = await prepare(owner)
    await migrate(owner, state.userId, state.guard, state.assertCurrent)
    const existing = await readEncryptedLocal<DraftEntry>(state.userId, KIND, date)
    state.assertCurrent()
    if (existing && (!existing.value.owner || !sameOwner(existing.value.owner, owner))) throw new Error('Stored draft owner does not match')
    if (!existing || (expectedContent !== undefined && existing.value.content !== expectedContent)) return false
    if (expectedSavedAt !== undefined && existing.value.savedAt !== expectedSavedAt) return false
    await deleteEncryptedLocal(state.userId, KIND, date, existing.revision, state.guard, state.assertCurrent)
    state.assertCurrent()
    return true
  })
}

export function markSecureDraftConflicted(expected: DraftEntry): Promise<boolean> {
  return updateSnapshot(expected, { conflicted: true })
}

// Upgrade drafts written offline or by an older client before the first upload.
// A later retry must read the same ID even if the first response never arrived.
export function assignDraftOperation(expected: DraftEntry, operationId: string): Promise<boolean> {
  return updateSnapshot(expected, { operationId })
}

async function updateSnapshot(expected: DraftEntry, patch: { operationId: string } | { conflicted: true }): Promise<boolean> {
  if (!expected.owner) return false
  const owner = expected.owner
  return withDraftWriteLock(owner, expected.date, async () => {
    const state = await prepare(owner)
    await migrate(owner, state.userId, state.guard, state.assertCurrent)
    const existing = await readEncryptedLocal<DraftEntry>(state.userId, KIND, expected.date)
    state.assertCurrent()
    if (existing && (!existing.value.owner || !sameOwner(existing.value.owner, owner))) throw new Error('Stored draft owner does not match')
    if (!existing || existing.value.content !== expected.content || existing.value.savedAt !== expected.savedAt ||
        existing.value.baseFileId !== expected.baseFileId ||
        existing.value.baseVersion !== expected.baseVersion || existing.value.baseContent !== expected.baseContent ||
        existing.value.conflicted !== expected.conflicted) return false
    if ('operationId' in patch && (existing.value.operationId || existing.value.reviewPending ||
        existing.value.recoveryOnly !== expected.recoveryOnly)) return false
    await writeEncryptedLocal(state.userId, KIND, expected.date, { ...existing.value, ...patch }, existing.revision, state.guard, state.assertCurrent)
    state.assertCurrent()
    return true
  })
}

export async function clearSecureDraftConflict(owner: string, date: string): Promise<boolean> {
  return withDraftWriteLock(owner, date, async () => {
    const state = await prepare(owner)
    await migrate(owner, state.userId, state.guard, state.assertCurrent)
    for (let attempt = 0; attempt < 4; attempt++) {
      const existing = await readEncryptedLocal<DraftEntry>(state.userId, KIND, date)
      state.assertCurrent()
      if (existing && (!existing.value.owner || !sameOwner(existing.value.owner, owner))) throw new Error('Stored draft owner does not match')
      if (!existing || !existing.value.conflicted) return false
      const { conflicted: _conflicted, ...rest } = existing.value
      try {
        await writeEncryptedLocal(state.userId, KIND, date, rest, existing.revision, state.guard, state.assertCurrent)
        state.assertCurrent()
        return true
      } catch (error) {
        if (!(error instanceof LocalWriteConflictError) || attempt === 3) throw error
        state.assertCurrent()
      }
    }
    return false
  })
}
