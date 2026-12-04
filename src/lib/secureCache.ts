import { getAllCached as getLegacyCached } from './diaryCache'
import type { CachedEntry } from './diaryCache'
import { draftOwnerHash, migrateEncryptedCache, readEncryptedLocal, syncEncryptedLocalBatch, writeEncryptedLocal } from './encryptedLocalStore'
import { accountIdentity, getAccountSnapshot } from './accountSession'
import { SecureLocalData } from './secureLocalData'
import { captureLocalContext, prepareLocalContext, sameLocalOwner } from './secureLocalContext'
import type { RestoredDeviceAccount } from './tabSession'

const records = new SecureLocalData<CachedEntry>('diary-cache')
const STARTUP_OWNER_KIND = 'diary-cache-startup-owner'
const pending = new Map<string, Promise<void>>()
let inflightList: { key: string; promise: Promise<CachedEntry[]> } | null = null

function invalidateInflightList(): void {
  inflightList = null
}

function ordered(date: string, operation: () => Promise<void>): Promise<void> {
  invalidateInflightList()
  const context = captureLocalContext()
  const key = JSON.stringify([context.userId, context.owner.toLowerCase(), date])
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

async function migrate(prepared?: Awaited<ReturnType<typeof prepareLocalContext>>): Promise<void> {
  const state = prepared ?? await prepareLocalContext()
  const legacy = await getLegacyCached()
  state.assertCurrent()
  for (const entry of legacy) {
    if (entry.owner && sameLocalOwner(entry.owner, state.owner)) {
      await migrateEncryptedCache(state.userId, entry, state.guard, state.assertCurrent)
    }
  }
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

export async function getAllCached(): Promise<CachedEntry[]> {
  await waitPending()
  const context = captureLocalContext()
  const key = JSON.stringify([context.userId, context.owner.toLowerCase()])
  if (inflightList?.key === key) return inflightList.promise
  const promise = (async () => {
    const state = await prepareLocalContext()
    await migrate(state)
    return records.list()
  })().finally(() => {
    if (inflightList?.promise === promise) inflightList = null
  })
  inflightList = { key, promise }
  return promise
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

export async function syncCachedBatch(upserts: CachedEntry[], deletes: string[]): Promise<void> {
  if (upserts.length === 0 && deletes.length === 0) return
  invalidateInflightList()
  await waitPending()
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
