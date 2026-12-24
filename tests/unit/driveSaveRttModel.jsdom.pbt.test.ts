import 'fake-indexeddb/auto'
import * as fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearFileIdPool,
  flushPendingFinishes,
  getEntryFileIdHint,
  prepareEntryWrite,
  saveEntry,
} from '../../src/api/diaryWrites'
import { sealVaultValue } from '../../functions/_shared/vaultCrypto'
import { clearCachedFolderId, resolveCurrentFolderId } from '../../src/api/driveEntries'
import { SaveConflictError } from '../../src/api/driveClient'
import { setActiveAccount } from '../../src/lib/accountSession'
import { diaryCrypto } from '../../src/lib/diaryCrypto'
import { WRITE_LEASE_MS, type WriteCommand } from '../../src/lib/diaryProtocol'
import { handleDiaryWriteSocketReply, registerDiaryWriteSocket } from '../../src/lib/diarySocketRpc'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'
import { clearVaultKey, getVaultInternalUserId, unlockVaultWithKey, vaultKeyHeader } from '../../src/lib/passkeyVault'
import { driveChecksum } from '../helpers/driveChecksum'
import { diaryTextArb, pbtParams } from './_helpers/pbt'

const OWNER = 'pbt-rtt@example.com'
const DATE = '2026-07-10'
const FOLDER_1 = 'folder-rtt-001'
const FOLDER_2 = 'folder-rtt-002'

interface RemoteDriveFile {
  id: string
  version: number
  content: string
  folderId: string
  trashed: boolean
}

function createRttFakeBackend(options: { directFinish?: boolean; rollover?: boolean } = {}) {
  const { directFinish = true, rollover = true } = options
  let drive: RemoteDriveFile | null = null
  let folderId = FOLDER_1
  let lock: { lease: string; until: number; pending?: string } | null = null
  let hint: string | undefined
  let epoch = 0
  let nextId = 1
  let nextUpload = 1
  let now = 1_000_000
  const uploads = new Map<string, { fileId: string; folderId: string; committed: boolean }>()

  let onBeforeAcquire: (() => void) | null = null
  let finishDelayGate: Promise<void> | null = null
  let failNextFinish = false
  let trashCurrentFolderOnce = false

  const makeMeta = async (file: RemoteDriveFile) => ({
    id: file.id,
    name: `diary-${DATE}.txt`,
    mimeType: 'text/plain',
    parents: [file.folderId],
    trashed: file.trashed,
    version: String(file.version),
    sha256Checksum: await driveChecksum(file.content),
  })

  const sealFolder = async (id: string) => {
    const userId = getVaultInternalUserId()!
    const key = vaultKeyHeader(userId)!
    return sealVaultValue(key, userId, 'diary-writer:folder', id)
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = init?.method ?? 'GET'

    if (url === '/api/drive/folders?current=1') {
      return json({ folderId })
    }
    if (url === '/api/drive/upload' && method === 'POST') {
      const cmd = JSON.parse(String(init?.body)) as WriteCommand
      if (cmd.action === 'hint') {
        const lockActive = Boolean(lock && (lock.pending || lock.until > now))
        return json({ status: 'ok', hint, ...(lockActive ? {} : { writeEpoch: epoch }) })
      }
      if (cmd.action === 'rollover') {
        onBeforeAcquire?.()
        if (lock && lock.lease === cmd.lease && !lock.pending) {
          const canApplyPrev = lock.until > now
          if (canApplyPrev) hint = cmd.hint ?? undefined
          const prevEpoch = epoch
          epoch += 1
          const lease = crypto.randomUUID()
          lock = { lease, until: now + WRITE_LEASE_MS }
          return json({
            status: 'ok',
            lease,
            hint,
            folder: await sealFolder(folderId),
            ...(directFinish ? { directFinish: true } : {}),
            ...(rollover ? { rollover: true } : {}),
            writeEpoch: prevEpoch,
          })
        }
        if (lock && lock.until > now) return json({ status: 'busy' }, 429)
        const prevEpoch = epoch
        epoch += 1
        const lease = crypto.randomUUID()
        lock = { lease, until: now + WRITE_LEASE_MS, pending: lock?.pending }
        return json({
          status: 'ok',
          lease,
          pending: lock.pending,
          hint,
          folder: await sealFolder(folderId),
          ...(directFinish ? { directFinish: true } : {}),
          ...(rollover ? { rollover: true } : {}),
          writeEpoch: prevEpoch,
        })
      }
      if (cmd.action === 'acquire') {
        onBeforeAcquire?.()
        if (lock && lock.until > now) return json({ status: 'busy' }, 429)
        const prevEpoch = epoch
        epoch += 1
        const lease = crypto.randomUUID()
        lock = { lease, until: now + WRITE_LEASE_MS, pending: lock?.pending }
        return json({
          status: 'ok',
          lease,
          pending: lock.pending,
          hint,
          folder: await sealFolder(folderId),
          ...(directFinish ? { directFinish: true } : {}),
          ...(rollover ? { rollover: true } : {}),
          writeEpoch: prevEpoch,
        })
      }
      if (cmd.action === 'inspect' || cmd.action === 'retire') return json({ status: 'stale' }, 409)
      if (!lock || lock.lease !== cmd.lease) return json({ status: 'stale' }, 409)
      if (cmd.action === 'stage') {
        if (lock.until <= now || (lock.pending && lock.pending !== cmd.pending)) {
          return json({ status: 'stale' }, 409)
        }
        lock = { ...lock, pending: cmd.pending, until: now + WRITE_LEASE_MS }
        return json({ status: 'ok' })
      }
      if (cmd.action === 'finish') {
        if (finishDelayGate) await finishDelayGate
        if (failNextFinish) {
          return json({ error: 'finish failed' }, 400)
        }
        if (!directFinish && !lock.pending) return json({ status: 'stale' }, 409)
        if (!lock.pending && lock.until <= now) return json({ status: 'stale' }, 409)
        hint = cmd.hint ?? undefined
        lock = null
        return json({ status: 'ok' })
      }
      if (cmd.action === 'release') {
        failNextFinish = false
        if (lock.pending) lock = { ...lock, until: 0 }
        else lock = null
        return json({ status: 'ok' })
      }
      return json({ status: 'stale' }, 409)
    }

    if (url.startsWith('https://www.googleapis.com/drive/v3/files/generateIds')) {
      const count = Math.max(1, Number(new URL(url).searchParams.get('count') ?? '1'))
      return json({ ids: Array.from({ length: count }, () => `file-rtt-${String(nextId++).padStart(6, '0')}`) })
    }
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files') && url.includes('uploadType=multipart')) {
      const ct = new Headers(init?.headers).get('Content-Type') ?? ''
      const boundary = /boundary=([^\s;]+)/.exec(ct)?.[1]
      const raw = String(init?.body ?? '')
      if (!boundary) return new Response(null, { status: 400 })
      const sections = raw.split(`--${boundary}`)
      const metaPart = sections[1]?.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '') ?? '{}'
      const bodyPart = sections[2]?.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '') ?? ''
      const metaObj = JSON.parse(metaPart) as { id: string; parents: string[] }
      if (drive && drive.id === metaObj.id) return new Response(null, { status: 409 })
      drive = { id: metaObj.id, version: 1, content: bodyPart, folderId: metaObj.parents[0], trashed: false }
      return json(await makeMeta(drive))
    }
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files') && url.includes('uploadType=media')) {
      const targetId = decodeURIComponent(new URL(url).pathname.slice('/upload/drive/v3/files/'.length))
      if (!drive || drive.id !== targetId) return new Response(null, { status: 404 })
      drive = { ...drive, version: drive.version + 1, content: String(init?.body ?? '') }
      return json(await makeMeta(drive))
    }
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files') && url.includes('uploadType=resumable')) {
      if (url.includes('upload_id=')) {
        const session = uploads.get(url)
        if (!session) return new Response(null, { status: 404 })
        const contentRange = new Headers(init?.headers).get('Content-Range')
        if (contentRange?.startsWith('bytes */')) {
          if (session.committed && drive && drive.id === session.fileId) {
            return json(await makeMeta(drive))
          }
          return new Response(null, { status: 404 })
        }
        const bodyText = String(init?.body ?? '')
        drive = drive && drive.id === session.fileId
          ? { ...drive, version: drive.version + 1, content: bodyText }
          : { id: session.fileId, version: 1, content: bodyText, folderId: session.folderId, trashed: false }
        session.committed = true
        return json(await makeMeta(drive))
      }
      const bodyObj = JSON.parse(String(init?.body ?? '{}')) as { id?: string; parents?: string[] }
      const sessionUrl = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=up-${nextUpload++}`
      uploads.set(sessionUrl, { fileId: bodyObj.id ?? drive?.id ?? 'unknown', folderId: bodyObj.parents?.[0] ?? folderId, committed: false })
      return new Response(null, { status: 200, headers: { Location: sessionUrl } })
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?q=')) {
      const q = decodeURIComponent(new URL(url).searchParams.get('q') ?? '')
      if (drive && !drive.trashed && q.includes(`'${drive.folderId}' in parents`)) {
        return json({ files: [await makeMeta(drive)] })
      }
      return json({ files: [] })
    }
    if (url.includes('alt=media')) {
      return new Response(drive?.content ?? '', { status: 200 })
    }
    const fileMatch = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)/.exec(url)
    if (fileMatch) {
      const targetId = decodeURIComponent(fileMatch[1])
      if (targetId === folderId) {
        if (trashCurrentFolderOnce) {
          trashCurrentFolderOnce = false
          folderId = FOLDER_2
          return json({ id: targetId, mimeType: 'application/vnd.google-apps.folder', trashed: true })
        }
        return json({ id: folderId, mimeType: 'application/vnd.google-apps.folder', trashed: false })
      }
      if (drive && drive.id === targetId && !drive.trashed) return json(await makeMeta(drive))
      return new Response(null, { status: 404 })
    }
    throw new Error(`Unhandled fetch: ${method} ${url}`)
  }

  return {
    fetchImpl,
    getDrive: () => drive,
    getLock: () => lock,
    getNow: () => now,
    advanceTime: (ms: number) => { now += ms },
    setOnBeforeAcquire: (fn: (() => void) | null) => { onBeforeAcquire = fn },
    setFinishDelayGate: (gate: Promise<void> | null) => { finishDelayGate = gate },
    setFailNextFinish: (v: boolean) => { failNextFinish = v },
    interveneFinish: (content: string) => {
      epoch += 1
      if (drive) drive = { ...drive, version: drive.version + 1, content }
    },
    interveneDirectPatchThenRelease: (content: string) => {
      epoch += 1
      if (drive) drive = { ...drive, version: drive.version + 1, content }
    },
    interveneExternalEdit: (content: string) => {
      if (drive) drive = { ...drive, version: drive.version + 1, content }
    },
    interveneExternalTrash: () => {
      if (drive) drive = { ...drive, trashed: true }
    },
    interveneSwapFolder: () => {
      epoch += 1
      folderId = FOLDER_2
    },
    interveneBumpMetadataVersion: () => {
      if (drive) drive = { ...drive, version: drive.version + 1 }
    },
    interveneConcurrentCreate: async (content: string) => {
      epoch += 1
      drive = { id: `file-rtt-${String(nextId++).padStart(6, '0')}`, version: 1, content, folderId, trashed: false }
      hint = await diaryCrypto().seal('hint:' + (await diaryCrypto().entryKey(DATE)), drive.id)
    },
    setTrashCurrentFolderOnce: (v: boolean) => { trashCurrentFolderOnce = v },
    getHint: () => hint,
    seedPendingUpload: async () => {
      const entryKey = await diaryCrypto().entryKey(DATE)
      const pending = await diaryCrypto().seal('pending:' + entryKey, {
        date: DATE,
        fileId: drive!.id,
        url: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=up-stale',
        bytes: 4,
      })
      uploads.set('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=up-stale', {
        fileId: drive!.id,
        folderId: drive!.folderId,
        committed: true,
      })
      lock = { lease: crypto.randomUUID(), until: 0, pending }
    },
  };
}

describe('DriveSaveRttModel property-based tests', () => {
  beforeEach(async () => {
    setActiveAccount(`email:${OWNER}`, false, OWNER)
    await unlockVaultWithKey('pbt-rtt-vault', new Uint8Array(32).fill(11))
    setOAuthCredentials({ accessToken: 'rtt-token', idToken: 'rtt-id', expiresAt: Date.now() + 300_000 })
    clearCachedFolderId()
    clearFileIdPool()
  })

  afterEach(async () => {
    await flushPendingFinishes()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    clearCachedFolderId()
    clearFileIdPool()
    clearOAuthCredentials()
    clearVaultKey()
    setActiveAccount(null, false, null)
  })

  it('starts cold ID generation before acquire and preserves same-version writes', async () => {
    const backend = createRttFakeBackend()
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input))
      return backend.fetchImpl(input, init)
    })
    const entry = { date: DATE, content: '同じ本文' }
    const created = await saveEntry(DATE, entry, { baseVersion: null })
    expect(calls.filter(url => url.includes('/generateIds'))).toHaveLength(1)
    expect(calls.findIndex(url => url.includes('/generateIds'))).toBeLessThan(calls.indexOf('/api/drive/upload'))
    calls.length = 0
    const saved = await saveEntry(DATE, entry, { fileId: created.id, baseVersion: created.version, baseContent: entry.content })
    expect(saved.version).not.toBe(created.version)
    expect(calls.some(url => url.includes('uploadType=media'))).toBe(true)
  })

  it('derives the entry key during a pending draft but does not fetch IDs if it fails', async () => {
    const sign = vi.spyOn(crypto.subtle, 'sign')
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await expect(saveEntry(DATE, { date: DATE, content: 'draft' }, {
      baseVersion: null,
      beforeAcquire: async () => {
        expect(sign).toHaveBeenCalled()
        expect(fetch).not.toHaveBeenCalled()
        throw new Error('checkpoint failed')
      },
    })).rejects.toThrow('checkpoint failed')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('issues no Drive requests before a failed draft checkpoint', async () => {
    const backend = createRttFakeBackend()
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input))
      return backend.fetchImpl(input, init)
    })
    await resolveCurrentFolderId()
    const created = await saveEntry(DATE, { date: DATE, content: 'old' }, { baseVersion: null })
    await getEntryFileIdHint(DATE)
    calls.length = 0
    await expect(saveEntry(DATE, { date: DATE, content: 'new' }, {
      fileId: created.id, baseVersion: created.version,
      beforeAcquire: async () => {
        expect(calls).toHaveLength(0)
        throw new Error('draft failed')
      },
    })).rejects.toThrow('draft failed')
    expect(calls).toEqual([])
    expect(backend.getDrive()?.content).toBe('old')
  })

  it.each(['old', 'mine'])('detects an external edit during checkpoint for %s', async content => {
    const backend = createRttFakeBackend()
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input))
      return backend.fetchImpl(input, init)
    })
    await resolveCurrentFolderId()
    const created = await saveEntry(DATE, { date: DATE, content: 'old' }, { baseVersion: null })
    await getEntryFileIdHint(DATE)
    calls.length = 0
    await expect(saveEntry(DATE, { date: DATE, content }, {
      fileId: created.id, baseVersion: created.version, baseContent: 'old',
      beforeAcquire: async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(calls).toHaveLength(0)
        backend.interveneExternalEdit('external')
      },
    })).rejects.toBeInstanceOf(SaveConflictError)
    expect(backend.getDrive()?.content).toBe('external')
  })

  it('overlaps acquire || GET on warm uncontended updates and always rejects stale speculative GET on any intervention', async () => {
    type Intervention = 'none' | 'writerFinish' | 'writerReleaseAfterPatch' | 'externalEdit' | 'externalTrash' | 'swapFolder'
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<Intervention>('none', 'writerFinish', 'writerReleaseAfterPatch', 'externalEdit', 'externalTrash', 'swapFolder'),
        diaryTextArb,
        diaryTextArb,
        async (intervention, initialText, nextText) => {
          fc.pre(initialText !== nextText)
          clearCachedFolderId()
          clearFileIdPool()
          const backend = createRttFakeBackend()
          const calls: Array<{ url: string; method: string; body: string }> = []
          vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({ url: String(input), method: init?.method ?? 'GET', body: String(init?.body ?? '') })
            return backend.fetchImpl(input, init)
          }))

          await resolveCurrentFolderId()
          const created = await saveEntry(DATE, { date: DATE, content: initialText }, { baseVersion: null })
          await getEntryFileIdHint(DATE)

          calls.length = 0
          if (intervention === 'externalEdit') backend.interveneExternalEdit('external-drive-edit')
          else if (intervention === 'externalTrash') backend.interveneExternalTrash()

          let intervened = false
          backend.setOnBeforeAcquire(() => {
            if (intervened) return
            intervened = true
            if (intervention === 'writerFinish') backend.interveneFinish('other-writer-edit')
            else if (intervention === 'writerReleaseAfterPatch') backend.interveneDirectPatchThenRelease('aborted-writer-edit')
            else if (intervention === 'swapFolder') backend.interveneSwapFolder()
          })

          if (intervention === 'none') {
            const updated = await saveEntry(DATE, { date: DATE, content: nextText }, {
              fileId: created.id,
              baseVersion: created.version!,
              baseContent: initialText,
            })
            expect(updated.version).toBe('2')
            expect(backend.getDrive()?.content).toBe(nextText)
            // Warm uncontended update: only 1 GET (parallel with acquire), 4 fetch calls total.
            const getCalls = calls.filter(c => c.method === 'GET' && c.url.includes(`/files/${created.id}`))
            expect(getCalls).toHaveLength(1)
            expect(calls).toHaveLength(4)
          } else {
            await expect(
              saveEntry(DATE, { date: DATE, content: nextText }, {
                fileId: created.id,
                baseVersion: created.version!,
                baseContent: initialText,
              }),
            ).rejects.toBeInstanceOf(SaveConflictError)
            // Must never overwrite intervening or external edits.
            expect(backend.getDrive()?.content).not.toBe(nextText)
            if (intervention === 'writerFinish' || intervention === 'writerReleaseAfterPatch' || intervention === 'swapFolder') {
              // Stale speculative GET was rejected and a post-acquire GET was issued.
              const getCalls = calls.filter(c => c.method === 'GET' && c.url.includes(`/files/${created.id}`))
              expect(getCalls.length).toBeGreaterThanOrEqual(2)
            }
          }
        },
      ),
      pbtParams(18),
    )
  }, 30_000)

  it('uses 1-RTT direct multipart POST for creates within lease budget, respects 60KB keepalive, and falls back when legacy/near-expiry', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.integer({ min: 0, max: WRITE_LEASE_MS - 1 }),
        fc.boolean(),
        async (directFinish, elapsedAfterIdMs, small) => {
          clearCachedFolderId()
          clearFileIdPool()
          const backend = createRttFakeBackend({ directFinish })
          const clock = vi.spyOn(Date, 'now').mockImplementation(() => backend.getNow())
          const calls: Array<{ url: string; method: string; keepalive: boolean | undefined; body: string }> = []
          vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            if (url.includes('/files/generateIds')) {
              backend.advanceTime(elapsedAfterIdMs)
            }
            calls.push({ url, method: init?.method ?? 'GET', keepalive: init?.keepalive, body: String(init?.body ?? '') })
            return backend.fetchImpl(input, init)
          }))
          try {
            await prepareEntryWrite()
            clearFileIdPool()
            await resolveCurrentFolderId()
            calls.length = 0

            const content = small ? 'hello' : 'x'.repeat(60_100)
            const meta = await saveEntry(DATE, { date: DATE, content }, { baseVersion: null, keepalive: true })
            expect(backend.getDrive()?.id).toBe(meta.id)
            expect(backend.getDrive()?.content).toBe(content)

            const expectsDirectMultipart = directFinish && elapsedAfterIdMs <= WRITE_LEASE_MS - 15_000
            const multipartCall = calls.find(c => c.url.includes('uploadType=multipart'))
            const resumableCall = calls.find(c => c.url.includes('uploadType=resumable'))
            expect(Boolean(multipartCall)).toBe(expectsDirectMultipart)
            expect(Boolean(resumableCall)).toBe(!expectsDirectMultipart)
            if (multipartCall) {
              expect(multipartCall.keepalive).toBe(small)
              expect(calls.some(c => c.body.includes('"stage"'))).toBe(false)
            }
          } finally {
            clock.mockRestore()
          }
        },
      ),
      pbtParams(16),
    )
  }, 30_000)

  it('returns receipt immediately on asyncFinish, serializes same-tab saves, and falls back to release on failed finish (0 self-429)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), diaryTextArb, diaryTextArb, async (failFirstFinish, text1, text2) => {
        fc.pre(text1 !== text2)
        clearCachedFolderId()
        clearFileIdPool()
        const backend = createRttFakeBackend()
        let busyCount = 0
        let releaseCount = 0
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const res = await backend.fetchImpl(input, init)
          if (String(input) === '/api/drive/upload') {
            if (res.status === 429) busyCount++
            if (String(init?.body ?? '').includes('"release"')) releaseCount++
          }
          return res
        }))

        const created = await saveEntry(DATE, { date: DATE, content: 'seed' }, { baseVersion: null })
        let releaseFinish!: () => void
        backend.setFinishDelayGate(new Promise<void>(r => { releaseFinish = r }))
        if (failFirstFinish) backend.setFailNextFinish(true)

        // Save 1 resolves before DO finish settles.
        const saved1 = await saveEntry(DATE, { date: DATE, content: text1 }, {
          fileId: created.id,
          baseVersion: created.version!,
          baseContent: 'seed',
          asyncFinish: true,
        })
        expect(saved1.version).toBe('2')
        expect(backend.getLock()).not.toBeNull()

        // Same-tab Save 2 starts while Save 1's finish is still in flight.
        const saving2 = saveEntry(DATE, { date: DATE, content: text2 }, {
          fileId: created.id,
          baseVersion: saved1.version!,
          baseContent: text1,
          asyncFinish: true,
        })
        backend.setFinishDelayGate(null)
        releaseFinish()

        const saved2 = await saving2
        await flushPendingFinishes()

        expect(saved2.version).toBe('3')
        expect(backend.getDrive()?.content).toBe(text2)
        expect(busyCount).toBe(0)
        expect(backend.getLock()).toBeNull()
        if (failFirstFinish) expect(releaseCount).toBeGreaterThanOrEqual(1)
      }),
      pbtParams(12),
    )
  }, 30_000)

  it('rejects pre-recovery speculative GET whenever acquire observes and drains pending work', async () => {
    await fc.assert(
      fc.asyncProperty(diaryTextArb, async nextText => {
        clearCachedFolderId()
        clearFileIdPool()
        const backend = createRttFakeBackend()
        const calls: Array<{ url: string; method: string }> = []
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push({ url: String(input), method: init?.method ?? 'GET' })
          return backend.fetchImpl(input, init)
        }))

        await resolveCurrentFolderId()
        const created = await saveEntry(DATE, { date: DATE, content: 'seed' }, { baseVersion: null })
        await getEntryFileIdHint(DATE)
        await backend.seedPendingUpload()

        calls.length = 0
        const updated = await saveEntry(DATE, { date: DATE, content: nextText }, {
          fileId: created.id,
          baseVersion: created.version!,
          baseContent: 'seed',
        })
        expect(updated.version).toBe('2')
        const metaGets = calls.filter(c => c.method === 'GET' && c.url.includes(`/files/${created.id}`))
        // Speculative GET + post-recovery GET (at least 2).
        expect(metaGets.length).toBeGreaterThanOrEqual(2)
      }),
      pbtParams(10),
    )
  }, 20_000)

  it('prevents lost update when hint is fetched while another device holds the write lock', async () => {
    const backend = createRttFakeBackend()
    let otherWriterPhase: 'idle' | 'holding' | 'committed' = 'idle'
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/drive/upload' && init?.method === 'POST') {
        const cmd = JSON.parse(String(init.body)) as WriteCommand
        if (cmd.action === 'acquire' && otherWriterPhase === 'holding') {
          // Simulate Device B committing v2 and finishing right before Device A acquires.
          otherWriterPhase = 'committed'
          await backend.fetchImpl('/api/drive/upload', {
            method: 'POST',
            body: JSON.stringify({ action: 'release', entryKey: cmd.entryKey, lease: backend.getLock()!.lease }),
          })
          backend.interveneDirectPatchThenRelease('device-b-v2')
        }
      }
      return backend.fetchImpl(input, init)
    }))

    await resolveCurrentFolderId()
    const created = await saveEntry(DATE, { date: DATE, content: 'v1' }, { baseVersion: null })

    // Device B acquires lock (epoch bumps on DO, Drive still has v1).
    const entryKey = await diaryCrypto().entryKey(DATE)
    const acqRes = await backend.fetchImpl('/api/drive/upload', {
      method: 'POST',
      body: JSON.stringify({ action: 'acquire', entryKey }),
    })
    expect(acqRes.status).toBe(200)
    otherWriterPhase = 'holding'

    // Device A reads hint while Device B holds the lock; DO must omit writeEpoch so Device A
    // cannot cache the in-flight epoch and accept a stale speculative GET.
    await getEntryFileIdHint(DATE)

    await expect(
      saveEntry(DATE, { date: DATE, content: 'device-a-overwrite' }, {
        fileId: created.id,
        baseVersion: created.version!,
        baseContent: 'v1',
      }),
    ).rejects.toBeInstanceOf(SaveConflictError)
    expect(backend.getDrive()?.content).toBe('device-b-v2')
  })

  it('reuses reservedFileId across uncertain directMultipartPost failures to prevent duplicate Drive files', async () => {
    for (const committedBeforeFailure of [true, false]) {
      clearCachedFolderId()
      clearFileIdPool()
      const backend = createRttFakeBackend()
      const postedIds: string[] = []
      let failNextMultipart = true

      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('uploadType=multipart') && failNextMultipart) {
          failNextMultipart = false
          const ct = new Headers(init?.headers).get('Content-Type') ?? ''
          const boundary = /boundary=([^\s;]+)/.exec(ct)?.[1]
          const sections = String(init?.body ?? '').split(`--${boundary}`)
          const metaPart = sections[1]?.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '') ?? '{}'
          const metaObj = JSON.parse(metaPart) as { id: string }
          postedIds.push(metaObj.id)
          if (committedBeforeFailure) {
            await backend.fetchImpl(input, init)
          }
          throw new TypeError('Simulated network drop after multipart POST')
        }
        if (url.includes('uploadType=multipart')) {
          const ct = new Headers(init?.headers).get('Content-Type') ?? ''
          const boundary = /boundary=([^\s;]+)/.exec(ct)?.[1]
          const sections = String(init?.body ?? '').split(`--${boundary}`)
          const metaPart = sections[1]?.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '') ?? '{}'
          const metaObj = JSON.parse(metaPart) as { id: string }
          postedIds.push(metaObj.id)
        }
        // Simulate files.list index lag on retry when committedBeforeFailure is true.
        if (url.startsWith('https://www.googleapis.com/drive/v3/files?q=')) {
          return new Response(JSON.stringify({ files: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        return backend.fetchImpl(input, init)
      }))

      await resolveCurrentFolderId()
      await expect(
        saveEntry(DATE, { date: DATE, content: 'first-attempt' }, { baseVersion: null }),
      ).rejects.toThrow()

      if (committedBeforeFailure) {
        // Retry with baseVersion: null finds the committed file via pendingCreateIds exact lookup
        // and updates it instead of creating a duplicate.
        const recovered = await saveEntry(DATE, { date: DATE, content: 'first-attempt' }, { baseVersion: null })
        expect(recovered.id).toBe(postedIds[0])
        expect(postedIds).toHaveLength(1)
        expect(backend.getDrive()?.id).toBe(postedIds[0])
      } else {
        // When Drive never committed the first POST, retry reuses the exact same reservedFileId.
        const retried = await saveEntry(DATE, { date: DATE, content: 'first-attempt' }, { baseVersion: null })
        expect(retried.id).toBe(postedIds[0])
        expect(postedIds).toEqual([postedIds[0], postedIds[0]])
        expect(backend.getDrive()?.id).toBe(postedIds[0])
      }
    }
  })

  it('Proposal 1: prepareEntryWrite(fileId, undefined, DATE) warms knownEpochs so first update is 2 RTT', async () => {
    await fc.assert(
      fc.asyncProperty(diaryTextArb, diaryTextArb, async (initialText, nextText) => {
        fc.pre(initialText !== nextText)
        clearCachedFolderId()
        clearFileIdPool()
        const backend = createRttFakeBackend()
        const calls: Array<{ url: string; method: string }> = []
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push({ url: String(input), method: init?.method ?? 'GET' })
          return backend.fetchImpl(input, init)
        }))

        const created = await saveEntry(DATE, { date: DATE, content: initialText }, { baseVersion: null })
        // Simulate fresh tab / reloaded session by clearing in-memory caches, then warming via prepareEntryWrite.
        clearCachedFolderId()
        clearFileIdPool()
        await prepareEntryWrite(created.id, undefined, DATE)

        calls.length = 0
        const updated = await saveEntry(DATE, { date: DATE, content: nextText }, {
          fileId: created.id,
          baseVersion: created.version!,
          baseContent: initialText,
        })
        expect(updated.version).toBe('2')
        const getCalls = calls.filter(c => c.method === 'GET' && c.url.includes(`/files/${created.id}`))
        expect(getCalls).toHaveLength(1)
        expect(calls).toHaveLength(4)
      }),
      pbtParams(10),
    )
  }, 20_000)

  it('Proposal 2: overlaps acquire || findEntryMetaDirect || verifyFolder on warm creates and fences concurrent creates / folder swaps / trashed folders', async () => {
    type CreateScenario = 'clean' | 'concurrentCreate' | 'swapFolder' | 'trashedFolder'
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<CreateScenario>('clean', 'concurrentCreate', 'swapFolder', 'trashedFolder'),
        diaryTextArb,
        async (scenario, text) => {
          clearCachedFolderId()
          clearFileIdPool()
          const backend = createRttFakeBackend()
          const calls: Array<{ url: string; method: string }> = []
          vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({ url: String(input), method: init?.method ?? 'GET' })
            return backend.fetchImpl(input, init)
          }))

          await prepareEntryWrite(undefined, undefined, DATE)
          calls.length = 0

          if (scenario === 'trashedFolder') backend.setTrashCurrentFolderOnce(true)
          let intervened = false
          backend.setOnBeforeAcquire(() => {
            if (intervened) return
            intervened = true
            if (scenario === 'concurrentCreate') void backend.interveneConcurrentCreate('other-device-entry')
            else if (scenario === 'swapFolder') backend.interveneSwapFolder()
          })

          if (scenario === 'clean') {
            const created = await saveEntry(DATE, { date: DATE, content: text }, { baseVersion: null })
            expect(backend.getDrive()?.content).toBe(text)
            expect(created.version).toBe('1')
            const listCalls = calls.filter(c => c.url.includes('?q='))
            const folderVerifies = calls.filter(c => c.url.includes(`/files/${FOLDER_1}?fields=`))
            expect(listCalls).toHaveLength(1)
            expect(folderVerifies).toHaveLength(1)
          } else if (scenario === 'concurrentCreate') {
            await expect(
              saveEntry(DATE, { date: DATE, content: text }, { baseVersion: null }),
            ).rejects.toBeInstanceOf(SaveConflictError)
            expect(backend.getDrive()?.content).toBe('other-device-entry')
          } else {
            const created = await saveEntry(DATE, { date: DATE, content: text }, { baseVersion: null })
            expect(backend.getDrive()?.content).toBe(text)
            expect(created.parents).toEqual([FOLDER_2])
          }
        },
      ),
      pbtParams(12),
    )
  }, 25_000)

  it('Proposal 3: uses atomic rollover for back-to-back asyncFinish saves across all interleavings with 0 self-429 and preserves newer hints', async () => {
    type Interleaving = 'finishInFlight' | 'finishAlreadyLanded' | 'otherDeviceBetween' | 'legacyNoRollover'
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<Interleaving>('finishInFlight', 'finishAlreadyLanded', 'otherDeviceBetween', 'legacyNoRollover'),
        diaryTextArb,
        diaryTextArb,
        async (mode, text1, text2) => {
          fc.pre(text1 !== text2)
          clearCachedFolderId()
          clearFileIdPool()
          const backend = createRttFakeBackend({ rollover: mode !== 'legacyNoRollover' })
          let busyCount = 0
          let rolloverCount = 0
          vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const res = await backend.fetchImpl(input, init)
            if (String(input) === '/api/drive/upload') {
              if (res.status === 429) busyCount++
              if (String(init?.body ?? '').includes('"rollover"')) rolloverCount++
            }
            return res
          }))

          const created = await saveEntry(DATE, { date: DATE, content: 'seed' }, { baseVersion: null })
          let releaseFinish!: () => void
          if (mode === 'finishInFlight' || mode === 'legacyNoRollover') {
            backend.setFinishDelayGate(new Promise<void>(r => { releaseFinish = r }))
          }

          const saved1 = await saveEntry(DATE, { date: DATE, content: text1 }, {
            fileId: created.id,
            baseVersion: created.version!,
            baseContent: 'seed',
            asyncFinish: true,
          })

          if (mode === 'finishAlreadyLanded' || mode === 'otherDeviceBetween') {
            await flushPendingFinishes()
          }
          if (mode === 'otherDeviceBetween') {
            backend.interveneFinish('other-device-v3')
          }

          const saving2 = saveEntry(DATE, { date: DATE, content: text2 }, {
            fileId: created.id,
            baseVersion: saved1.version!,
            baseContent: text1,
            asyncFinish: true,
          })

          if (mode === 'legacyNoRollover') {
            backend.setFinishDelayGate(null)
            releaseFinish()
          }

          if (mode === 'otherDeviceBetween') {
            await expect(saving2).rejects.toBeInstanceOf(SaveConflictError)
            expect(backend.getDrive()?.content).toBe('other-device-v3')
          } else {
            const saved2 = await saving2
            expect(saved2.version).toBe('3')
            expect(backend.getDrive()?.content).toBe(text2)
          }

          if (mode === 'finishInFlight') {
            backend.setFinishDelayGate(null)
            releaseFinish()
          }

          await flushPendingFinishes()
          expect(busyCount).toBe(0)
          expect(backend.getLock()).toBeNull()
          expect(rolloverCount).toBe(mode === 'finishInFlight' ? 1 : 0)
        },
      ),
      pbtParams(16),
    )
  }, 30_000)

  it('Proposal 4a: skips both alt=media download and redundant post-verify GET on local SHA-256 match', async () => {
    await fc.assert(
      fc.asyncProperty(diaryTextArb, diaryTextArb, async (initialText, nextText) => {
        fc.pre(initialText !== nextText)
        clearCachedFolderId()
        clearFileIdPool()
        const backend = createRttFakeBackend()
        const calls: Array<{ url: string; method: string }> = []
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push({ url: String(input), method: init?.method ?? 'GET' })
          return backend.fetchImpl(input, init)
        }))

        const created = await saveEntry(DATE, { date: DATE, content: initialText }, { baseVersion: null })
        await getEntryFileIdHint(DATE)
        // Metadata-only version bump with identical content & sha256Checksum:
        // local SHA-256 matches baseContent, so both alt=media and redundant re-GET are skipped.
        backend.interveneBumpMetadataVersion()
        calls.length = 0

        const saved = await saveEntry(DATE, { date: DATE, content: nextText }, {
          fileId: created.id,
          baseVersion: created.version!,
          baseContent: initialText,
        })
        expect(saved.version).toBe('3')
        expect(backend.getDrive()?.content).toBe(nextText)
        expect(calls.some(c => c.url.includes('alt=media'))).toBe(false)
        const metaGets = calls.filter(c => c.method === 'GET' && c.url.includes(`/files/${created.id}`))
        expect(metaGets).toHaveLength(1)

        // Content-changing edit still rejects with SaveConflictError.
        backend.interveneFinish('different-remote-content')
        await expect(
          saveEntry(DATE, { date: DATE, content: nextText + '!' }, {
            fileId: created.id,
            baseVersion: saved.version!,
            baseContent: nextText,
          }),
        ).rejects.toBeInstanceOf(SaveConflictError)
      }),
      pbtParams(10),
    )
  }, 20_000)

  it('Proposal 4b: routes non-keepalive DO commands over open WebSocket while keeping keepalive finish on HTTP', async () => {
    clearCachedFolderId()
    clearFileIdPool()
    const backend = createRttFakeBackend()
    const httpCommands: string[] = []
    const wsCommands: string[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/drive/upload' && init?.method === 'POST') {
        httpCommands.push(JSON.parse(String(init.body)).action)
      }
      return backend.fetchImpl(input, init)
    }))

    const mockSocket = {
      readyState: 1,
      send(raw: string) {
        const frame = JSON.parse(raw) as { type: string; id: string; command: WriteCommand }
        wsCommands.push(frame.command.action)
        void backend.fetchImpl('/api/drive/upload', {
          method: 'POST',
          body: JSON.stringify(frame.command),
        }).then(async res => {
          const reply = await res.json()
          handleDiaryWriteSocketReply({ type: 'WRITE_REPLY', id: frame.id, reply })
        })
      },
    } as unknown as WebSocket

    const unregister = registerDiaryWriteSocket(mockSocket)
    try {
      await prepareEntryWrite(undefined, undefined, DATE)
      const created = await saveEntry(DATE, { date: DATE, content: 'via-ws' }, { baseVersion: null })
      expect(created.version).toBe('1')
      expect(wsCommands).toContain('hint')
      expect(wsCommands).toContain('acquire')
      expect(httpCommands).toEqual(['finish'])
    } finally {
      unregister()
    }
  })

  it('keeps Drive body keepalive while allowing warmIds and WS stage when controlKeepalive is false', async () => {
    clearCachedFolderId()
    clearFileIdPool()
    const backend = createRttFakeBackend({ directFinish: false })
    const wsCommands: string[] = []
    const httpCommands: string[] = []
    const callOrder: string[] = []
    let sessionInitKeepalive: boolean | undefined

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/files/generateIds')) callOrder.push('generateIds')
      if (url.includes('uploadType=resumable') && init?.method === 'POST') sessionInitKeepalive = init.keepalive
      if (url.includes('upload_id=') && init?.method === 'PUT') callOrder.push(`put:${String(init.keepalive)}`)
      if (url === '/api/drive/upload' && init?.method === 'POST') {
        httpCommands.push(JSON.parse(String(init.body)).action)
      }
      return backend.fetchImpl(input, init)
    }))

    const mockSocket = {
      readyState: 1,
      send(raw: string) {
        const frame = JSON.parse(raw) as { type: string; id: string; command: WriteCommand }
        wsCommands.push(frame.command.action)
        callOrder.push(`ws:${frame.command.action}`)
        void backend.fetchImpl('/api/drive/upload', {
          method: 'POST',
          body: JSON.stringify(frame.command),
        }).then(async res => {
          const reply = await res.json()
          handleDiaryWriteSocketReply({ type: 'WRITE_REPLY', id: frame.id, reply })
        })
      },
    } as unknown as WebSocket

    const unregister = registerDiaryWriteSocket(mockSocket)
    try {
      await resolveCurrentFolderId()
      const created = await saveEntry(
        DATE,
        { date: DATE, content: 'foreground-local-first' },
        { baseVersion: null, keepalive: true, controlKeepalive: false },
      )
      expect(created.version).toBe('1')
      // generateIds started during saveEntry alongside acquire instead of waiting until after acquire.
      expect(callOrder.indexOf('generateIds')).toBeGreaterThanOrEqual(0)
      expect(callOrder.indexOf('generateIds')).toBeLessThan(callOrder.indexOf('ws:stage'))
      expect(wsCommands).toContain('acquire')
      expect(wsCommands).toContain('stage')
      expect(httpCommands).toEqual(['finish'])
      expect(sessionInitKeepalive).toBeUndefined()
      expect(callOrder.some(e => e === 'put:true')).toBe(true)
    } finally {
      unregister()
    }
  })

  it('overlaps WS acquire with beforeAcquire without issuing Drive calls and releases the lease on draft failure', async () => {
    clearCachedFolderId()
    clearFileIdPool()
    const backend = createRttFakeBackend()
    const wsCommands: string[] = []
    const httpCommands: string[] = []
    const driveUrls: string[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('https://www.googleapis.com/')) driveUrls.push(url)
      if (url === '/api/drive/upload' && init?.method === 'POST') {
        httpCommands.push(JSON.parse(String(init.body)).action)
      }
      return backend.fetchImpl(input, init)
    }))

    const mockSocket = {
      readyState: 1,
      send(raw: string) {
        const frame = JSON.parse(raw) as { type: string; id: string; command: WriteCommand }
        wsCommands.push(frame.command.action)
        void backend.fetchImpl('/api/drive/upload', {
          method: 'POST',
          body: JSON.stringify(frame.command),
        }).then(async res => {
          const reply = await res.json()
          handleDiaryWriteSocketReply({ type: 'WRITE_REPLY', id: frame.id, reply })
        })
      },
    } as unknown as WebSocket

    const unregister = registerDiaryWriteSocket(mockSocket)
    try {
      await expect(saveEntry(DATE, { date: DATE, content: 'draft' }, {
        baseVersion: null,
        beforeAcquire: async () => {
          await new Promise(resolve => setTimeout(resolve, 10))
          expect(wsCommands).toContain('acquire')
          expect(driveUrls).toEqual([])
          throw new Error('draft write failed')
        },
      })).rejects.toThrow('draft write failed')
      expect(driveUrls).toEqual([])
      await new Promise(resolve => setTimeout(resolve, 10))
      expect([...wsCommands, ...httpCommands]).toContain('release')
    } finally {
      unregister()
    }
  })
})
