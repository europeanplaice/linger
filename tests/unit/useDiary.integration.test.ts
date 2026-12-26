import { conflictBackups } from '../../src/lib/conflictBackup'
import { driveChecksum } from '../helpers/driveChecksum'
import 'fake-indexeddb/auto'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EntryConflictError, useDiary } from '../../src/hooks/useDiary'
import { DriveHttpError, SaveConflictError, TokenExpiredError, clearCachedFolderId, type SaveEntryOptions } from '../../src/api/driveEntries'
import { clearCache as clearLegacyCache, getAllDrafts as getLegacyDrafts, deleteDraft as deleteLegacyDraft } from '../../src/lib/diaryCache'
import { clearCache, getAllCached, putCached } from '../../src/lib/secureCache'
import { SyncQueueManager } from '../../src/lib/syncQueue'
import { deleteDraft, getAllDrafts, putDraft } from '../../src/lib/draftStorage'
import { setActiveAccount } from '../../src/lib/accountSession'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import type { DriveChange, DriveFileMeta, LoadedDiaryEntry } from '../../src/types'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'
import { todayYmd } from '../../src/utils/date'

// Exercise hook replay and conflict handling at the browser writer boundary.
// driveEntries.test.ts covers the lock protocol and the Drive HTTP exchange.
vi.mock('../../src/api/diaryWrites', async original => ({
  ...await original<typeof import('../../src/api/diaryWrites')>(),
  async saveEntry(day: string, entry: { content: string }, options: SaveEntryOptions) {
    const response = await write(day, { bytes: new TextEncoder().encode(entry.content).length,
      fileId: options.fileId, baseVersion: options.baseVersion, force: options.force })
    if (response.status === 409) throw new SaveConflictError((await response.json() as { conflict: LoadedDiaryEntry | null }).conflict)
    if (response.status === 401) throw new TokenExpiredError()
    if (!response.ok) throw new DriveHttpError(response.status, 'Save failed')
    return response.json()
  },
}))

const date = '2026-05-01'
const email = 'user@example.com'
const meta = (day = date, version = '1'): DriveFileMeta => ({
  id: `file-${day}`,
  name: `diary-${day}.txt`,
  version,
  mimeType: 'text/plain',
  parents: ['folder-1'],
  trashed: false,
})
const entry = (day = date, version = '1', content = 'hello') => ({
  entry: { date: day, content }, meta: meta(day, version),
})
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

let files: DriveFileMeta[]
let changes: DriveChange[]
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>
let read: ReturnType<typeof vi.fn<(day: string) => Promise<Response>>>
let write: ReturnType<typeof vi.fn<(day: string, body: Record<string, unknown>) => Promise<Response>>>

beforeEach(async () => {
  await clearLegacyCache()
  for (const draft of await getLegacyDrafts()) await deleteLegacyDraft(draft.date, draft.owner)
  localStorage.clear()
  localStorage.setItem('linger_session_user', email)
  unlockVaultWithKey('test-vault', new Uint8Array(32).fill(5))
  setActiveAccount(`email:${encodeURIComponent(email)}`, false, email)
  setOAuthCredentials({ accessToken: 'test-token', idToken: 'test-id', expiresAt: Date.now() + 60_000 })
  await clearCache()
  clearCachedFolderId()
  await new SyncQueueManager(email).clear()
  for (const draft of await getAllDrafts(email)) await deleteDraft(draft.date, email)
  // Node's BroadcastChannel would connect unrelated jsdom tests. Actual tab
  // messaging is covered by tests/multitab.test.ts.
  vi.stubGlobal('BroadcastChannel', undefined)
  files = []
  changes = []
  read = vi.fn().mockImplementation(async () => json(null, 404))
  write = vi.fn().mockImplementation(async () => json({ error: 'unexpected write' }, 400))
  const contents = new Map<string, string>()
  const pendingReads = new Map<string, Promise<void>>()
  fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const url = new URL(String(input), window.location.origin)
    if (url.pathname === '/api/drive/folders' && url.searchParams.get('current') === '1') return json({ folderId: 'folder-1' })
    if (url.origin === 'https://www.googleapis.com' && url.pathname === '/drive/v3/changes/startPageToken') {
      return json({ startPageToken: 'tok-start' })
    }
    if (url.origin === 'https://www.googleapis.com' && url.pathname === '/drive/v3/changes') {
      return json({ changes, newStartPageToken: 'tok-2' })
    }
    if (url.origin === 'https://www.googleapis.com' && url.pathname === '/drive/v3/files') {
      const q = url.searchParams.get('q') ?? ''
      const dateMatch = q.match(/name='diary-(\d{4}-\d{2}-\d{2})\.(?:md|txt)'/)
      if (dateMatch) {
        const entryDate = dateMatch[1]
        const response = await read(entryDate)
        if (response.status === 404) return json({ files: [] })
        if (!response.ok) return response
        const loaded = await response.json() as LoadedDiaryEntry
        contents.set(loaded.meta.id, loaded.entry.content)
        return json({ files: [{ ...loaded.meta, sha256Checksum: await driveChecksum(loaded.entry.content) }] })
      }
      return json({ files })
    }
    if (url.origin === 'https://www.googleapis.com' && url.pathname.startsWith('/drive/v3/files/')) {
      const requestedFileId = url.pathname.slice('/drive/v3/files/'.length)
      if (requestedFileId === 'folder-1') {
        return json({ id: 'folder-1', name: 'linger_diary', mimeType: 'application/vnd.google-apps.folder', trashed: false })
      }
      if (init?.method === 'PATCH') {
        return json({ id: requestedFileId, trashed: true })
      }
      if (url.searchParams.get('alt') === 'media') {
        await pendingReads.get(requestedFileId)
        return new Response(contents.get(requestedFileId))
      }
      const entryDate = requestedFileId.startsWith('file-20')
        ? requestedFileId.slice('file-'.length)
        : (files.find(f => f.id === requestedFileId)?.name.match(/diary-(\d{4}-\d{2}-\d{2})/)?.[1] ?? date)
      let releaseRead!: () => void
      const readGate = new Promise<void>(resolve => { releaseRead = resolve })
      pendingReads.set(requestedFileId, readGate)
      try {
        const response = await read(entryDate)
        if (!response.ok) return response
        const loaded = await response.json() as LoadedDiaryEntry
        contents.set(loaded.meta.id, loaded.entry.content)
        return json({ ...loaded.meta, sha256Checksum: await driveChecksum(loaded.entry.content) })
      } finally {
        releaseRead()
        if (pendingReads.get(requestedFileId) === readGate) pendingReads.delete(requestedFileId)
      }
    }
    if (url.pathname === '/api/drive/upload') return json({ status: 'ok', lease: crypto.randomUUID() })
    throw new Error(`Unexpected fetch: ${init?.method ?? 'GET'} ${input}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(async () => {
  cleanup()
  // Drain outstanding IDB operations before clearing storage for the next case.
  await Promise.all([getAllCached(), getAllDrafts(email)])
  vi.unstubAllGlobals()
  setActiveAccount(null)
  clearVaultKey()
  clearOAuthCredentials()
})

async function start(initialFiles: DriveFileMeta[] = []) {
  files = initialFiles
  const onExpired = vi.fn()
  const onEvicted = vi.fn()
  const hook = renderHook(() => useDiary('signedIn', email, onExpired, onEvicted))
  await waitFor(() => expect(hook.result.current.freshListLoaded).toBe(true), { interval: 5 })
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1 + Math.min(3, initialFiles.length)), { interval: 5 })
  await act(async () => {})
  expect(hook.result.current.error).toBeNull()
  fetchMock.mockClear()
  read.mockClear()
  onEvicted.mockClear()
  return { ...hook, onExpired, onEvicted }
}

describe('useDiary HTTP and storage integration', () => {
  it('tracks file sharing independently of text revisions and the selected date', async () => {
    files = [{ ...meta(), shared: true, ownedByMe: true }]
    const { result, rerender } = renderHook((day: string) => useDiary('signedIn', email, vi.fn(), undefined, day), { initialProps: date })
    await waitFor(() => expect(result.current.sharedEntryId).toBe(meta().id))
    rerender('2026-05-02')
    expect(result.current.sharedEntryId).toBeNull()
    rerender(date)
    const loaded = entry()
    read.mockImplementation(async () => json(loaded))
    await act(async () => { await result.current.getContent(date, { forceNetwork: true }) })
    fetchMock.mockClear()
    loaded.meta.shared = true
    await act(async () => { expect(await result.current.checkEntryFreshness(date, '1')).toBe(false) })
    expect(result.current.sharedEntryId).toBe(meta().id)
    const requests = fetchMock.mock.calls.map(([url]) => new URL(String(url), window.location.origin))
    expect(requests.some(url => url.searchParams.get('fields')?.includes('shared,ownedByMe,driveId'))).toBe(true)
    expect(requests.some(url => url.searchParams.has('alt'))).toBe(false)

    changes = [{ removed: false, fileId: meta().id, file: { ...meta(), shared: false, ownedByMe: true } }]
    await act(async () => { expect(await result.current.refreshEntries()).toBe(false) })
    expect(result.current.sharedEntryId).toBeNull()
    expect((await result.current.getContent(date))?.entry.content).toBe('hello')
    loaded.meta.shared = false
    loaded.meta.ownedByMe = false
    await act(async () => { await result.current.refreshSocketEntries(date) })
    expect(result.current.sharedEntryId).toBe(meta().id)
  })

  it('persists sharing metadata to IndexedDB even when content is not in memory', async () => {
    const oldDates = Array.from({ length: 17 }, (_, i) => `2026-04-${String(i + 1).padStart(2, '0')}`)
    const target = oldDates[0]
    for (const d of oldDates) {
      await putCached({ owner: email, date: d, meta: meta(d), content: entry(d).entry, snippet: 'hello' })
    }
    files = oldDates.map(d => meta(d))

    const { result } = renderHook((day: string) => useDiary('signedIn', email, vi.fn(), undefined, day), { initialProps: oldDates[16] })
    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))

    // Sharing changed via refreshEntries for an LRU-evicted entry without in-memory content
    changes = [{ removed: false, fileId: meta(target).id, file: { ...meta(target), shared: true, ownedByMe: true } }]
    await act(async () => { expect(await result.current.refreshEntries()).toBe(false) })
    await waitFor(async () => {
      const stored = (await getAllCached()).find(e => e.date === target)
      expect(stored?.meta.shared).toBe(true)
      expect(stored?.content?.content).toBe('hello')
    })

    // Sharing cleared via checkEntryFreshness without evicting IDB content
    fetchMock.mockImplementation(async (url: string | URL | Request) => {
      const u = new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url, window.location.origin)
      if (u.pathname.endsWith('/api/drive/folders')) return json({ folderId: 'folder-1' })
      if (u.pathname.includes(`/drive/v3/files/${meta(target).id}`)) return json({ ...meta(target), shared: false, ownedByMe: true })
      return json({ files })
    })
    await act(async () => { expect(await result.current.checkEntryFreshness(target, '1')).toBe(false) })
    await waitFor(async () => {
      const stored = (await getAllCached()).find(e => e.date === target)
      expect(stored?.meta.shared).toBe(false)
      expect(stored?.content?.content).toBe('hello')
    })
  })

  it.each([true, undefined])('keeps manual drafts local across startup and reconnect (recoveryOnly=%s)', async recoveryOnly => {
    const manual = { owner: email, date, content: 'not submitted', baseFileId: null,
      baseVersion: null, baseContent: null, savedAt: Date.now(), recoveryOnly }
    const other = '2026-05-02'
    await putDraft(manual)
    write.mockResolvedValue(json(meta(other)))
    const { result } = renderHook(() => useDiary('signedIn', email, vi.fn(), vi.fn(), '2026-05-03'))
    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
    await waitFor(() => expect(result.current.localDraftDates).toEqual([date]))
    await putDraft({ ...manual, date: other, content: 'submitted', recoveryOnly: false })
    act(() => { window.dispatchEvent(new Event('online')) })
    await waitFor(async () => expect(await getAllDrafts(email)).toEqual([manual]))
    expect(write).toHaveBeenCalledExactlyOnceWith(other, expect.anything())
  })

  it('shares today’s read with the editor and makes it available before the list finishes', async () => {
    const today = todayYmd()
    const list = deferred<Response>()
    const reading = deferred<Response>()
    const originalFetch = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation((input, init) => {
      const url = new URL(String(input), window.location.origin)
      if (url.origin === 'https://www.googleapis.com' && url.pathname === '/drive/v3/files' && !(url.searchParams.get('q') ?? '').includes("name='diary-")) {
        return list.promise
      }
      return originalFetch(input, init)
    })
    read.mockReturnValue(reading.promise)
    const { result } = renderHook(() => useDiary('signedIn', email, vi.fn()))
    await waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith(today))
    let opened!: Promise<LoadedDiaryEntry | null>
    act(() => { opened = result.current.getContent(today) })
    await act(async () => {
      reading.resolve(json(entry(today)))
      expect(await opened).toEqual(entry(today))
    })
    expect(result.current.freshListLoaded).toBe(false)
    expect(await result.current.getContent(today)).toEqual(entry(today))
    expect(read).toHaveBeenCalledTimes(1)
    await act(async () => { list.resolve(json({ files: [meta(today)] })) })
    await waitFor(() => expect(result.current.freshListLoaded).toBe(true))
    expect(await result.current.getContent(today)).toEqual(entry(today))
  })

  it('does not delete a newer checkpoint with the same text after an older save finishes', async () => {
    const { result } = await start()
    const response = deferred<Response>()
    write.mockReturnValueOnce(response.promise)
    let pending!: Promise<LoadedDiaryEntry>
    act(() => { pending = result.current.save(date, 'same text', null) })
    await waitFor(() => expect(write).toHaveBeenCalledOnce())
    const previous = (await getAllDrafts(email))[0]
    await putDraft({ ...previous, savedAt: previous.savedAt + 1, baseVersion: 'newer-base' })
    await act(async () => { response.resolve(json(meta())); await pending })
    expect(await getAllDrafts(email)).toMatchObject([{ content: 'same text', baseVersion: 'newer-base' }])
  })

  it('keeps a newer checkpoint while a clean merge saves against the reviewed version', async () => {
    const { result } = await start([meta()])
    const response = deferred<Response>()
    write.mockResolvedValueOnce(json({ conflict: entry(date, '2', 'A\nremote') }, 409)).mockReturnValueOnce(response.promise)
    let pending!: Promise<LoadedDiaryEntry>
    act(() => { pending = result.current.save(date, 'A\nlocal', '1', false, 'A', { mergeOnConflict: true }) })
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2))
    expect(write).toHaveBeenLastCalledWith(date, expect.objectContaining({ fileId: meta().id, baseVersion: '2', force: false }))
    expect(await conflictBackups(email).get(date)).toMatchObject({ local: 'A\nlocal', remote: 'A\nremote' })
    const previous = (await getAllDrafts(email))[0]
    await putDraft({ ...previous, savedAt: previous.savedAt + 1, content: 'A\nlocal\nlater' })
    await act(async () => {
      response.resolve(json(meta(date, '3')))
      expect(await pending).toEqual(entry(date, '3', 'A\nremote\nlocal'))
    })
    expect(await getAllDrafts(email)).toMatchObject([{ content: 'A\nlocal\nlater' }])
  })

  it('keeps the original draft for review if the remote changes again during a merge', async () => {
    const { result } = await start([meta()])
    const latest = entry(date, '3', 'A\nremote\nnew remote edit')
    write.mockResolvedValueOnce(json({ conflict: entry(date, '2', 'A\nremote') }, 409))
    write.mockResolvedValueOnce(json({ conflict: latest }, 409))
    await act(async () => {
      await expect(result.current.save(date, 'A\nlocal', '1', false, 'A', { mergeOnConflict: true })).rejects.toMatchObject({ remote: latest })
    })
    expect(write).toHaveBeenCalledTimes(2)
    expect(await getAllDrafts(email)).toMatchObject([{ content: 'A\nlocal', baseVersion: '1', conflicted: true }])
  })

  it.each([
    { local: 'Walk\nBreakfast\nShopping\nDinner', remote: 'Walk\nShopping\nDinner\nBreakfast' },
    { local: 'Walk\nShopping\nDinner', remote: 'Walk\nShopping\nDinner\nBreakfast' },
    { local: 'Walk\nShopping\nDinner\nBreakfast', remote: 'Walk\nShopping\nDinner' },
    { local: 'Breakfast\nWalk\nShopping\nDinner\nWater', remote: 'Breakfast\nWalk\nShopping\nDinner\nWalk\nWater' },
  ])('preserves the draft without retrying an ambiguous merge (%j)', async ({ local, remote: remoteContent }) => {
    const { result } = await start([meta()])
    const base = 'Breakfast\nWalk\nShopping\nDinner'
    const remote = entry(date, '2', remoteContent)
    write.mockResolvedValueOnce(json({ conflict: remote }, 409))
    await act(async () => {
      await expect(result.current.save(date, local, '1', false, base, { mergeOnConflict: true })).rejects.toMatchObject({ remote })
    })
    expect(write).toHaveBeenCalledOnce()
    expect(await getAllDrafts(email)).toMatchObject([{ content: local, baseContent: base, baseVersion: '1', conflicted: true }])
  })

  it('keeps the original file ID when a socket refresh finds a replacement with the same version', async () => {
    const original = entry(date, '1', 'A')
    read.mockImplementation(async day => day === date ? json(original) : json(null, 404))
    const { result } = await start([original.meta])
    const base = (await result.current.getContent(date))!
    const replacement = { ...entry(date, '1', 'A\nremote'), meta: { ...meta(), id: 'file-replacement' } }
    read.mockResolvedValueOnce(json(replacement))
    await act(async () => { await result.current.refreshSocketEntries(date) })

    write.mockResolvedValueOnce(json({ conflict: replacement }, 409))
    await act(async () => {
      await expect(result.current.save(date, 'A\nlocal', base.meta.version!, false, base.entry.content, {
        baseFileId: base.meta.id, mergeOnConflict: true,
      })).rejects.toMatchObject({ remote: replacement })
    })
    expect(write).toHaveBeenCalledExactlyOnceWith(date, expect.objectContaining({ fileId: original.meta.id, baseVersion: '1' }))
    expect(await getAllDrafts(email)).toMatchObject([{ baseFileId: original.meta.id, content: 'A\nlocal', conflicted: true }])
  })

  it.each([false, true])('replays a legacy draft only if its base text is confirmed (%s)', async baseMatches => {
    localStorage.setItem('linger_autosave', 'true')
    const remote = entry(date, '1', baseMatches ? 'A' : 'Replacement')
    read.mockImplementation(async day => day === date ? json(remote) : json(null, 404))
    const { onExpired } = await start([remote.meta])
    await putDraft({ owner: email, date, content: 'A\nlocal', baseVersion: '1', baseContent: 'A', savedAt: Date.now() })
    write.mockResolvedValueOnce(json(meta(date, '2')))
    act(() => { window.dispatchEvent(new Event('online')) })
    if (baseMatches) {
      await waitFor(async () => expect(await getAllDrafts(email)).toEqual([]))
      expect(write).toHaveBeenCalledExactlyOnceWith(date, expect.objectContaining({ fileId: remote.meta.id, baseVersion: '1' }))
    } else {
      await waitFor(async () => expect(await getAllDrafts(email)).toMatchObject([{ content: 'A\nlocal', conflicted: true }]))
      expect(write).not.toHaveBeenCalled()
    }
    expect(onExpired).not.toHaveBeenCalled()
  })

  it('retains calendar counts when old entries leave the in-memory cache', async () => {
    const { result } = await start()
    for (let day = 1; day <= 18; day++) {
      const key = `2026-05-${String(day).padStart(2, '0')}`
      write.mockResolvedValueOnce(json(meta(key)))
      await act(async () => { await result.current.save(key, '春'.repeat(day), null) })
    }
    expect(result.current.entryLengths.size).toBe(18)
    expect(result.current.entryLengths.get(date)).toBe(1)
    expect(result.current.entryLengths.get('2026-05-18')).toBe(18)
  })

  it('first save prepares without a fileId and persists the returned entry', async () => {
    const { result } = await start()
    write.mockResolvedValue(json(meta()))
    await act(async () => {
      expect(await result.current.save(date, 'hello', null)).toEqual(entry())
    })
    expect(result.current.entryLengths.get(date)).toBe(5)
    expect(write).toHaveBeenCalledExactlyOnceWith(date, { bytes: 5, baseVersion: null, force: false })
    expect(await getAllCached()).toEqual([expect.objectContaining({ owner: email, date, meta: meta(), content: entry().entry })])
  })

  it.each([
    ['1', '2', undefined],
    ['5', '6', undefined],
    ['2', '4', 'draft'],
  ])('saves over cached version %s as version %s with a single upload', async (baseVersion, nextVersion, baseContent) => {
    const { result } = await start()
    write.mockResolvedValueOnce(json(meta(date, baseVersion)))
    await act(async () => { await result.current.save(date, 'draft', null) })
    fetchMock.mockClear()
    write.mockClear()
    write.mockResolvedValueOnce(json(meta(date, nextVersion)))
    await act(async () => {
      expect((await result.current.save(date, 'draft with more', baseVersion, false, baseContent)).meta.version).toBe(nextVersion)
    })
    expect(write).toHaveBeenCalledExactlyOnceWith(date, {
      bytes: 15, fileId: meta().id, baseVersion, force: false,
    })
  })

  it.each(['listed', 'saved'])('surfaces remote conflicts with a %s cached entry and preserves the draft', async cachedBy => {
    const { result } = await start(cachedBy === 'listed' ? [meta()] : [])
    if (cachedBy === 'saved') {
      write.mockResolvedValueOnce(json(meta()))
      await act(async () => { await result.current.save(date, 'original', null) })
    }
    write.mockClear()
    fetchMock.mockClear()
    const remote = entry(date, '2', 'remote changed text')
    write.mockResolvedValueOnce(json({ conflict: remote }, 409))
    await act(async () => {
      await expect(result.current.save(date, 'my local edits', '1')).rejects.toMatchObject({
        name: EntryConflictError.name, remote,
      })
    })
    expect((await getAllDrafts(email))[0]).toMatchObject({ date, content: 'my local edits' })
  })

  it('bypasses cached content for forceNetwork and caches the refreshed entry', async () => {
    const { result } = await start([meta()])
    read.mockResolvedValueOnce(json(entry()))
    await act(async () => { await result.current.getContent(date) })
    fetchMock.mockClear()
    read.mockResolvedValueOnce(json(entry(date, '2', 'fresh text')))
    await act(async () => {
      expect(await result.current.getContent(date, { forceNetwork: true })).toEqual(entry(date, '2', 'fresh text'))
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][0]).toContain(`https://www.googleapis.com/drive/v3/files/${meta().id}?fields=`)
    fetchMock.mockClear()
    await act(async () => {
      expect((await result.current.getContent(date))?.entry.content).toBe('fresh text')
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect((await getAllCached())[0].content?.content).toBe('fresh text')
  })

  it.each(['original', 'replacement'] as const)('finds a replacement after the list refresh returns %s metadata', async listed => {
    const original = entry()
    const replacement = { ...entry(date, '1', 'replacement text'), meta: { ...meta(), id: 'file-replacement' } }
    read.mockImplementation(async day => day === date ? json(original) : json(null, 404))
    const { result } = await start([original.meta])
    const hintedLookup = deferred<Response>()
    read.mockReturnValueOnce(hintedLookup.promise)
    let reading!: ReturnType<typeof result.current.getContent>
    act(() => { reading = result.current.getContent(date, { forceNetwork: true }) })
    await waitFor(() => expect(read).toHaveBeenCalledOnce())

    files = [listed === 'original' ? original.meta : replacement.meta]
    await act(async () => { await result.current.refreshSocketEntries() })
    read.mockResolvedValueOnce(json(replacement))
    await act(async () => {
      hintedLookup.resolve(json(null, 404))
      expect(await reading).toEqual(replacement)
    })
    expect(fetchMock.mock.calls.some(([url]) => (
      String(url).startsWith('https://www.googleapis.com/drive/v3/files?q=')
      && decodeURIComponent(String(url)).includes(`name='diary-${date}.txt'`)
    ))).toBe(true)
    expect(await result.current.getContent(date)).toEqual(replacement)
  })

  it.each(['older', 'missing'] as const)('keeps a completed save when an earlier read returns %s content', async response => {
    const { result } = await start()
    write.mockResolvedValueOnce(json(meta()))
    await act(async () => { await result.current.save(date, 'original text', null) })
    const delayed = deferred<Response>()
    read.mockReturnValueOnce(delayed.promise)
    let reading!: ReturnType<typeof result.current.getContent>
    act(() => { reading = result.current.getContent(date, { forceNetwork: true }) })
    await waitFor(() => expect(read).toHaveBeenCalledOnce())

    write.mockResolvedValueOnce(json(meta(date, '2')))
    await act(async () => { await result.current.save(date, 'newly saved text', '1') })
    await act(async () => {
      delayed.resolve(response === 'older' ? json(entry(date, '1', 'original text')) : json(null, 404))
      expect(await reading).toEqual(entry(date, '2', 'newly saved text'))
    })
    expect(await result.current.getContent(date)).toEqual(entry(date, '2', 'newly saved text'))
    expect(await getAllCached()).toEqual([expect.objectContaining({
      meta: meta(date, '2'), content: entry(date, '2', 'newly saved text').entry,
    })])
  })

  it('does not recreate a deleted entry when an older read finishes', async () => {
    const { result } = await start()
    write.mockResolvedValueOnce(json(meta()))
    await act(async () => { await result.current.save(date, 'original text', null) })
    const delayed = deferred<Response>()
    read.mockReturnValueOnce(delayed.promise)
    let reading!: ReturnType<typeof result.current.getContent>
    act(() => { reading = result.current.getContent(date, { forceNetwork: true }) })
    await waitFor(() => expect(read).toHaveBeenCalledOnce())
    read.mockResolvedValueOnce(json(entry()))
    await act(async () => { await result.current.remove(date) })
    await act(async () => {
      delayed.resolve(json(entry()))
      expect(await reading).toBeNull()
    })
    expect(result.current.dates).not.toContain(date)
    expect(await getAllCached()).toEqual([])
  })

  it('notifies onExpired and rethrows TokenExpiredError on a read returning 401', async () => {
    const { result, onExpired } = await start()
    read.mockResolvedValueOnce(json({}, 401))
    await act(async () => { await expect(result.current.getContent(date)).rejects.toBeInstanceOf(TokenExpiredError) })
    expect(onExpired).toHaveBeenCalledOnce()
  })

  it('preserves the draft base while retrying a pending save after session expiry', async () => {
    const { result, onExpired } = await start([meta()])
    write.mockResolvedValueOnce(json({}, 401))
    await act(async () => {
      await expect(result.current.save(date, 'pending content', '1', false, 'saved base')).rejects.toBeInstanceOf(TokenExpiredError)
    })
    expect(onExpired).toHaveBeenCalledOnce()
    expect(await getAllDrafts(email)).toMatchObject([{ baseContent: 'saved base', baseFileId: meta().id }])
    read.mockResolvedValueOnce(json({ ...entry(date, '1', 'replacement'), meta: { ...meta(), id: 'file-replacement' } }))
    await act(async () => { await result.current.refreshSocketEntries(date) })
    write.mockResolvedValueOnce(json(meta(date, '2')))
    await act(async () => {
      expect((await result.current.retryPendingSave())?.meta.version).toBe('2')
    })
    expect(write).toHaveBeenCalledTimes(2)
    expect(write.mock.calls[1]).toEqual([date, {
      bytes: 15, fileId: meta().id, baseVersion: '1', force: false,
    }])
    expect(await getAllDrafts(email)).toEqual([])
  })

  it.each(['search', 'export', 'import'] as const)('%s bounds concurrent requests and completes the whole batch', async operation => {
    const days = Array.from({ length: 7 }, (_, i) => `2026-05-0${i + 1}`)
    const { result } = await start(operation === 'export' ? days.map(day => meta(day)) : [])
    files = days.map(day => meta(day))
    const limit = operation === 'search' ? 5 : 4
    const gates = days.map(() => deferred<Response>())
    let active = 0
    let peak = 0
    let started = 0
    const respond = async () => {
      const gate = gates.at(started++)!
      peak = Math.max(peak, ++active)
      try { return await gate.promise } finally { active-- }
    }
    read.mockImplementation(respond)
    write.mockImplementation(respond)
    const progress = vi.fn()
    const entries = days.map(day => ({ date: day, content: `needle ${day}` }))
    let task!: Promise<unknown>
    act(() => {
      task = operation === 'search' ? result.current.search('needle')
        : operation === 'export' ? result.current.exportAll(days, progress)
          : result.current.importAll(entries, progress)
    })
    await waitFor(() => expect(started).toBe(limit))
    expect(active).toBe(limit)
    // Complete requests in reverse order; output order must remain stable.
    for (let i = 0; i < days.length; i++) {
      const index = i < limit ? limit - 1 - i : i
      await waitFor(() => expect(started).toBeGreaterThan(index))
      await act(async () => {
        const day = operation === 'import' ? write.mock.calls.at(index)![0] : read.mock.calls.at(index)![0]
        gates.at(index)!.resolve(json(operation === 'import' ? meta(day) : entry(day, '1', `needle ${day}`)))
      })
      if (i === 0) await waitFor(() => expect(started).toBe(limit + 1))
    }
    let output: unknown
    await act(async () => { output = await task })
    expect(peak).toBe(limit)
    expect(active).toBe(0)
    expect(started).toBe(days.length)
    if (operation === 'search') {
      expect(output).toEqual({
        results: [...days].reverse().map(day => ({ date: day, snippet: `needle ${day}` })),
        unindexedCount: 0, totalCount: days.length,
      })
    } else {
      expect(progress.mock.calls).toEqual(days.map((_, i) => [i + 1, days.length]))
      if (operation === 'export') expect(output).toEqual({ entries, missing: [], failed: [] })
      else expect(output).toEqual({ imported: expect.arrayContaining(days), skipped: [], failed: [] })
    }
  })

  it('exports bare body text without adding frontmatter', async () => {
    const { result } = await start([meta()])
    read.mockResolvedValueOnce(json(entry(date, '1', 'hello world')))
    await act(async () => {
      expect(await result.current.exportAll([date])).toEqual({ entries: [{ date, content: 'hello world' }], missing: [], failed: [] })
    })
    // Previously loaded entries remain exportable when Drive is unreachable.
    fetchMock.mockClear()
    await act(async () => {
      expect((await result.current.exportAll([date])).entries).toEqual([{ date, content: 'hello world' }])
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports missing and failed export dates separately and can retry only those dates', async () => {
    const missingDate = '2026-05-02'
    const failedDate = '2026-05-03'
    const { result } = await start([meta()])
    read.mockImplementation(async day => {
      if (day === date) return json(entry(date, '1', ''))
      if (day === missingDate) return json(null, 404)
      return json({ error: 'temporary failure' }, 503)
    })
    let first!: Awaited<ReturnType<typeof result.current.exportAll>>
    await act(async () => { first = await result.current.exportAll([date, missingDate, failedDate]) })
    expect(first.entries).toEqual([{ date, content: '' }])
    expect(first.missing).toEqual([missingDate])
    expect(first.failed.map(item => item.date)).toEqual([failedDate])

    read.mockResolvedValueOnce(json(entry(missingDate, '1', 'recovered missing')))
    read.mockResolvedValueOnce(json(entry(failedDate, '1', 'recovered failure')))
    let retried!: Awaited<ReturnType<typeof result.current.exportAll>>
    await act(async () => { retried = await result.current.exportAll([...first.missing, ...first.failed.map(item => item.date)]) })
    expect(read.mock.calls.map(([day]) => day).slice(-2)).toEqual([missingDate, failedDate])
    expect(retried).toEqual({
      entries: [
        { date: missingDate, content: 'recovered missing' },
        { date: failedDate, content: 'recovered failure' },
      ],
      missing: [], failed: [],
    })
  })

  it('imports only missing dates without sending writes for existing dates', async () => {
    const { result } = await start([meta(), meta('2026-05-02')])
    write.mockResolvedValueOnce(json(meta('2026-05-03')))
    await act(async () => {
      expect(await result.current.importAll([date, '2026-05-02', '2026-05-03'].map(day => ({ date: day, content: day })))).toEqual({
        imported: ['2026-05-03'], skipped: [date, '2026-05-02'], failed: [],
      })
    })
    expect(write).toHaveBeenCalledOnce()
    expect(write.mock.calls[0][0]).toBe('2026-05-03')
  })

  it('treats an import conflict as skipped', async () => {
    const { result } = await start()
    write.mockResolvedValueOnce(json({ conflict: null }, 409))
    await act(async () => {
      expect(await result.current.importAll([{ date, content: 'raced entry' }])).toEqual({ imported: [], skipped: [date], failed: [] })
    })
  })

  it('collects per-entry import failures while importing the rest', async () => {
    const { result } = await start()
    write.mockImplementation(async day => day === date ? json(meta()) : json('bad request', 400))
    await act(async () => {
      expect(await result.current.importAll([date, '2026-05-02'].map(day => ({ date: day, content: 'text' })))).toEqual({
        imported: [date], skipped: [], failed: ['2026-05-02'],
      })
    })
  })

  it('propagates token expiry during import and notifies the app', async () => {
    const { result, onExpired } = await start()
    write.mockResolvedValueOnce(json({}, 401))
    await act(async () => {
      await expect(result.current.importAll([{ date, content: 'entry' }])).rejects.toBeInstanceOf(TokenExpiredError)
    })
    expect(onExpired).toHaveBeenCalledOnce()
  })

  it('merges new Changes API entries into memory and IDB without remounting', async () => {
    const { result } = await start([meta()])
    changes = ['2026-05-03', '2026-05-02'].map(day => ({ fileId: meta(day).id, removed: false, file: meta(day) }))
    await act(async () => { await result.current.refreshEntries() })
    expect(result.current.dates).toEqual(['2026-05-03', '2026-05-02', date])
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0][0]).toContain('https://www.googleapis.com/drive/v3/changes?pageToken=tok-start')
    await waitFor(async () => expect((await getAllCached()).map(cached => cached.date).sort()).toEqual([date, '2026-05-02', '2026-05-03']))
  })

  it('preserves entries when the Changes API returns no changes', async () => {
    const { result } = await start([meta()])
    await act(async () => { await result.current.refreshEntries() })
    expect(result.current.dates).toEqual([date])
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0][0]).toContain('https://www.googleapis.com/drive/v3/changes?pageToken=tok-start')
  })

  it('applies socket updates and deletions without consuming the shared cursor', async () => {
    const { result } = await start()
    read.mockResolvedValueOnce(json(entry(date, '2')))
    await act(async () => { await result.current.refreshSocketEntries(date) })
    expect(result.current.dates).toEqual([date])
    expect(fetchMock.mock.calls[0]).toEqual([
      '/api/drive/upload',
      expect.objectContaining({ body: expect.stringContaining('hint') }),
    ])
    expect(fetchMock.mock.calls[1][0]).toContain('https://www.googleapis.com/drive/v3/files?q=')
    await waitFor(async () => expect((await getAllCached())[0]?.meta.version).toBe('2'))

    await act(async () => { await result.current.refreshSocketEntries(date) })
    expect(result.current.dates).toEqual([])
    await waitFor(async () => expect(await getAllCached()).toEqual([]))
  })

  it('reconciles missed notifications with a snapshot that leaves the shared cursor alone', async () => {
    const { result } = await start([meta()])
    files = [meta('2026-05-02')]
    await act(async () => { await result.current.refreshSocketEntries() })
    expect(result.current.dates).toEqual(['2026-05-02'])
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0][0]).toContain('https://www.googleapis.com/drive/v3/files?q=')
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/changes/'))).toBe(false)
  })

  it('rebuilds the stored list from the selected folder after a folder change', async () => {
    const { result } = await start([meta()])
    const newDate = '2026-05-03'
    files = [meta(newDate)]
    await act(async () => { await result.current.refreshSocketEntries(undefined, true) })

    expect(result.current.dates).toEqual([newDate])
    expect((await getAllCached()).map(entry => entry.date)).toEqual([newDate])
    const urls = fetchMock.mock.calls.map(([url]) => String(url))
    expect(urls).toContain('/api/drive/folders?current=1')
    expect(urls.some(u => u.includes('https://www.googleapis.com/drive/v3/files/folder-1?fields='))).toBe(true)
    expect(urls.some(u => u.includes('https://www.googleapis.com/drive/v3/files?q='))).toBe(true)
  })

  it.each(['same', 'updated', 'removed'] as const)('reconciles %s cached content and reports evictions', async kind => {
    const { result, onEvicted } = await start([meta(), meta('2026-05-02')])
    await waitFor(async () => expect((await getAllCached()).map(cached => cached.date).sort()).toEqual([date, '2026-05-02']))
    read.mockResolvedValueOnce(json(entry()))
    await act(async () => { await result.current.getContent(date) })
    changes = [{
      fileId: meta().id, removed: kind === 'removed',
      ...(kind === 'removed' ? {} : { file: meta(date, kind === 'updated' ? '2' : '1') }),
    }]
    await act(async () => { await result.current.refreshEntries() })
    expect(result.current.entryLengths.get(date)).toBe(kind === 'same' ? 5 : undefined)
    if (kind === 'same') expect(onEvicted).not.toHaveBeenCalled()
    else expect(onEvicted).toHaveBeenCalledExactlyOnceWith([date])
    if (kind === 'removed') {
      expect(result.current.dates).toEqual(['2026-05-02'])
      await waitFor(async () => expect((await getAllCached()).map(cached => cached.date)).toEqual(['2026-05-02']))
    } else {
      read.mockClear()
      read.mockResolvedValueOnce(json(entry(date, '2', 'updated')))
      await act(async () => {
        expect((await result.current.getContent(date))?.entry.content).toBe(kind === 'updated' ? 'updated' : 'hello')
      })
      expect(read).toHaveBeenCalledTimes(kind === 'updated' ? 1 : 0)
    }
  })

  it('tracks savingCount and waits for an active save before getContent reads cache', async () => {
    const { result } = await start([meta(date, '1')])
    read.mockResolvedValueOnce(json(entry(date, '1', 'initial')))
    await act(async () => { await result.current.getContent(date) })
    expect(result.current.savingCount).toBe(0)

    const gate = deferred<Response>()
    write.mockReturnValueOnce(gate.promise)

    let savePromise!: Promise<LoadedDiaryEntry>
    act(() => {
      savePromise = result.current.save(date, 'updated in background', '1')
    })
    await waitFor(() => expect(result.current.savingCount).toBe(1))

    let resolvedContent: LoadedDiaryEntry | null | undefined
    const getPromise = result.current.getContent(date).then(v => { resolvedContent = v; return v })
    // Give microtasks a chance to run; getContent should still be waiting on save.
    await Promise.resolve()
    await Promise.resolve()
    expect(resolvedContent).toBeUndefined()

    await act(async () => {
      gate.resolve(json(meta(date, '2')))
      await savePromise
      await getPromise
    })

    expect(result.current.savingCount).toBe(0)
    expect(resolvedContent?.entry.content).toBe('updated in background')
    expect(resolvedContent?.meta.version).toBe('2')
  })

  it('does not reset savingCount in retryPendingSave while another save is in flight', async () => {
    const otherDate = '2026-05-02'
    const { result } = await start([meta(date, '1'), meta(otherDate, '1')])

    write.mockResolvedValueOnce(json({}, 401))
    await act(async () => {
      await expect(result.current.save(date, 'pending content', '1', false, 'hello')).rejects.toBeInstanceOf(TokenExpiredError)
    })
    expect(result.current.pendingSaveDate).toBe(date)
    expect(result.current.savingCount).toBe(0)

    const otherGate = deferred<Response>()
    const retryGate = deferred<Response>()
    write.mockReturnValueOnce(otherGate.promise).mockReturnValueOnce(retryGate.promise)

    let otherPromise!: Promise<LoadedDiaryEntry>
    act(() => {
      otherPromise = result.current.save(otherDate, 'other edit', '1')
    })
    await waitFor(() => expect(result.current.savingCount).toBe(1))
    await waitFor(() => expect(write).toHaveBeenCalledWith(otherDate, expect.anything()))

    let retryPromise!: Promise<LoadedDiaryEntry | null>
    act(() => {
      retryPromise = result.current.retryPendingSave()
    })
    await waitFor(() => expect(result.current.savingCount).toBe(2))

    await act(async () => {
      otherGate.resolve(json(meta(otherDate, '2')))
      await otherPromise
    })
    expect(result.current.savingCount).toBe(1)

    await act(async () => {
      retryGate.resolve(json(meta(date, '2')))
      await retryPromise
    })
    expect(result.current.savingCount).toBe(0)
  })

  it('tracks a per-tab changes cursor and reports whether changes were applied', async () => {
    const { result } = await start([meta()])
    let changed!: boolean
    await act(async () => { changed = await result.current.refreshEntries() })
    expect(changed).toBe(false)
    expect(fetchMock.mock.calls[0][0]).toContain('https://www.googleapis.com/drive/v3/changes?pageToken=tok-start')

    changes = [{ fileId: meta('2026-05-02').id, removed: false, file: meta('2026-05-02') }]
    await act(async () => { changed = await result.current.refreshEntries() })
    expect(changed).toBe(true)
    expect(fetchMock.mock.calls[1][0]).toContain('https://www.googleapis.com/drive/v3/changes?pageToken=tok-2')
  })

  it('performs a full entry list refresh when changes reports a reset token', async () => {
    const { result } = await start([meta()])
    const baseImpl = fetchMock.getMockImplementation()!
    let startTokenCount = 0
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input), window.location.origin)
      if (url.origin === 'https://www.googleapis.com' && url.pathname === '/drive/v3/changes') {
        return json({ error: 'Invalid pageToken' }, 400)
      }
      if (url.origin === 'https://www.googleapis.com' && url.pathname === '/drive/v3/changes/startPageToken') {
        startTokenCount += 1
        return json({ startPageToken: startTokenCount === 1 ? 'tok-reset' : 'tok-listed' })
      }
      if (url.origin === 'https://www.googleapis.com' && url.pathname === '/drive/v3/files') {
        return json({ files: [meta(), meta('2026-05-03')] })
      }
      return baseImpl(input, init)
    })

    let changed!: boolean
    await act(async () => { changed = await result.current.refreshEntries() })
    expect(changed).toBe(true)
    expect(result.current.dates).toContain('2026-05-03')

    fetchMock.mockImplementation(baseImpl)
    await act(async () => { await result.current.refreshEntries() })
    expect(fetchMock.mock.calls.at(-1)?.[0]).toContain('https://www.googleapis.com/drive/v3/changes?pageToken=tok-listed')
  })

  it.each([200, 503])('replays an offline revert matching a stale sibling cache (HTTP %i)', async status => {
    // A still has v1. Drive changed to v2 before B opened the same file.
    read.mockImplementation(async day => day === date ? json(entry(date, '1', 'old')) : json(null, 404))
    const a = await start([meta()])
    await act(async () => { expect((await a.result.current.getContent(date))?.entry.content).toBe('old') })
    read.mockImplementation(async day => day === date ? json(entry(date, '2', 'new')) : json(null, 404))
    const b = await start([meta(date, '2')])
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    try {
      write.mockRejectedValueOnce(new TypeError('offline'))
      await act(async () => {
        await expect(b.result.current.save(date, 'old', '2', false, 'new', {
          baseFileId: meta().id,
        })).rejects.toThrow()
      })
      b.unmount()
      expect(await getAllDrafts(email)).toMatchObject([{ content: 'old', baseVersion: '2', recoveryOnly: false }])
      write.mockClear()
      const response = deferred<Response>()
      write.mockReturnValueOnce(response.promise)
      online.mockReturnValue(true)
      act(() => { window.dispatchEvent(new Event('online')) })
      await waitFor(() => expect(write).toHaveBeenCalledWith(date, expect.objectContaining({
        baseVersion: '2', fileId: meta().id, force: false,
      })))
      expect(await getAllDrafts(email)).toMatchObject([{ content: 'old', baseVersion: '2' }])
      await act(async () => { response.resolve(json(meta(date, '3'), status)) })
      await waitFor(() => expect(a.result.current.savingCount).toBe(0))
      const remaining = await getAllDrafts(email)
      if (status === 200) expect(remaining).toEqual([])
      else expect(remaining).toMatchObject([{ content: 'old', baseVersion: '2', recoveryOnly: false }])
    } finally {
      online.mockRestore()
    }
  })

  it('skips replaying drafts for dates actively edited in a sibling tab', async () => {
    const otherDate = '2026-05-02'
    const remoteMeta = meta(otherDate, '1')
    read.mockImplementation(async day => day === otherDate ? json(entry(otherDate, '1', 'base')) : json(null, 404))
    await start([remoteMeta])
    await putDraft({ owner: email, date: otherDate, content: 'tab edit', baseFileId: remoteMeta.id, baseVersion: '1', baseContent: 'base', savedAt: Date.now(), recoveryOnly: false })

    const lockedDates = new Set([otherDate])
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (name: string, optsOrCb: LockOptions | ((lock: Lock | null) => Promise<unknown>), maybeCb?: (lock: Lock | null) => Promise<unknown>) => {
          const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!
          const opts = typeof optsOrCb === 'function' ? {} : optsOrCb
          if (opts.ifAvailable && name === `linger-editing:${email}:${otherDate}` && lockedDates.has(otherDate)) {
            return cb(null)
          }
          return cb({ name, mode: 'exclusive' } as Lock)
        },
      },
    })

    act(() => { window.dispatchEvent(new Event('online')) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
    expect(write).not.toHaveBeenCalled()
    expect(await getAllDrafts(email)).toMatchObject([{ date: otherDate, content: 'tab edit' }])

    lockedDates.clear()
    write.mockResolvedValueOnce(json(meta(otherDate, '2')))
    act(() => { window.dispatchEvent(new Event('online')) })
    await waitFor(async () => expect(await getAllDrafts(email)).toEqual([]))
    expect(write).toHaveBeenCalledOnce()
  })

  it('keeps the draft conflicted when overwrite save with preserveConflict hits a new conflict', async () => {
    const { result } = await start([meta()])
    const newer = entry(date, '3', 'newer remote')
    write.mockResolvedValueOnce(json({ conflict: newer }, 409))
    await act(async () => {
      await expect(result.current.save(date, 'overwrite text', '2', false, 'old remote', {
        baseFileId: meta().id, preserveConflict: true,
      })).rejects.toMatchObject({ remote: newer })
    })
    expect(await getAllDrafts(email)).toMatchObject([{ content: 'overwrite text', conflicted: true }])
  })

  it('preserves an existing local draft untouched when a save with skipDraftCheckpoint hits a conflict', async () => {
    const { result } = await start([meta()])
    await putDraft({
      owner: email,
      date,
      content: 'user local draft',
      baseFileId: meta().id,
      baseVersion: '1',
      baseContent: 'v1',
      savedAt: 500,
      recoveryOnly: true,
    })
    const newer = entry(date, '2', 'newer remote')
    write.mockResolvedValueOnce(json({ conflict: newer }, 409))
    await act(async () => {
      await expect(result.current.save(date, 'old revision', '1', false, 'v1', {
        baseFileId: meta().id, skipDraftCheckpoint: true,
      })).rejects.toMatchObject({ remote: newer })
    })
    expect(await getAllDrafts(email)).toMatchObject([{ content: 'user local draft', recoveryOnly: true }])
  })
})
