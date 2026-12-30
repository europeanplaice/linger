import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import { deleteEncryptedLocal, DraftKeyMismatchError, draftOwnerHash, listEncryptedLocal, migrateEncryptedDraft, putEncryptedLocal, readEncryptedLocal, verifyDraftKey, writeEncryptedLocal } from '../../src/lib/encryptedLocalStore'
import { encryptLocalData, localDataLookupKey } from '../../src/lib/localDataCrypto'
import { getDraft, putDraft } from '../../src/lib/diaryCache'

afterEach(() => { clearVaultKey(); vi.restoreAllMocks() })

describe('encrypted local store', () => {
  it('keeps content and identifiers out of stored records and rejects stale writes', async () => {
    const userId = 'local-test-user'
    const id = crypto.randomUUID()
    unlockVaultWithKey(userId, new Uint8Array(32).fill(9))
    const first = await writeEncryptedLocal(userId, 'draft', id, { content: 'private diary text' }, null)
    expect((await readEncryptedLocal<{ content: string }>(userId, 'draft', id))?.value.content).toBe('private diary text')
    const next = await writeEncryptedLocal(userId, 'draft', id, { content: 'newer text' }, first)
    expect(await listEncryptedLocal(userId, 'draft')).toContainEqual({ value: { content: 'newer text' }, revision: next })
    await expect(writeEncryptedLocal(userId, 'draft', id, { content: 'older text' }, first)).rejects.toThrow('changed')
    expect(await deleteEncryptedLocal(userId, 'draft', id, first)).toBe(false)

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('linger_diary_cache')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const records = await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('secureRecords').objectStore('secureRecords').getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const serialized = JSON.stringify(records)
    expect(serialized).not.toContain('newer text')
    expect(serialized).not.toContain(id)
    expect(serialized).not.toContain(userId)
    expect(serialized).not.toContain('draft')
    db.close()
    expect(await deleteEncryptedLocal(userId, 'draft', id, next)).toBe(true)
    expect(await readEncryptedLocal(userId, 'draft', id)).toBeNull()
  })

  it('allows only one concurrent writer to update the same revision', async () => {
    const id = crypto.randomUUID()
    unlockVaultWithKey('concurrent', new Uint8Array(32).fill(3))
    const revision = await writeEncryptedLocal('concurrent', 'draft', id, 'original', null)
    const results = await Promise.allSettled([
      writeEncryptedLocal('concurrent', 'draft', id, 'first', revision),
      writeEncryptedLocal('concurrent', 'draft', id, 'second', revision),
    ])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(['first', 'second']).toContain((await readEncryptedLocal('concurrent', 'draft', id))?.value)
  })

  it('does not read data while locked or under a different key', async () => {
    const id = crypto.randomUUID()
    unlockVaultWithKey('account', new Uint8Array(32).fill(1))
    await writeEncryptedLocal('account', 'draft', id, 'private', null)
    clearVaultKey()
    await expect(readEncryptedLocal('account', 'draft', id)).rejects.toThrow('Passkey unlock required')
    unlockVaultWithKey('account', new Uint8Array(32).fill(2))
    expect(await readEncryptedLocal('account', 'draft', id)).toBeNull()
  })

  it('distinguishes a replacement vault or incorrect key from an empty account', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    unlockVaultWithKey('old-vault', new Uint8Array(32).fill(1))
    await verifyDraftKey(owner, 'old-vault')
    await verifyDraftKey(owner.toUpperCase(), 'old-vault')
    await writeEncryptedLocal('old-vault', 'draft', 'test-draft', 'private', null)
    unlockVaultWithKey('new-vault', new Uint8Array(32).fill(2))
    await expect(verifyDraftKey(owner, 'new-vault')).rejects.toThrow('saved drafts cannot be opened')
    unlockVaultWithKey('old-vault', new Uint8Array(32).fill(2))
    await expect(verifyDraftKey(owner, 'old-vault')).rejects.toThrow('saved drafts cannot be opened')
    unlockVaultWithKey('old-vault', new Uint8Array(32).fill(1))
    await expect(verifyDraftKey(owner, 'old-vault')).resolves.toMatchObject({ revision: expect.any(String) })
  })

  it('allows a new vault when no drafts exist, and rejects an old tab’s stale marker', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    unlockVaultWithKey('old-empty', new Uint8Array(32).fill(1))
    const oldGuard = await verifyDraftKey(owner, 'old-empty')
    unlockVaultWithKey('new-empty', new Uint8Array(32).fill(2))
    const newGuard = await verifyDraftKey(owner, 'new-empty')
    expect(newGuard.revision).not.toBe(oldGuard.revision)
    unlockVaultWithKey('old-empty', new Uint8Array(32).fill(1))
    await expect(writeEncryptedLocal('old-empty', 'draft', 'late-write', 'unsynced', null, oldGuard)).rejects.toThrow('changed')
  })

  it('rejects tampering with the saved key marker', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    unlockVaultWithKey('marker-test', new Uint8Array(32).fill(11))
    const guard = await verifyDraftKey(owner, 'marker-test')
    await writeEncryptedLocal('marker-test', 'draft', '2026-01-01', 'private', null, guard)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('linger_diary_cache')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('draftKeyMarkers', 'readwrite')
      const store = tx.objectStore('draftKeyMarkers')
      const request = store.get(guard.ownerHash)
      request.onsuccess = () => store.put({ ...request.result, group: 'tampered' })
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
    })
    db.close()
    await expect(verifyDraftKey(owner, 'marker-test')).rejects.toThrow('saved drafts cannot be opened')
    expect((await readEncryptedLocal('marker-test', 'draft', '2026-01-01'))?.value).toBe('private')
  })

  it('migrates a matching legacy draft atomically and refuses a stale snapshot', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const user = crypto.randomUUID()
    const draft = { owner, date: '2026-01-02', content: 'legacy secret', baseVersion: null, baseContent: null, savedAt: 1 }
    unlockVaultWithKey(user, new Uint8Array(32).fill(4))
    await verifyDraftKey(owner, user)
    await putDraft(draft)
    await putDraft({ ...draft, content: 'newer secret', savedAt: 2 })
    expect(await migrateEncryptedDraft(user, draft)).toBe(false)
    expect(await readEncryptedLocal(user, 'draft', draft.date)).toBeNull()
    const latest = (await getDraft(draft.date, owner))!
    expect(await migrateEncryptedDraft(user, latest)).toBe(true)
    expect(await getDraft(draft.date, owner)).toBeUndefined()
    expect((await readEncryptedLocal<typeof draft>(user, 'draft', draft.date))?.value.content).toBe('newer secret')
  })

  it('preserves the legacy draft if encrypted storage fails', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const user = crypto.randomUUID()
    const draft = { owner, date: '2026-01-04', content: 'must survive', baseVersion: null, baseContent: null, savedAt: 1 }
    unlockVaultWithKey(user, new Uint8Array(32).fill(4))
    const guard = await verifyDraftKey(owner, user)
    await putDraft(draft)
    const add = IDBObjectStore.prototype.add
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'secureRecords') throw new DOMException('Storage full', 'QuotaExceededError')
      return add.apply(this, args)
    })
    await expect(migrateEncryptedDraft(user, draft, guard)).rejects.toThrow('Storage full')
    expect(await getDraft(draft.date, owner)).toEqual(draft)
    expect(await readEncryptedLocal(user, 'draft', draft.date)).toBeNull()
  })

  it('keeps both copies when legacy and encrypted drafts diverge', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const user = crypto.randomUUID()
    const draft = { owner, date: '2026-01-06', content: 'legacy edits', baseVersion: null, baseContent: null, savedAt: 1 }
    const other = { ...draft, content: 'encrypted edits', savedAt: 2 }
    unlockVaultWithKey(user, new Uint8Array(32).fill(4))
    const guard = await verifyDraftKey(owner, user)
    await putDraft(draft)
    await writeEncryptedLocal(user, 'draft', draft.date, other, null, guard)
    await expect(migrateEncryptedDraft(user, draft, guard)).rejects.toThrow('drafts differ')
    expect(await getDraft(draft.date, owner)).toEqual(draft)
    expect((await readEncryptedLocal<typeof draft>(user, 'draft', draft.date))?.value).toEqual(other)
  })

  it('does not migrate or write after the verified account changes', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const user = crypto.randomUUID()
    const draft = { owner, date: '2026-01-05', content: 'old account draft', baseVersion: null, baseContent: null, savedAt: 1 }
    unlockVaultWithKey(user, new Uint8Array(32).fill(4))
    const guard = await verifyDraftKey(owner, user)
    await putDraft(draft)
    const changed = () => { throw new Error('account changed') }
    await expect(migrateEncryptedDraft(user, draft, guard, changed)).rejects.toThrow('account changed')
    expect(await getDraft(draft.date, owner)).toEqual(draft)
    await expect(writeEncryptedLocal(user, 'draft', draft.date, draft, null, guard, changed)).rejects.toThrow('account changed')
    expect(await readEncryptedLocal(user, 'draft', draft.date)).toBeNull()
  })

  it('putEncryptedLocal overwrites with a valid guard and rejects stale guards or changed contexts', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const user = crypto.randomUUID()
    const id = '2026-01-07'
    unlockVaultWithKey(user, new Uint8Array(32).fill(5))
    const guard = await verifyDraftKey(owner, user)
    await putEncryptedLocal(user, 'diary-cache', id, { v: 1 }, guard)
    expect((await readEncryptedLocal<{ v: number }>(user, 'diary-cache', id))?.value).toEqual({ v: 1 })
    await putEncryptedLocal(user, 'diary-cache', id, { v: 2 }, guard)
    expect((await readEncryptedLocal<{ v: number }>(user, 'diary-cache', id))?.value).toEqual({ v: 2 })

    const staleGuard = { ...guard, revision: 'stale-revision' }
    await expect(putEncryptedLocal(user, 'diary-cache', id, { v: 3 }, staleGuard)).rejects.toThrow('changed')
    expect((await readEncryptedLocal<{ v: number }>(user, 'diary-cache', id))?.value).toEqual({ v: 2 })

    const changed = () => { throw new Error('account changed') }
    await expect(putEncryptedLocal(user, 'diary-cache', id, { v: 4 }, guard, changed)).rejects.toThrow('account changed')
    expect((await readEncryptedLocal<{ v: number }>(user, 'diary-cache', id))?.value).toEqual({ v: 2 })
  })

  it('converges when concurrent verifyDraftKey calls replace an empty account marker', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    unlockVaultWithKey('old-race', new Uint8Array(32).fill(1))
    await verifyDraftKey(owner, 'old-race')
    unlockVaultWithKey('new-race', new Uint8Array(32).fill(2))
    const [first, second] = await Promise.all([
      verifyDraftKey(owner, 'new-race'),
      verifyDraftKey(owner, 'new-race'),
    ])
    expect(first).toEqual(second)
  })

  it('fails closed when a concurrent replacement writes an invalid same-user marker', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const ownerHash = await draftOwnerHash(owner)
    unlockVaultWithKey('old-invalid-race', new Uint8Array(32).fill(1))
    await verifyDraftKey(owner, 'old-invalid-race')

    unlockVaultWithKey('new-invalid-race', new Uint8Array(32).fill(2))
    const group = await localDataLookupKey('new-invalid-race', 'group', 'draft')
    const revision = crypto.randomUUID()
    const envelope = await encryptLocalData('new-invalid-race', 'draft-key-marker', ownerHash, {
      purpose: 'linger-draft-key-v1',
      group,
      revision,
    })
    const tampered = { ownerHash, userId: 'new-invalid-race', group: 'tampered', revision, envelope }

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('linger_diary_cache')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const origTransaction = IDBDatabase.prototype.transaction
    let injected = false
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, storeNames, mode, options) {
      if (!injected && Array.isArray(storeNames) && storeNames.includes('draftKeyMarkers') && mode === 'readwrite') {
        injected = true
        const tx = origTransaction.call(this, 'draftKeyMarkers', 'readwrite')
        tx.objectStore('draftKeyMarkers').put(tampered)
      }
      return origTransaction.call(this, storeNames, mode, options)
    })

    await expect(verifyDraftKey(owner, 'new-invalid-race')).rejects.toBeInstanceOf(DraftKeyMismatchError)
    vi.restoreAllMocks()
    const stored = await new Promise<unknown>((resolve, reject) => {
      const request = db.transaction('draftKeyMarkers', 'readonly').objectStore('draftKeyMarkers').get(ownerHash)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    db.close()
    expect(stored).toEqual(tampered)
  })

  it('re-claims cleanly when a stale empty marker is deleted before replacement', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    const ownerHash = await draftOwnerHash(owner)
    unlockVaultWithKey('old-del-race', new Uint8Array(32).fill(1))
    await verifyDraftKey(owner, 'old-del-race')
    unlockVaultWithKey('new-del-race', new Uint8Array(32).fill(2))

    const origTransaction = IDBDatabase.prototype.transaction
    let deleted = false
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, storeNames, mode, options) {
      if (!deleted && Array.isArray(storeNames) && storeNames.includes('draftKeyMarkers') && mode === 'readwrite') {
        deleted = true
        const tx = origTransaction.call(this, 'draftKeyMarkers', 'readwrite')
        tx.objectStore('draftKeyMarkers').delete(ownerHash)
      }
      return origTransaction.call(this, storeNames, mode, options)
    })

    const guard = await verifyDraftKey(owner, 'new-del-race')
    expect(guard.ownerHash).toBe(ownerHash)
    expect(deleted).toBe(true)
  })

  it('treats marker field equality independently of object key order', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    unlockVaultWithKey('old-order', new Uint8Array(32).fill(1))
    const oldGuard = await verifyDraftKey(owner, 'old-order')
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('linger_diary_cache')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('draftKeyMarkers', 'readwrite')
      const store = tx.objectStore('draftKeyMarkers')
      const req = store.get(oldGuard.ownerHash)
      req.onsuccess = () => {
        const m = req.result
        store.put({
          envelope: { ciphertext: m.envelope.ciphertext, iv: m.envelope.iv, version: m.envelope.version },
          revision: m.revision,
          group: m.group,
          userId: m.userId,
          ownerHash: m.ownerHash,
        })
      }
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
    })
    db.close()

    unlockVaultWithKey('new-order', new Uint8Array(32).fill(2))
    const newGuard = await verifyDraftKey(owner, 'new-order')
    expect(newGuard.revision).not.toBe(oldGuard.revision)
  })

  it('does not misclassify non-OperationError decrypt failures as DraftKeyMismatchError', async () => {
    const owner = `${crypto.randomUUID()}@example.com`
    unlockVaultWithKey('transient-err-user', new Uint8Array(32).fill(7))
    await verifyDraftKey(owner, 'transient-err-user')
    const transient = new Error('temporary crypto failure')
    vi.spyOn(crypto.subtle, 'decrypt').mockRejectedValueOnce(transient)
    await expect(verifyDraftKey(owner, 'transient-err-user')).rejects.toBe(transient)
  })
})
