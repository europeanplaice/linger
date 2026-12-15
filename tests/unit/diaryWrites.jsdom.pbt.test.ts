import 'fake-indexeddb/auto'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearFileIdPool,
  DeletionReviewRequired,
  deleteEntry,
  getKnownDeletionGeneration,
  keepUpdatedEntry,
  prepareEntryWrite,
  recoverDiaryWrites,
  saveEntry,
  type DeletionReview,
} from '../../src/api/diaryWrites'
import { clearCachedFolderId } from '../../src/api/driveEntries'
import { DriveHttpError, SaveConflictError } from '../../src/api/driveClient'
import { setActiveAccount } from '../../src/lib/accountSession'
import { diaryCrypto } from '../../src/lib/diaryCrypto'
import { deletionReceipt, WRITE_LEASE_MS, type WriteCommand } from '../../src/lib/diaryProtocol'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import { driveChecksum } from '../helpers/driveChecksum'
import { diaryTextArb, pbtParams } from './_helpers/pbt'

const OWNER = 'pbt-writes@example.com'
const DATE = '2026-06-20'
const FOLDER_ID = 'folder-123456'

interface RemoteDriveFile {
  id: string
  version: number
  content: string
}

interface FakeCoordState {
  lock: { lease: string; until: number; pending?: string } | null
  hint: string | undefined
  keep: { generation: number; receipt: string } | undefined
}

interface UploadSession {
  fileId: string
  committed: boolean
}

function createFakeBackend() {
  let drive: RemoteDriveFile | null = null
  const coord: FakeCoordState = { lock: null, hint: undefined, keep: undefined }
  const uploads = new Map<string, UploadSession>()
  let nextId = 1
  let nextUpload = 1
  const now = 1_000_000

  let saveFault: 'none' | 'dropAfterPut' | 'failBeforePut' = 'none'
  let deleteDropNetwork = false

  const makeMeta = async (file: RemoteDriveFile) => ({
    id: file.id,
    name: `diary-${DATE}.txt`,
    mimeType: 'text/plain',
    parents: [FOLDER_ID],
    trashed: false,
    version: String(file.version),
    sha256Checksum: await driveChecksum(file.content),
  })

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = init?.method ?? 'GET'

    if (url === '/api/drive/folders?current=1') {
      return json({ folderId: FOLDER_ID })
    }
    if (url === '/api/drive/upload' && method === 'POST') {
      const cmd = JSON.parse(String(init?.body)) as WriteCommand
      if (cmd.action === 'inspect') {
        const activeEntries = coord.lock?.pending ? [await diaryCrypto().entryKey(DATE)] : []
        const generations = coord.keep
          ? { [await diaryCrypto().entryKey(DATE)]: coord.keep.generation }
          : undefined
        return json({ status: 'ok', entries: activeEntries, active: false, ...(generations ? { generations } : {}) })
      }
      if (cmd.action === 'hint') {
        return json({ status: 'ok', hint: coord.hint, deletionGeneration: coord.keep?.generation })
      }
      if (cmd.action === 'acquire') {
        if (coord.lock && coord.lock.until > now) return json({ status: 'busy' })
        const lease = crypto.randomUUID()
        coord.lock = { lease, until: now + WRITE_LEASE_MS, pending: coord.lock?.pending }
        return json({
          status: 'ok',
          lease,
          pending: coord.lock.pending,
          hint: coord.hint,
          deletionGeneration: coord.keep?.generation,
          keptDeletion: coord.keep?.receipt,
        })
      }
      if (cmd.action === 'retire') return json({ status: 'stale' })
      if (!coord.lock || coord.lock.lease !== cmd.lease) return json({ status: 'stale' })
      if (cmd.action === 'stage') {
        if (coord.lock.until <= now || (coord.lock.pending && coord.lock.pending !== cmd.pending)) {
          return json({ status: 'stale' })
        }
        coord.lock = { ...coord.lock, pending: cmd.pending, until: now + WRITE_LEASE_MS }
        return json({ status: 'ok' })
      }
      if (cmd.action === 'finish') {
        if (cmd.keep && !coord.lock.pending) return json({ status: 'stale' })
        if (!coord.lock.pending && coord.lock.until <= now) return json({ status: 'stale' })
        if (cmd.keep && coord.lock.pending) {
          const receipt = await deletionReceipt(coord.lock.pending)
          coord.keep = { generation: (coord.keep?.generation ?? 0) + 1, receipt }
        }
        coord.hint = cmd.hint ?? undefined
        coord.lock = null
        return json({ status: 'ok', ...(coord.keep?.generation ? { deletionGeneration: coord.keep.generation } : {}) })
      }
      if (cmd.action === 'release') {
        if (coord.lock.pending) coord.lock = { ...coord.lock, until: 0 }
        else coord.lock = null
        return json({ status: 'ok' })
      }
      return json({ status: 'stale' })
    }

    if (url.startsWith(`https://www.googleapis.com/drive/v3/files/${FOLDER_ID}?`)) {
      return json({ id: FOLDER_ID, name: 'linger_diary', mimeType: 'application/vnd.google-apps.folder', trashed: false })
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/files/generateIds')) {
      const parsed = new URL(url)
      const count = Math.max(1, Number(parsed.searchParams.get('count') ?? '1'))
      const ids = Array.from({ length: count }, () => `file-id-${String(nextId++).padStart(8, '0')}`)
      return json({ ids })
    }
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files') && url.includes('uploadType=media')) {
      const targetId = decodeURIComponent(new URL(url).pathname.slice('/upload/drive/v3/files/'.length))
      if (saveFault === 'failBeforePut') {
        saveFault = 'none'
        return new Response('unavailable', { status: 503 })
      }
      if (!drive || drive.id !== targetId) return new Response(null, { status: 404 })
      const bodyText = String(init?.body ?? '')
      drive = { id: drive.id, version: drive.version + 1, content: bodyText }
      if (saveFault === 'dropAfterPut') {
        saveFault = 'none'
        throw new TypeError('network drop after media PATCH')
      }
      return json(await makeMeta(drive))
    }
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files') && url.includes('uploadType=resumable')) {
      if (url.includes('upload_id=')) {
        const session = uploads.get(url)
        const headers = new Headers(init?.headers)
        const contentRange = headers.get('Content-Range')
        if (contentRange?.startsWith('bytes */')) {
          if (saveFault === 'dropAfterPut') {
            saveFault = 'none'
            throw new TypeError('network drop during settle')
          }
          if (session?.committed && drive && drive.id === session.fileId) {
            return json(await makeMeta(drive))
          }
          return new Response(null, { status: 404 })
        }
        if (saveFault === 'failBeforePut') {
          saveFault = 'none'
          return new Response('unavailable', { status: 503 })
        }
        if (!session) return new Response(null, { status: 404 })
        const bodyText = String(init?.body ?? '')
        if (drive && drive.id === session.fileId) {
          drive = { id: drive.id, version: drive.version + 1, content: bodyText }
        } else {
          drive = { id: session.fileId, version: 1, content: bodyText }
        }
        session.committed = true
        if (saveFault === 'dropAfterPut') {
          throw new TypeError('network drop after put')
        }
        return json(await makeMeta(drive))
      }

      const path = new URL(url).pathname
      const parts = path.split('/')
      const maybeId = parts[parts.length - 1] !== 'files' ? parts[parts.length - 1] : undefined
      const bodyObj = JSON.parse(String(init?.body ?? '{}')) as { id?: string }
      const fileId = maybeId ?? bodyObj.id!
      const sessionUrl = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=up-${nextUpload++}`
      uploads.set(sessionUrl, { fileId, committed: false })
      return new Response(null, { status: 200, headers: { Location: sessionUrl } })
    }

    if (url.startsWith('https://www.googleapis.com/drive/v3/files?q=')) {
      return json({ files: drive ? [await makeMeta(drive)] : [] })
    }

    const parsedUrl = new URL(url, 'https://localhost')
    if (parsedUrl.origin === 'https://www.googleapis.com' && parsedUrl.pathname.startsWith('/drive/v3/files/')) {
      const targetId = decodeURIComponent(parsedUrl.pathname.slice('/drive/v3/files/'.length))
      if (method === 'PATCH') {
        if (deleteDropNetwork) {
          deleteDropNetwork = false
          throw new TypeError('network drop during delete')
        }
        if (!drive || drive.id !== targetId) return new Response(null, { status: 404 })
        const id = drive.id
        drive = null
        return json({ id, trashed: true })
      }
      if (!drive || drive.id !== targetId) return new Response(null, { status: 404 })
      if (url.includes('alt=media')) {
        return new Response(drive.content, { status: 200 })
      }
      return json(await makeMeta(drive))
    }

    throw new Error(`Unexpected fetch URL: ${method} ${url}`)
  }

  return {
    fetchImpl,
    getDrive: () => (drive ? { ...drive } : null),
    getCoord: () => ({
      lock: coord.lock ? { ...coord.lock } : null,
      hint: coord.hint,
      keep: coord.keep ? { ...coord.keep } : undefined,
    }),
    remoteEdit: (content: string) => {
      if (drive) {
        drive = { ...drive, version: drive.version + 1, content }
      } else {
        drive = { id: `file-id-${String(nextId++).padStart(8, '0')}`, version: 1, content }
      }
    },
    remoteDelete: () => {
      drive = null
    },
    setSaveFault: (fault: 'none' | 'dropAfterPut' | 'failBeforePut') => {
      saveFault = fault
    },
    setDeleteDropNetwork: (drop: boolean) => {
      deleteDropNetwork = drop
    },
  }
}

type Op =
  | { kind: 'save'; content: string; useStaleBase: boolean; fault: 'none' | 'dropAfterPut' | 'failBeforePut' }
  | { kind: 'deleteCrash' }
  | { kind: 'deleteClean' }
  | { kind: 'remoteEdit'; content: string }
  | { kind: 'remoteDelete' }
  | { kind: 'recover' }
  | { kind: 'keep' }
  | { kind: 'staleQueuedDelete' }

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant('save' as const),
    content: fc.stringMatching(/^[a-zA-Z0-9 ]{1,20}$/),
    useStaleBase: fc.boolean(),
    fault: fc.constantFrom<'none' | 'dropAfterPut' | 'failBeforePut'>('none', 'dropAfterPut', 'failBeforePut'),
  }),
  fc.constant<Op>({ kind: 'deleteCrash' }),
  fc.constant<Op>({ kind: 'deleteClean' }),
  fc.record({ kind: fc.constant('remoteEdit' as const), content: fc.stringMatching(/^remote-[a-z0-9]{1,10}$/) }),
  fc.constant<Op>({ kind: 'remoteDelete' }),
  fc.constant<Op>({ kind: 'recover' }),
  fc.constant<Op>({ kind: 'keep' }),
  fc.constant<Op>({ kind: 'staleQueuedDelete' }),
)

describe('diaryWrites client lease & recovery state-machine property tests', () => {
  beforeEach(async () => {
    localStorage.clear()
    clearCachedFolderId()
    await unlockVaultWithKey('pbt-writes-vault', new Uint8Array(32).fill(13))
    setActiveAccount(`email:${OWNER}`, false, OWNER)
    setOAuthCredentials({ accessToken: 'tok', idToken: 'id-tok', expiresAt: Date.now() + 120_000 })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    clearCachedFolderId()
    clearFileIdPool()
    clearOAuthCredentials()
    clearVaultKey()
    setActiveAccount(null)
  })

  it('skips only the body read for a byte-identical base and still checks the version before writing', async () => {
    await fc.assert(fc.asyncProperty(diaryTextArb, fc.boolean(), async (text, changed) => {
      const baseContent = '日記:' + text
      clearCachedFolderId()
      const backend = createFakeBackend()
      const fetch = vi.fn(backend.fetchImpl)
      vi.stubGlobal('fetch', fetch)
      const content = baseContent + ' new'
      backend.remoteEdit(baseContent)
      const fileId = backend.getDrive()!.id
      backend.remoteEdit(changed ? baseContent + ' remote' : baseContent)
      const save = saveEntry(DATE, { date: DATE, content }, { fileId, baseVersion: '1', baseContent })
      if (changed) {
        await expect(save).rejects.toBeInstanceOf(SaveConflictError)
        expect(backend.getDrive()?.content).toBe(baseContent + ' remote')
      } else {
        await save
        expect(backend.getDrive()?.content).toBe(content)
      }
      const urls = fetch.mock.calls.map(([url]) => String(url))
      expect(urls.filter(url => url.includes('alt=media'))).toHaveLength(changed ? 1 : 0)
      expect(urls.filter(url => url.includes('/files/' + fileId + '?fields='))).toHaveLength(changed ? 1 : 2)
    }), pbtParams())
  })

  it('preserves Drive safety invariants across arbitrary save, interrupted delete, remote edit, recover, and keep sequences', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 14 }), async (ops) => {
        clearCachedFolderId()
        await unlockVaultWithKey(crypto.randomUUID(), new Uint8Array(32).fill(15))
        setActiveAccount(`email:${OWNER}`, false, OWNER)

        const backend = createFakeBackend()
        vi.stubGlobal('fetch', vi.fn(backend.fetchImpl))

        let clientView: { id: string; version: string; content: string } | null = null
        let pendingReviews: DeletionReview[] = []
        let pendingUnsettledUpload = false
        let pendingTrashId: string | undefined

        for (const op of ops) {
          if (op.kind === 'remoteEdit') {
            backend.remoteEdit(op.content)
          } else if (op.kind === 'remoteDelete') {
            backend.remoteDelete()
          } else if (op.kind === 'save') {
            const driveBefore = backend.getDrive()
            const baseVersion = op.useStaleBase ? '0' : (clientView?.version ?? null)
            const baseContent = op.useStaleBase ? 'stale-content' : (clientView?.content ?? null)
            const fileId = clientView?.id
            backend.setSaveFault(op.fault)

            try {
              const meta = await saveEntry(DATE, { date: DATE, content: op.content }, {
                fileId,
                baseVersion,
                baseContent,
              })
              clientView = { id: meta.id, version: meta.version!, content: op.content }
              pendingUnsettledUpload = false
              pendingTrashId = undefined
              pendingReviews = []
              expect(backend.getDrive()).toEqual({ id: meta.id, version: Number(meta.version), content: op.content })
            } catch (err) {
              if (err instanceof SaveConflictError) {
                expect(err.remote?.entry.content ?? null).toBe(driveBefore?.content ?? null)
              } else {
                expect(err).toBeInstanceOf(Error)
                if (op.fault === 'dropAfterPut' && !pendingUnsettledUpload && !pendingTrashId) {
                  if (backend.getCoord().lock?.pending) pendingUnsettledUpload = true
                }
              }
            } finally {
              backend.setSaveFault('none')
            }
          } else if (op.kind === 'deleteCrash') {
            const target = backend.getDrive()
            if (!target) continue
            backend.setDeleteDropNetwork(true)
            const driveBefore = backend.getDrive()
            const pendingBefore = backend.getCoord().lock?.pending
            try {
              await deleteEntry(DATE, undefined, { fileId: target.id, baseVersion: String(target.version) })
            } catch (err) {
              if (err instanceof DeletionReviewRequired) {
                // An interrupted delete followed by an external edit stops before the network fault.
                expect(pendingBefore).toBeTruthy()
                expect(err.review).toMatchObject({ fileId: target.id, version: String(target.version), pending: pendingBefore })
                expect(backend.getCoord().lock?.pending).toBe(pendingBefore)
              } else {
                expect(err).toBeInstanceOf(TypeError)
                expect(backend.getCoord().lock?.pending).toBeTruthy()
                pendingTrashId = target.id
              }
            } finally {
              backend.setDeleteDropNetwork(false)
            }
            // Drive entry must still exist untouched.
            expect(backend.getDrive()).toEqual(driveBefore)
          } else if (op.kind === 'deleteClean') {
            const target = clientView ?? (backend.getDrive()
              ? { id: backend.getDrive()!.id, version: String(backend.getDrive()!.version), content: backend.getDrive()!.content }
              : null)
            if (!target) continue
            const coordBefore = backend.getCoord()
            const gen = coordBefore.keep?.generation ?? 0
            try {
              await deleteEntry(DATE, undefined, { fileId: target.id, baseVersion: target.version }, { generation: gen })
              expect(backend.getDrive()).toBeNull()
              expect(backend.getCoord().lock).toBeNull()
              clientView = null
              pendingTrashId = undefined
              pendingReviews = []
            } catch (err) {
              // Must fail safely with 409/DeletionReviewRequired without deleting a newer/changed remote entry.
              expect(err instanceof SaveConflictError || err instanceof DeletionReviewRequired || err instanceof DriveHttpError).toBe(true)
            }
          } else if (op.kind === 'recover') {
            const driveBefore = backend.getDrive()
            const res = await recoverDiaryWrites()
            pendingReviews = res.reviews
            // Recover must NEVER delete an existing Drive entry!
            expect(backend.getDrive()).toEqual(driveBefore)
            if (pendingUnsettledUpload && res.recovered) {
              pendingUnsettledUpload = false
              expect(backend.getCoord().lock).toBeNull()
            }
            if (pendingTrashId && driveBefore?.id === pendingTrashId) {
              // Unresolved trash with intact/newer Drive entry must surface a review, never clear silently.
              expect(res.reviews.length).toBe(1)
              expect(res.reviews[0].fileId).toBe(driveBefore.id)
              expect(res.reviews[0].version).toBe(String(driveBefore.version))
            } else if (pendingTrashId) {
              // A replacement file for the same date is not the interrupted delete target.
              expect(res.reviews).toHaveLength(0)
              pendingTrashId = undefined
              expect(backend.getCoord().lock).toBeNull()
            }
            const coordGen = backend.getCoord().keep?.generation
            if (coordGen !== undefined) {
              expect(await getKnownDeletionGeneration(DATE)).toBeGreaterThanOrEqual(coordGen)
            }
          } else if (op.kind === 'keep') {
            if (pendingReviews.length === 0) continue
            const review = pendingReviews[0]
            const driveBefore = backend.getDrive()
            const genBefore = backend.getCoord().keep?.generation ?? 0
            try {
              await keepUpdatedEntry(review)
              // Keep must preserve the Drive entry untouched, clear the lock, and bump deletionGeneration.
              expect(backend.getDrive()).toEqual(driveBefore)
              expect(backend.getCoord().lock).toBeNull()
              expect(backend.getCoord().keep?.generation).toBe(genBefore + 1)
              expect(await getKnownDeletionGeneration(DATE)).toBeGreaterThanOrEqual(genBefore + 1)
              pendingTrashId = undefined
              pendingReviews = []
            } catch (err) {
              expect(err instanceof DriveHttpError || err instanceof DeletionReviewRequired).toBe(true)
              expect(backend.getDrive()).toEqual(driveBefore)
            }
          } else if (op.kind === 'staleQueuedDelete') {
            const coordKeep = backend.getCoord().keep
            const driveBefore = backend.getDrive()
            if (!coordKeep || !driveBefore) continue
            const staleGen = coordKeep.generation - 1
            await expect(
              deleteEntry(
                DATE,
                undefined,
                { fileId: driveBefore.id, baseVersion: String(driveBefore.version) },
                { generation: staleGen },
              ),
            ).rejects.toMatchObject({ status: 409 })
            expect(backend.getDrive()).toEqual(driveBefore)
          }
        }
      }),
      pbtParams(40),
    )
  }, 45_000)

  it('uses 1-RTT direct media PATCH without stage for updates, while keeping resumable+stage for creates and idempotent retry on drop', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(diaryTextArb, { minLength: 2, maxLength: 6 }),
        fc.constantFrom<'none' | 'failBeforePut' | 'dropAfterPut'>('none', 'failBeforePut', 'dropAfterPut'),
        async (contents, updateFault) => {
          clearCachedFolderId()
          clearFileIdPool()
          const backend = createFakeBackend()
          const recordedCalls: Array<{ url: string; method: string; body: string }> = []
          vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            recordedCalls.push({ url: String(input), method: init?.method ?? 'GET', body: String(init?.body ?? '') })
            return backend.fetchImpl(input, init)
          }))

          // First save creates the file via resumable + stage.
          const firstMeta = await saveEntry(DATE, { date: DATE, content: contents[0] }, { baseVersion: null })
          expect(backend.getDrive()?.content).toBe(contents[0])
          expect(recordedCalls.some(c => c.url.includes('uploadType=resumable'))).toBe(true)
          expect(recordedCalls.some(c => c.url === '/api/drive/upload' && c.body.includes('"stage"'))).toBe(true)

          let baseVersion = firstMeta.version!
          let baseContent = contents[0]
          for (let i = 1; i < contents.length; i++) {
            recordedCalls.length = 0
            const nextContent = contents[i]
            if (i === 1 && updateFault !== 'none') backend.setSaveFault(updateFault)

            if (i === 1 && updateFault !== 'none') {
              await expect(
                saveEntry(DATE, { date: DATE, content: nextContent }, { fileId: firstMeta.id, baseVersion, baseContent }),
              ).rejects.toThrow()
              // Even after dropAfterPut or failBeforePut, the lock must be released and retry must succeed idempotently.
              expect(backend.getCoord().lock).toBeNull()
              const retried = await saveEntry(
                DATE,
                { date: DATE, content: nextContent },
                { fileId: firstMeta.id, baseVersion, baseContent },
              )
              expect(retried.id).toBe(firstMeta.id)
              expect(backend.getDrive()?.content).toBe(nextContent)
              baseVersion = retried.version!
              baseContent = nextContent
            } else {
              const updated = await saveEntry(
                DATE,
                { date: DATE, content: nextContent },
                { fileId: firstMeta.id, baseVersion, baseContent },
              )
              expect(updated.id).toBe(firstMeta.id)
              expect(backend.getDrive()?.content).toBe(nextContent)
              expect(recordedCalls.some(c => c.url.includes('uploadType=media') && c.method === 'PATCH')).toBe(true)
              expect(recordedCalls.some(c => c.url.includes('uploadType=resumable'))).toBe(false)
              expect(recordedCalls.some(c => c.url === '/api/drive/upload' && c.body.includes('"stage"'))).toBe(false)
              baseVersion = updated.version!
              baseContent = nextContent
            }
          }
        },
      ),
      pbtParams(25),
    )
  }, 30_000)

  it('batches generateIds via write-ahead pool and isolates pools across vault revisions', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 7 }), async createCount => {
        clearCachedFolderId()
        clearFileIdPool()
        const backend = createFakeBackend()
        let generateIdsCalls = 0
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input).includes('/files/generateIds')) generateIdsCalls++
          return backend.fetchImpl(input, init)
        }))

        await prepareEntryWrite(DATE)
        expect(generateIdsCalls).toBe(1)

        const seenIds = new Set<string>()
        for (let i = 0; i < createCount; i++) {
          backend.remoteDelete()
          const meta = await saveEntry(DATE, { date: DATE, content: `entry-${i}` }, { baseVersion: null })
          expect(seenIds.has(meta.id)).toBe(false)
          seenIds.add(meta.id)
        }
        // Pool size is 5, so 1..5 creates need only 1 generateIds call; 6..7 need 2.
        expect(generateIdsCalls).toBe(Math.ceil(createCount / 5))

        // Rotating the vault revision must not reuse IDs from the previous session's pool.
        await unlockVaultWithKey('pbt-writes-vault-2', new Uint8Array(32).fill(99))
        const callsBefore = generateIdsCalls
        await prepareEntryWrite(DATE)
        expect(generateIdsCalls).toBe(callsBefore + 1)

        // Switching accounts must also isolate the pool.
        setActiveAccount(`email:other-${OWNER}`, false, `other-${OWNER}`)
        const callsBeforeAccountSwitch = generateIdsCalls
        await prepareEntryWrite(DATE)
        expect(generateIdsCalls).toBe(callsBeforeAccountSwitch + 1)
        setActiveAccount(`email:${OWNER}`, false, OWNER)
      }),
      pbtParams(15),
    )
  }, 30_000)

  it('keeps only small direct media PATCHes alive when keepalive is requested', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async small => {
        clearCachedFolderId()
        clearFileIdPool()
        const backend = createFakeBackend()
        const patchCalls: Array<{ keepalive: boolean | undefined }> = []
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input).includes('uploadType=media') && init?.method === 'PATCH') {
            patchCalls.push({ keepalive: init.keepalive })
          }
          return backend.fetchImpl(input, init)
        }))
        const created = await saveEntry(DATE, { date: DATE, content: 'initial' }, { baseVersion: null })
        const body = small ? 'small update' : 'x'.repeat(65_000)
        await saveEntry(DATE, { date: DATE, content: body }, {
          fileId: created.id,
          baseVersion: created.version!,
          baseContent: 'initial',
          keepalive: true,
        })
        expect(patchCalls).toEqual([{ keepalive: small }])
      }),
      pbtParams(6),
    )
  }, 20_000)
})
