import 'fake-indexeddb/auto'
import * as fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearFileIdPool,
  DeletionReviewRequired,
  deleteEntry,
  getKnownDeletionGeneration,
  keepUpdatedEntry,
  prefetchFileIds,
  prepareEntryWrite,
  recoverDiaryWrites,
  saveEntry,
  type DeletionReview,
} from '../../src/api/diaryWrites'
import { sealVaultValue } from '../../functions/_shared/vaultCrypto'
import { clearCachedFolderId } from '../../src/api/driveEntries'
import { DriveHttpError, SaveConflictError } from '../../src/api/driveClient'
import { setActiveAccount } from '../../src/lib/accountSession'
import { diaryCrypto } from '../../src/lib/diaryCrypto'
import { deletionReceipt, WRITE_LEASE_MS, type WriteCommand } from '../../src/lib/diaryProtocol'
import { clearOAuthCredentials, setOAuthCredentials } from '../../src/lib/oauthCredentials'
import { clearVaultKey, getVaultInternalUserId, unlockVaultWithKey, vaultKeyHeader } from '../../src/lib/passkeyVault'
import { driveChecksum } from '../helpers/driveChecksum'
import { diaryTextArb, pbtParams } from './_helpers/pbt'

const OWNER = 'pbt-writes@example.com'
const DATE = '2026-06-20'
const FOLDER_ID = 'folder-123456'

interface RemoteDriveFile {
  appProperties?: Record<string, string>
  id: string
  version: number
  content: string
  folderId: string
}

interface FakeCoordState {
  lock: { lease: string; until: number; pending?: string } | null
  hint: string | undefined
  keep: { generation: number; receipt: string } | undefined
  folderId: string | null
}

interface UploadSession {
  appProperties?: Record<string, string>
  fileId: string
  folderId: string
  committed: boolean
}

function createFakeBackend(options: { directFinish?: boolean; includeFolderInAcquire?: boolean } = {}) {
  const { directFinish = true, includeFolderInAcquire = true } = options
  let drive: RemoteDriveFile | null = null
  const folders = new Map<string, { name: string; trashed: boolean }>([
    [FOLDER_ID, { name: 'linger_diary', trashed: false }],
  ])
  const coord: FakeCoordState = { lock: null, hint: undefined, keep: undefined, folderId: FOLDER_ID }
  const uploads = new Map<string, UploadSession>()
  let nextId = 1
  let nextUpload = 1
  let nextFolder = 2
  let now = 1_000_000
  let onMetadataRead: (() => void) | null = null

  let saveFault: 'none' | 'dropAfterPut' | 'failBeforePut' = 'none'
  let deleteDropNetwork = false

  const makeMeta = async (file: RemoteDriveFile) => ({
    appProperties: file.appProperties,
    id: file.id,
    name: `diary-${DATE}.txt`,
    mimeType: 'text/plain',
    parents: [file.folderId],
    trashed: folders.get(file.folderId)?.trashed ?? false,
    version: String(file.version),
    sha256Checksum: await driveChecksum(file.content),
  })

  const sealFolder = async (folderId: string | null) => {
    if (!folderId) return null
    const userId = getVaultInternalUserId()
    const key = vaultKeyHeader(userId ?? undefined)
    if (!userId || !key) return null
    return sealVaultValue(key, userId, 'diary-writer:folder', folderId)
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = init?.method ?? 'GET'

    if (url === '/api/drive/folders?current=1') {
      return json({ folderId: coord.folderId })
    }
    if (url === '/api/drive/folders' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { action?: string; folderId?: string }
      if (coord.lock && (coord.lock.until > now || coord.lock.pending)) {
        return json({ error: 'Diary activity is in progress', code: 'busy' }, 409)
      }
      if (body.action === 'invalidate') {
        if (!body.folderId || coord.folderId === body.folderId) {
          coord.folderId = null
          coord.hint = undefined
        }
        return json({ folderId: coord.folderId })
      }
      if (body.action === 'claim' && body.folderId) {
        coord.folderId ??= body.folderId
        return json({ folderId: coord.folderId })
      }
      return json({ error: 'Invalid action' }, 400)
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
          ...(includeFolderInAcquire ? { folder: await sealFolder(coord.folderId) } : {}),
          ...(directFinish ? { directFinish: true } : {}),
          deletionGeneration: coord.keep?.generation,
          keptDeletion: coord.keep?.receipt,
        })
      }
      if (cmd.action === 'retire') return json({ status: 'stale' }, 409)
      if (!coord.lock || coord.lock.lease !== cmd.lease) return json({ status: 'stale' }, 409)
      if (cmd.action === 'stage') {
        if (coord.lock.until <= now || (coord.lock.pending && coord.lock.pending !== cmd.pending)) {
          return json({ status: 'stale' }, 409)
        }
        coord.lock = { ...coord.lock, pending: cmd.pending, until: now + WRITE_LEASE_MS }
        return json({ status: 'ok' })
      }
      if (cmd.action === 'finish') {
        if (!directFinish && !coord.lock.pending) return json({ status: 'stale' }, 409)
        if (cmd.keep && !coord.lock.pending) return json({ status: 'stale' }, 409)
        if (!coord.lock.pending && coord.lock.until <= now) return json({ status: 'stale' }, 409)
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

    if (url === 'https://www.googleapis.com/drive/v3/files' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string }
      const createdId = `folder-${String(nextFolder++).padStart(6, '0')}`
      folders.set(createdId, { name: body.name ?? 'linger_diary', trashed: false })
      return json({ id: createdId })
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/files/generateIds')) {
      const parsed = new URL(url)
      const count = Math.max(1, Number(parsed.searchParams.get('count') ?? '1'))
      const ids = Array.from({ length: count }, () => `file-id-${String(nextId++).padStart(8, '0')}`)
      return json({ ids })
    }
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files') && url.includes('uploadType=multipart')) {
      const headers = new Headers(init?.headers)
      const contentType = headers.get('Content-Type') ?? ''
      const boundaryMatch = /boundary=([^\s;]+)/.exec(contentType)
      const rawBody = String(init?.body ?? '')
      if (!boundaryMatch) return new Response(null, { status: 400 })
      const boundary = boundaryMatch[1]
      const sections = rawBody.split(`--${boundary}`)
      const metaPart = sections[1]?.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '') ?? '{}'
      const bodyPart = sections[2]?.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '') ?? ''
      const metaObj = JSON.parse(metaPart) as { id?: string; parents?: string[]; appProperties?: Record<string, string> }
      if (method === 'PATCH' && drive) {
        drive = { ...drive, appProperties: metaObj.appProperties, version: drive.version + 1, content: bodyPart }
        if (saveFault === 'dropAfterPut') {
          saveFault = 'none'
          throw new TypeError('lost acknowledgement')
        }
        return json(await makeMeta(drive))
      }
      const fileId = metaObj.id!
      const folderId = metaObj.parents?.[0] ?? FOLDER_ID
      if (drive && drive.id === fileId) return new Response(null, { status: 409 })
      if (saveFault === 'failBeforePut') {
        saveFault = 'none'
        return new Response('unavailable', { status: 503 })
      }
      drive = { appProperties: metaObj.appProperties, id: fileId, version: 1, content: bodyPart, folderId }
      if (saveFault === 'dropAfterPut') {
        saveFault = 'none'
        throw new TypeError('network drop after multipart POST')
      }
      return json(await makeMeta(drive))
    }
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files') && url.includes('uploadType=media')) {
      const targetId = decodeURIComponent(new URL(url).pathname.slice('/upload/drive/v3/files/'.length))
      if (saveFault === 'failBeforePut') {
        saveFault = 'none'
        return new Response('unavailable', { status: 503 })
      }
      if (!drive || drive.id !== targetId) return new Response(null, { status: 404 })
      const bodyText = String(init?.body ?? '')
      drive = { ...drive, version: drive.version + 1, content: bodyText }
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
          drive = { ...drive, version: drive.version + 1, content: bodyText }
        } else {
          drive = { id: session.fileId, version: 1, content: bodyText, folderId: session.folderId }
        }
        drive.appProperties = session.appProperties
        session.committed = true
        if (saveFault === 'dropAfterPut') {
          throw new TypeError('network drop after put')
        }
        return json(await makeMeta(drive))
      }

      const path = new URL(url).pathname
      const parts = path.split('/')
      const maybeId = parts[parts.length - 1] !== 'files' ? parts[parts.length - 1] : undefined
      const bodyObj = JSON.parse(String(init?.body ?? '{}')) as { id?: string; parents?: string[]; appProperties?: Record<string, string> }
      const fileId = maybeId ?? bodyObj.id!
      // Faithfully model Google Drive allowing POST into a trashed folder (200 OK).
      const folderId = bodyObj.parents?.[0] ?? drive?.folderId ?? coord.folderId ?? FOLDER_ID
      const sessionUrl = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=up-${nextUpload++}`
      uploads.set(sessionUrl, { appProperties: bodyObj.appProperties, fileId, folderId, committed: false })
      return new Response(null, { status: 200, headers: { Location: sessionUrl } })
    }

    if (url.startsWith('https://www.googleapis.com/drive/v3/files?q=')) {
      const q = decodeURIComponent(new URL(url).searchParams.get('q') ?? '')
      if (q.includes("mimeType='application/vnd.google-apps.folder'")) {
        const nameMatch = /name='([^']+)'/.exec(q)
        const targetName = nameMatch?.[1]
        const live = [...folders.entries()]
          .filter(([, state]) => !state.trashed && (!targetName || state.name === targetName))
          .map(([id, state]) => ({ id, name: state.name }))
        return json({ files: live })
      }
      const parentMatch = /'([^']+)' in parents/.exec(q)
      const parentId = parentMatch?.[1]
      const visible = drive && (!parentId || drive.folderId === parentId) && !(folders.get(drive.folderId)?.trashed)
      return json({ files: drive && visible ? [await makeMeta(drive)] : [] })
    }

    const parsedUrl = new URL(url, 'https://localhost')
    if (parsedUrl.origin === 'https://www.googleapis.com' && parsedUrl.pathname.startsWith('/drive/v3/files/')) {
      const targetId = decodeURIComponent(parsedUrl.pathname.slice('/drive/v3/files/'.length))
      if (folders.has(targetId)) {
        const folderState = folders.get(targetId)!
        if (method === 'PATCH') {
          folderState.trashed = true
          return json({ id: targetId, trashed: true })
        }
        return json({ id: targetId, name: folderState.name, mimeType: 'application/vnd.google-apps.folder', trashed: folderState.trashed })
      }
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
      const meta = await makeMeta(drive)
      onMetadataRead?.()
      return json(meta)
    }

    throw new Error(`Unexpected fetch URL: ${method} ${url}`)
  }

  return {
    fetchImpl,
    getDrive: () => (drive ? { ...drive } : null),
    getFolderId: () => coord.folderId,
    isFolderTrashed: (folderId: string) => folders.get(folderId)?.trashed ?? true,
    getCoord: () => ({
      lock: coord.lock ? { ...coord.lock } : null,
      hint: coord.hint,
      keep: coord.keep ? { ...coord.keep } : undefined,
      folderId: coord.folderId,
    }),
    remoteEdit: (content: string) => {
      const folderId = coord.folderId ?? FOLDER_ID
      if (drive && drive.folderId === folderId) {
        drive = { ...drive, version: drive.version + 1, content }
      } else {
        drive = { id: `file-id-${String(nextId++).padStart(8, '0')}`, version: 1, content, folderId }
      }
    },
    remoteDelete: () => {
      drive = null
    },
    switchFolder: () => {
      if (coord.lock && (coord.lock.until > now || coord.lock.pending)) return false
      const n = nextFolder++
      const newFolderId = `folder-${String(n).padStart(6, '0')}`
      folders.set(newFolderId, { name: `linger_diary_alt_${n}`, trashed: false })
      coord.folderId = newFolderId
      coord.hint = undefined
      return true
    },
    trashCurrentFolder: () => {
      if (!coord.folderId) return
      const state = folders.get(coord.folderId)
      if (state) state.trashed = true
    },
    advanceTime: (ms: number) => {
      now += ms
    },
    getNow: () => now,
    setOnMetadataRead: (cb: (() => void) | null) => {
      onMetadataRead = cb
    },
    setSaveFault: (fault: 'none' | 'dropAfterPut' | 'failBeforePut') => {
      saveFault = fault
    },
    setDeleteDropNetwork: (drop: boolean) => {
      deleteDropNetwork = drop
    },
    resetVaultMetadata: () => {
      coord.hint = undefined
      coord.lock = null
      coord.keep = undefined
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

  it('skips both body read and redundant re-GET for a byte-identical local SHA-256 base', async () => {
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
      expect(urls.filter(url => url.includes('/files/' + fileId + '?fields='))).toHaveLength(1)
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

  it.each([true, false])('fences replay after another device writes (direct=%s)', async directFinish => {
    const backend = createFakeBackend({ directFinish })
    vi.stubGlobal('fetch', vi.fn(backend.fetchImpl))
    const write = (content: string, operationId: string, baseVersion: string | null) =>
      saveEntry(DATE, { date: DATE, content }, { operationId, baseVersion })
    const first = crypto.randomUUID()
    const a = await write('base', first, null)
    expect((await write('base', first, null)).version).toBe(a.version)
    const second = crypto.randomUUID()
    if (directFinish) {
      backend.setSaveFault('dropAfterPut')
      await expect(write('A', second, a.version!)).rejects.toThrow()
    }
    const b = await write('A', second, a.version!)
    expect(b.version).toBe('2')
    await write('B', crypto.randomUUID(), b.version!)
    await expect(write('A', second, a.version!)).rejects.toMatchObject({ replay: true })
    expect(backend.getDrive()).toMatchObject({ version: 3, content: 'B' })
  })

  it('uses 1-RTT direct media PATCH and 1-RTT direct multipart POST without stage on directFinish DO, with idempotent retry on drop', async () => {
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

          // First save creates the file via 1-RTT direct multipart POST without stage.
          const firstMeta = await saveEntry(DATE, { date: DATE, content: contents[0] }, { baseVersion: null })
          expect(backend.getDrive()?.content).toBe(contents[0])
          expect(recordedCalls.some(c => c.url.includes('uploadType=multipart') && c.method === 'POST')).toBe(true)
          expect(recordedCalls.some(c => c.url === '/api/drive/upload' && c.body.includes('"stage"'))).toBe(false)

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

  it('batches generateIds via write-ahead pool with background refill and isolates pools across vault revisions', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 11 }), async createCount => {
        clearCachedFolderId()
        clearFileIdPool()
        const backend = createFakeBackend()
        let generateIdsCalls = 0
        const pendingIdRequests: Promise<unknown>[] = []
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input).includes('/files/generateIds')) {
            generateIdsCalls++
            const p = backend.fetchImpl(input, init)
            pendingIdRequests.push(p)
            return p
          }
          return backend.fetchImpl(input, init)
        }))

        await prepareEntryWrite()
        expect(generateIdsCalls).toBe(1)

        const seenIds = new Set<string>()
        for (let i = 0; i < createCount; i++) {
          backend.remoteDelete()
          const meta = await saveEntry(DATE, { date: DATE, content: `entry-${i}` }, { baseVersion: null })
          expect(seenIds.has(meta.id)).toBe(false)
          seenIds.add(meta.id)
          // Allow any triggered background refill to settle before the next create.
          if (pendingIdRequests.length > 0) await Promise.all(pendingIdRequests.splice(0))
        }
        // Pool size is 5 and background refill triggers at <= 1 remaining:
        // 1..3 creates -> 1 call, 4..8 -> 2 calls, 9..11 -> 3 calls.
        expect(generateIdsCalls).toBe(Math.floor((createCount + 1) / 5) + 1)

        // Rotating the vault revision must not reuse IDs from the previous session's pool.
        await unlockVaultWithKey('pbt-writes-vault-2', new Uint8Array(32).fill(99))
        const callsBefore = generateIdsCalls
        await prepareEntryWrite()
        expect(generateIdsCalls).toBe(callsBefore + 1)

        // Switching accounts must also isolate the pool.
        setActiveAccount(`email:other-${OWNER}`, false, `other-${OWNER}`)
        const callsBeforeAccountSwitch = generateIdsCalls
        await prepareEntryWrite()
        expect(generateIdsCalls).toBe(callsBeforeAccountSwitch + 1)
        setActiveAccount(`email:${OWNER}`, false, OWNER)
      }),
      pbtParams(15),
    )
  }, 30_000)

  it('maintains file ID uniqueness, session isolation, and failure recovery under interleaved pool ops and background refills', async () => {
    type Op =
      | { kind: 'prepare' }
      | { kind: 'prefetch' }
      | { kind: 'create'; failIds: boolean }
      | { kind: 'clear' }
      | { kind: 'rotateVault' }
      | { kind: 'switchAccount' }

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.constant<Op>({ kind: 'prepare' }),
      fc.constant<Op>({ kind: 'prefetch' }),
      fc.boolean().map<Op>(failIds => ({ kind: 'create', failIds })),
      fc.constant<Op>({ kind: 'clear' }),
      fc.constant<Op>({ kind: 'rotateVault' }),
      fc.constant<Op>({ kind: 'switchAccount' }),
    )

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 20 }), async ops => {
        clearCachedFolderId()
        clearFileIdPool()
        let currentSession = 0
        let vaultSeq = 10
        let accountSeq = 0
        let failNextIds = false
        const usedIds = new Set<string>()
        const sessionById = new Map<string, number>()
        let nextSeqId = 1
        const backend = createFakeBackend()
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url.includes('/files/generateIds')) {
            const mintedSession = currentSession
            if (failNextIds) {
              failNextIds = false
              return new Response('transient error', { status: 503 })
            }
            const parsed = new URL(url)
            const count = Math.max(1, Number(parsed.searchParams.get('count') ?? '1'))
            const ids = Array.from({ length: count }, () => {
              const id = `file-s${mintedSession}-${String(nextSeqId++).padStart(6, '0')}`
              sessionById.set(id, mintedSession)
              return id
            })
            return new Response(JSON.stringify({ ids }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          return backend.fetchImpl(input, init)
        }))

        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
        process.on('unhandledRejection', onUnhandled)
        try {
          for (let i = 0; i < ops.length; i++) {
            const op = ops[i]
            switch (op.kind) {
              case 'prepare':
                await prepareEntryWrite()
                break
              case 'prefetch':
                await prefetchFileIds()
                break
              case 'clear':
                clearFileIdPool()
                break
              case 'rotateVault': {
                currentSession++
                vaultSeq++
                backend.resetVaultMetadata()
                await unlockVaultWithKey(`pbt-pool-vault-${vaultSeq}`, new Uint8Array(32).fill(vaultSeq & 0xff))
                break
              }
              case 'switchAccount': {
                currentSession++
                accountSeq++
                backend.resetVaultMetadata()
                const nextOwner = `pbt-pool-${accountSeq}@example.com`
                setActiveAccount(`email:${nextOwner}`, false, nextOwner)
                await unlockVaultWithKey(`pbt-pool-acct-${accountSeq}`, new Uint8Array(32).fill((accountSeq + 50) & 0xff))
                break
              }
              case 'create': {
                failNextIds = op.failIds
                backend.remoteDelete()
                try {
                  const meta = await saveEntry(DATE, { date: DATE, content: `op-${i}` }, { baseVersion: null })
                  expect(usedIds.has(meta.id)).toBe(false)
                  usedIds.add(meta.id)
                  // IDs minted for a prior vault revision or account must never be used.
                  expect(sessionById.get(meta.id)).toBe(currentSession)
                } catch (err) {
                  // Only expected when a synchronous generateIds call fails with 503.
                  expect(err).toBeInstanceOf(DriveHttpError)
                  failNextIds = false
                }
                break
              }
            }
          }
          // After flushing microtasks, a fresh prepare + create after clearing failure flag must succeed.
          failNextIds = false
          await Promise.resolve()
          backend.remoteDelete()
          await prepareEntryWrite()
          const recovered = await saveEntry(DATE, { date: DATE, content: 'recovered' }, { baseVersion: null })
          expect(usedIds.has(recovered.id)).toBe(false)
          expect(sessionById.get(recovered.id)).toBe(currentSession)
          expect(unhandled).toEqual([])
        } finally {
          process.off('unhandledRejection', onUnhandled)
          setActiveAccount(`email:${OWNER}`, false, OWNER)
          await unlockVaultWithKey('pbt-writes-vault', new Uint8Array(32).fill(13))
        }
      }),
      pbtParams(20),
    )
  }, 30_000)

  it('drops a late background refill minted before a vault rotation', async () => {
    clearCachedFolderId()
    clearFileIdPool()
    const backend = createFakeBackend()
    let releaseRefill!: () => void
    const refillGate = new Promise<void>(resolve => { releaseRefill = resolve })
    let batch = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/files/generateIds')) {
        batch++
        const mintedBatch = batch
        if (mintedBatch === 2) await refillGate
        const parsed = new URL(url)
        const count = Math.max(1, Number(parsed.searchParams.get('count') ?? '1'))
        const ids = Array.from({ length: count }, (_, idx) => `file-b${mintedBatch}-id${String(idx).padStart(6, '0')}`)
        return new Response(JSON.stringify({ ids }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return backend.fetchImpl(input, init)
    }))

    await prepareEntryWrite()
    // Consume 4 of 5 IDs; the 4th triggers background refill batch 2.
    for (let i = 0; i < 4; i++) {
      backend.remoteDelete()
      await saveEntry(DATE, { date: DATE, content: `initial-${i}` }, { baseVersion: null })
    }
    expect(batch).toBe(2)

    // Rotate vault while batch 2 is still in flight, then let batch 2 resolve.
    backend.resetVaultMetadata()
    await unlockVaultWithKey('pbt-writes-vault-late-refill', new Uint8Array(32).fill(77))
    releaseRefill()
    await Promise.resolve()

    backend.remoteDelete()
    const afterRotate = await saveEntry(DATE, { date: DATE, content: 'after-rotate' }, { baseVersion: null })
    expect(afterRotate.id.startsWith('file-b3-')).toBe(true)
  })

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

  it('enforces direct-PATCH lease budget fencing and falls back to staged resumable upload on near-expiry or legacy DO', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: WRITE_LEASE_MS + 10_000 }),
        fc.boolean(),
        diaryTextArb,
        diaryTextArb,
        async (elapsedMs, directFinish, staleText, competingText) => {
          fc.pre(staleText !== competingText)
          clearCachedFolderId()
          clearFileIdPool()
          const backend = createFakeBackend({ directFinish })
          const clock = vi.spyOn(Date, 'now').mockImplementation(() => backend.getNow())
          const calls: Array<{ url: string; method: string; body: string }> = []
          vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({ url: String(input), method: init?.method ?? 'GET', body: String(init?.body ?? '') })
            return backend.fetchImpl(input, init)
          }))
          try {
            const initial = await saveEntry(DATE, { date: DATE, content: 'seed' }, { baseVersion: null })
            calls.length = 0

            // Simulate elapsed time (e.g. slow read / tab sleep) between acquire and PATCH dispatch.
            let simulated = false
            backend.setOnMetadataRead(() => {
              if (simulated) return
              simulated = true
              backend.advanceTime(elapsedMs)
              if (elapsedMs >= WRITE_LEASE_MS) {
                // Once the lease has expired on the server, another device commits a newer edit.
                backend.remoteEdit(competingText)
              }
            })

            const expectsDirect = directFinish && elapsedMs + 10_000 + 5_000 <= WRITE_LEASE_MS
            if (elapsedMs >= WRITE_LEASE_MS) {
              // Stale writer MUST be fenced at stage (409) and MUST NEVER overwrite competingText.
              await expect(
                saveEntry(DATE, { date: DATE, content: staleText }, {
                  fileId: initial.id,
                  baseVersion: initial.version!,
                  baseContent: 'seed',
                }),
              ).rejects.toMatchObject({ status: 409 })
              expect(backend.getDrive()?.content).toBe(competingText)
              expect(calls.some(c => c.url.includes('uploadType=media'))).toBe(false)
              expect(calls.some(c => c.url === '/api/drive/upload' && c.body.includes('"stage"'))).toBe(true)
            } else {
              const saved = await saveEntry(DATE, { date: DATE, content: staleText }, {
                fileId: initial.id,
                baseVersion: initial.version!,
                baseContent: 'seed',
              })
              expect(saved.id).toBe(initial.id)
              expect(backend.getDrive()?.content).toBe(staleText)
              expect(calls.some(c => c.url.includes('uploadType=media'))).toBe(expectsDirect)
              expect(calls.some(c => c.url === '/api/drive/upload' && c.body.includes('"stage"'))).toBe(!expectsDirect)
            }
          } finally {
            clock.mockRestore()
          }
        },
      ),
      pbtParams(30),
    )
  }, 30_000)

  it('never writes to an abandoned or trashed folder across arbitrary folder switches and trashes even without WS invalidation', async () => {
    type FolderOp =
      | { kind: 'save'; content: string }
      | { kind: 'switchFolder' }
      | { kind: 'trashFolder' }
    const folderOpArb: fc.Arbitrary<FolderOp> = fc.oneof(
      fc.record({ kind: fc.constant('save' as const), content: fc.stringMatching(/^[a-z0-9 ]{1,16}$/) }),
      fc.constant<FolderOp>({ kind: 'switchFolder' }),
      fc.constant<FolderOp>({ kind: 'trashFolder' }),
    )
    await fc.assert(
      fc.asyncProperty(fc.array(folderOpArb, { minLength: 2, maxLength: 10 }), async ops => {
        clearCachedFolderId()
        clearFileIdPool()
        const backend = createFakeBackend()
        let invalidate409Count = 0
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const res = await backend.fetchImpl(input, init)
          if (String(input) === '/api/drive/folders' && res.status === 409) invalidate409Count++
          return res
        }))

        let knownFileId: string | undefined
        let knownVersion: string | null = null
        let knownContent: string | null = null

        for (const op of ops) {
          if (op.kind === 'switchFolder') {
            // Deliberately do NOT call clearCachedFolderId() to simulate missed FOLDER_CHANGED WS.
            backend.switchFolder()
          } else if (op.kind === 'trashFolder') {
            backend.trashCurrentFolder()
          } else {
            try {
              const meta = await saveEntry(DATE, { date: DATE, content: op.content }, {
                fileId: knownFileId,
                baseVersion: knownVersion,
                baseContent: knownContent,
              })
              knownFileId = meta.id
              knownVersion = meta.version ?? null
              knownContent = op.content
              const currentFolder = backend.getFolderId()!
              expect(backend.isFolderTrashed(currentFolder)).toBe(false)
              expect(backend.getDrive()?.folderId).toBe(currentFolder)
              expect(backend.getDrive()?.content).toBe(op.content)
            } catch (err) {
              // When the previously known file lived in a switched or trashed folder,
              // saveEntry refuses to silently recreate it and surfaces SaveConflictError(null).
              expect(err).toBeInstanceOf(SaveConflictError)
              knownFileId = undefined
              knownVersion = null
              knownContent = null
            }
          }
        }
        // Invalidate must never race an active write lease.
        expect(invalidate409Count).toBe(0)
      }),
      pbtParams(25),
    )
  }, 30_000)

  it('aborts waiting on an in-flight prefetch without cancelling another waiter', async () => {
    clearCachedFolderId()
    clearFileIdPool()
    const backend = createFakeBackend()
    let releaseIds!: () => void
    const idsGate = new Promise<void>(resolve => { releaseIds = resolve })
    let generateIdsCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/files/generateIds')) {
        generateIdsCalls++
        await idsGate
      }
      return backend.fetchImpl(input, init)
    }))

    const backgroundPrefetch = prefetchFileIds()
    const callerAbort = new AbortController()
    const abortedSave = saveEntry(DATE, { date: DATE, content: 'aborted' }, {
      baseVersion: null,
      signal: callerAbort.signal,
    })

    // Wait until saveEntry reaches the shared generateIds request, then abort only saveEntry.
    await vi.waitFor(() => expect(generateIdsCalls).toBe(1))
    callerAbort.abort()
    await expect(abortedSave).rejects.toMatchObject({ name: 'AbortError' })

    // Releasing the shared fetch still populates the pool for the background prefetch.
    releaseIds()
    await backgroundPrefetch
    const created = await saveEntry(DATE, { date: DATE, content: 'after-abort' }, { baseVersion: null })
    expect(created.id).toMatch(/^file-id-/)
    expect(generateIdsCalls).toBe(1)
  })
})
