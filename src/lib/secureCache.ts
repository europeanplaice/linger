import { getAllCached as getLegacyCached } from './diaryCache'
import type { CachedEntry } from './diaryCache'
import type { DriveFileMeta } from '../types'
import { draftOwnerHash, migrateEncryptedCache, readEncryptedLocal, syncEncryptedLocalBatch, writeEncryptedLocal } from './encryptedLocalStore'
import { accountIdentity, getAccountSnapshot } from './accountSession'
import { getVaultRevision } from './passkeyVault'
import { SecureLocalData } from './secureLocalData'
import { captureLocalContext, prepareLocalContext, sameLocalOwner } from './secureLocalContext'
import type { PreparedLocalContext } from './secureLocalContext'
import type { RestoredDeviceAccount } from './tabSession'

const records = new SecureLocalData<CachedEntry>('diary-cache')
const STARTUP_OWNER_KIND = 'diary-cache-startup-owner'
// Dates are always YYYY-MM-DD, so this cannot collide with a real entry.
const BATCH_PENDING_KEY = '\u0000batch'
const pending = new Map<string, Promise<void>>()
let listEpoch = 0
let inflightList: { key: string; epoch: number; promise: Promise<CachedEntry[]> } | null = null
let cachedList: { key: string; epoch: number; entries: CachedEntry[] } | null = null

function invalidateInflightList(): void {
  listEpoch++
  inflightList = null
  cachedList = null
}

function listCacheKey(context: { userId: string; owner: string }): string {
  return JSON.stringify([context.userId, context.owner.toLowerCase(), getVaultRevision(), getAccountSnapshot().account])
}

function pendingKey(context: { userId: string; owner: string }, id: string): string {
  return JSON.stringify([context.userId, context.owner.toLowerCase(), id])
}

function trackPending(context: { userId: string; owner: string }, ids: string[], operation: () => Promise<void>): Promise<void> {
  const keys = ids.map(id => pendingKey(context, id))
  const next = operation()
  for (const key of keys) pending.set(key, next)
  void next.finally(() => {
    for (const key of keys) if (pending.get(key) === next) pending.delete(key)
  }).catch(() => {})
  return next
}

function ordered(date: string, operation: () => Promise<void>): Promise<void> {
  invalidateInflightList()
  const context = captureLocalContext()
  const key = pendingKey(context, date)
  const previous = pending.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(async () => { context.assertCurrent(); await operation() })
  pending.set(key, next)
  void next.finally(() => { if (pending.get(key) === next) pending.delete(key) }).catch(() => {})
  return next
}

async function waitPending(): Promise<void> {
  const context = captureLocalContext()
  const prefix = `[${JSON.stringify(context.userId)},${JSON.stringify(context.owner.toLowerCase())},`
  await Promise.all([...pending].filter(([key]) => key.startsWith(prefix)).map(([, value]) => value))
  context.assertCurrent()
}

// Legacy plaintext rows are moved into encrypted storage once per unlocked
// vault. Reuse the completed (or in-flight) migration so repeated reads such as
// per-date search hydration do not re-scan the legacy store every time.
let migrated: { key: string; promise: Promise<void> } | null = null

function migrateKey(state: PreparedLocalContext): string {
  return JSON.stringify([state.userId, state.owner.toLowerCase(), getVaultRevision(), getAccountSnapshot().account])
}

async function migrate(prepared?: PreparedLocalContext): Promise<void> {
  const state = prepared ?? await prepareLocalContext()
  const key = migrateKey(state)
  if (migrated?.key === key) return migrated.promise
  const promise = (async () => {
    const legacy = await getLegacyCached()
    state.assertCurrent()
    for (const entry of legacy) {
      if (entry.owner && sameLocalOwner(entry.owner, state.owner)) {
        await migrateEncryptedCache(state.userId, entry, state.guard, state.assertCurrent)
      }
    }
  })()
  migrated = { key, promise }
  promise.catch(() => { if (migrated?.promise === promise) migrated = null })
  return promise
}

export async function rememberStartupCacheOwner(googleSub: string): Promise<void> {
  const context = captureLocalContext()
  if (getAccountSnapshot().account !== accountIdentity({ googleSub })) return
  const current = await readEncryptedLocal<string>(context.userId, STARTUP_OWNER_KIND, googleSub)
  if (current?.value === context.owner) return
  await writeEncryptedLocal(context.userId, STARTUP_OWNER_KIND, googleSub, context.owner, current?.revision ?? null, undefined, context.assertCurrent)
}

/** Look up just the requested date using the owner previously verified for this vault and Google subject. */
export async function readStartupCachedEntry({ userId, googleSub }: RestoredDeviceAccount, date: string): Promise<{ owner: string; content: string } | null> {
  const owner = (await readEncryptedLocal<string>(userId, STARTUP_OWNER_KIND, googleSub))?.value
  if (typeof owner !== 'string' || !owner.trim()) return null
  const kind = `diary-cache:${await draftOwnerHash(owner)}`
  const entry = (await readEncryptedLocal<CachedEntry>(userId, kind, date))?.value
  if (!entry?.owner || !sameLocalOwner(owner, entry.owner) || entry.date !== date || typeof entry.content?.content !== 'string') return null
  return { owner, content: entry.content.content }
}

export async function getCached(date: string): Promise<CachedEntry | null> {
  await waitPending()
  const state = await prepareLocalContext()
  await migrate(state)
  state.assertCurrent()
  return records.get(date)
}

export async function getCachedMany(dates: readonly string[]): Promise<Map<string, CachedEntry>> {
  if (dates.length === 0) return new Map()
  await waitPending()
  const state = await prepareLocalContext()
  await migrate(state)
  state.assertCurrent()
  return records.getMany(dates)
}

export async function getAllCached(): Promise<CachedEntry[]> {
  await waitPending()
  const context = captureLocalContext()
  const key = listCacheKey(context)
  const capturedEpoch = listEpoch
  if (cachedList && cachedList.key === key && cachedList.epoch === capturedEpoch) {
    return cachedList.entries.slice()
  }
  if (inflightList && inflightList.key === key && inflightList.epoch === capturedEpoch) {
    return inflightList.promise.then(entries => entries.slice())
  }
  const promise = (async () => {
    const state = await prepareLocalContext()
    await migrate(state)
    const entries = await records.list()
    state.assertCurrent()
    if (listEpoch === capturedEpoch && listCacheKey(context) === key) {
      cachedList = { key, epoch: capturedEpoch, entries }
    }
    return entries
  })().finally(() => {
    if (inflightList?.promise === promise) inflightList = null
  })
  inflightList = { key, epoch: capturedEpoch, promise }
  return promise.then(entries => entries.slice())
}

export async function putCached(entry: CachedEntry): Promise<void> {
  return ordered(entry.date, async () => {
    const state = await prepareLocalContext(entry.owner)
    if (!entry.owner || !sameLocalOwner(entry.owner, state.owner)) throw new Error('A verified cache owner is required')
    await migrate(state)
    state.assertCurrent()
    await records.update(entry.date, () => entry)
  })
}

export async function updateCachedMeta(owner: string, date: string, meta: DriveFileMeta): Promise<void> {
  return ordered(date, async () => {
    const state = await prepareLocalContext(owner)
    if (!owner || !sameLocalOwner(owner, state.owner)) throw new Error('A verified cache owner is required')
    await migrate(state)
    state.assertCurrent()
    await records.update(date, current => {
      if (!current) return { owner, date, meta }
      if (current.meta.id === meta.id && current.meta.version === meta.version) {
        return { ...current, meta }
      }
      return current
    })
  })
}

export async function syncCachedBatch(upserts: CachedEntry[], deletes: string[]): Promise<void> {
  if (upserts.length === 0 && deletes.length === 0) return
  invalidateInflightList()
  // Wait for earlier writes before opening the batch transaction, then publish
  // the batch itself as pending so readers cannot observe a half-applied sync.
  await waitPending()
  const context = captureLocalContext()
  const touched = [...new Set([...upserts.map(entry => entry.date), ...deletes])]
  const ids = touched.length > 0 ? touched : [BATCH_PENDING_KEY]
  return trackPending(context, ids, async () => {
    const state = await prepareLocalContext(upserts[0]?.owner)
    for (const entry of upserts) {
      if (!entry.owner || !sameLocalOwner(entry.owner, state.owner)) {
        throw new Error('A verified cache owner is required')
      }
    }
    await migrate(state)
    state.assertCurrent()
    await syncEncryptedLocalBatch(
      state.userId,
      `diary-cache:${state.guard.ownerHash}`,
      upserts.map(entry => ({ id: entry.date, value: entry })),
      deletes,
      state.guard,
      state.assertCurrent,
    )
  })
}

export async function deleteCached(date: string, owner?: string): Promise<void> {
  return ordered(date, async () => {
    const state = await prepareLocalContext(owner)
    await migrate(state)
    state.assertCurrent()
    await records.remove(date)
  })
}

export async function clearCache(): Promise<void> {
  invalidateInflightList()
  await waitPending()
  await migrate()
  for (const entry of await records.list()) {
    await records.remove(entry.date, current => JSON.stringify(current) === JSON.stringify(entry))
  }
}

/** Ownerless old cache rows are only claimed after an explicit user choice. */
export async function hasLegacyCache(): Promise<boolean> {
  await migrate()
  const state = await prepareLocalContext()
  const rows = await getLegacyCached()
  state.assertCurrent()
  return rows.some(row => !row.owner || sameLocalOwner(row.owner, state.owner))
}

export async function recoverLegacyCache(): Promise<void> {
  invalidateInflightList()
  const state = await prepareLocalContext()
  const rows = await getLegacyCached()
  for (const row of rows) {
    state.assertCurrent()
    if (row.owner && !sameLocalOwner(row.owner, state.owner)) continue
    const recovered = { ...row, owner: state.owner }
    if (!await migrateEncryptedCache(state.userId, row, state.guard, state.assertCurrent, recovered)) {
      throw new Error('Legacy cache changed or conflicts with encrypted data')
    }
  }
  state.assertCurrent()
}
