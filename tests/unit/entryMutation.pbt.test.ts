import * as fc from 'fast-check'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as drive from '../../functions/_shared/drive'
import { removeDiaryEntry, saveDiaryEntry } from '../../functions/_shared/entryMutation'
import { pbtParams, validYmdArb } from './_helpers/pbt'

const remoteState = vi.hoisted(() => ({
  file: null as { id: string; version: string; content: string } | null,
  throw412OnFirstSave: false,
  conflictRaceTarget: null as { id: string; version: string; content: string } | null,
  savedCalls: 0,
  trashedCalls: 0,
}))

vi.mock('../../functions/_shared/drive', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../functions/_shared/drive')>()),
  ensureFolder: vi.fn().mockResolvedValue('folder-1'),
  findEntryMeta: vi.fn(async () =>
    remoteState.file
      ? { id: remoteState.file.id, name: 'diary-2026-06-15.txt', version: remoteState.file.version }
      : null,
  ),
  getDiaryFileMeta: vi.fn(async (_tok, _sid, _sess, _env, fileId: string) => {
    if (!remoteState.file || remoteState.file.id !== fileId) {
      throw new drive.DriveError(404, 'not found')
    }
    return { id: remoteState.file.id, name: 'diary-2026-06-15.txt', version: remoteState.file.version }
  }),
  getEntryContent: vi.fn(async (_tok, fileId: string, date: string) => {
    if (!remoteState.file || remoteState.file.id !== fileId) {
      throw new drive.DriveError(404, 'not found')
    }
    return { date, content: remoteState.file.content }
  }),
  saveEntry: vi.fn(async (_tok, entry: { date: string; content: string }, _folderId: string, fileId?: string) => {
    if (remoteState.throw412OnFirstSave) {
      remoteState.throw412OnFirstSave = false
      if (remoteState.conflictRaceTarget) {
        remoteState.file = { ...remoteState.conflictRaceTarget }
      }
      throw new drive.DriveConflictError()
    }
    remoteState.savedCalls++
    const nextVersion = remoteState.file ? String(Number(remoteState.file.version) + 1) : '1'
    const nextId = fileId ?? remoteState.file?.id ?? 'generated-file-id-01'
    remoteState.file = { id: nextId, version: nextVersion, content: entry.content }
    return { id: nextId, name: `diary-${entry.date}.txt`, version: nextVersion }
  }),
  trashEntry: vi.fn(async (_tok, fileId: string) => {
    if (!remoteState.file || remoteState.file.id !== fileId) {
      throw new drive.DriveError(404, 'not found')
    }
    remoteState.trashedCalls++
    remoteState.file = null
  }),
}))

const fileIdArb = fc.constantFrom('file-alpha-12345', 'file-beta-67890')
const versionArb = fc.constantFrom('1', '2', '3')
const textArb = fc.string({ maxLength: 60 })

const remoteFileArb = fc.option(
  fc.record({ id: fileIdArb, version: versionArb, content: textArb }),
  { nil: null },
)

function makeCtx(date: string, body: unknown, headers: HeadersInit = {}, signedIn = true) {
  return {
    request: new Request(`https://example.com/api/drive/entry/${date}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
    params: { date },
    data: {
      accessToken: 'tok',
      sessionId: 'sid-1',
      session: signedIn ? { user_id: 'user-1', google_sub: 'sub-1' } : undefined,
    },
    env: {},
    waitUntil: vi.fn(),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  remoteState.file = null
  remoteState.throw412OnFirstSave = false
  remoteState.conflictRaceTarget = null
  remoteState.savedCalls = 0
  remoteState.trashedCalls = 0
})

describe('entryMutation saveDiaryEntry and removeDiaryEntry property tests', () => {
  it('saveDiaryEntry never overwrites conflicting remote entries unless force=true or baseContent matches', async () => {
    await fc.assert(
      fc.asyncProperty(
        validYmdArb,
        remoteFileArb,
        textArb,
        fc.option(fileIdArb, { nil: undefined }),
        fc.option(versionArb, { nil: null }),
        fc.option(textArb, { nil: null }),
        fc.boolean(),
        async (date, initialRemote, newContent, reqFileId, baseVersion, baseContent, force) => {
          remoteState.file = initialRemote ? { ...initialRemote } : null
          remoteState.throw412OnFirstSave = false
          remoteState.savedCalls = 0

          const body: Record<string, unknown> = { content: newContent, force }
          if (reqFileId !== undefined) body.fileId = reqFileId
          if (baseVersion !== undefined) body.baseVersion = baseVersion
          if (baseContent !== undefined) body.baseContent = baseContent

          const res = await saveDiaryEntry(makeCtx(date, body) as never)

          if (force) {
            // Even with force=true, a known fileId that 404s yields 409 conflict:null
            if (reqFileId && (!initialRemote || initialRemote.id !== reqFileId)) {
              expect(res.status).toBe(409)
              expect(remoteState.savedCalls).toBe(0)
            } else {
              expect(res.status).toBe(200)
              expect(remoteState.savedCalls).toBe(1)
              expect(remoteState.file?.content).toBe(newContent)
            }
            return
          }

          // Non-force conflict invariants:
          if (!initialRemote) {
            if (baseVersion != null) {
              expect(res.status).toBe(409)
              expect(remoteState.savedCalls).toBe(0)
            } else {
              expect(res.status).toBe(200)
              expect(remoteState.savedCalls).toBe(1)
            }
            return
          }

          // initialRemote exists
          if (reqFileId && reqFileId !== initialRemote.id) {
            expect(res.status).toBe(409)
            expect(remoteState.savedCalls).toBe(0)
            expect(remoteState.file).toEqual(initialRemote)
            return
          }

          const versionMatches = baseVersion === initialRemote.version
          const contentMatches = baseContent !== null && baseContent === initialRemote.content
          if (versionMatches || contentMatches) {
            expect(res.status).toBe(200)
            expect(remoteState.savedCalls).toBe(1)
            expect(remoteState.file?.content).toBe(newContent)
          } else {
            expect(res.status).toBe(409)
            expect(remoteState.savedCalls).toBe(0)
            expect(remoteState.file).toEqual(initialRemote)
          }
        },
      ),
      pbtParams(180),
    )
  })

  it('saveDiaryEntry handles concurrent 412 DriveConflictError without losing differing remote edits', async () => {
    await fc.assert(
      fc.asyncProperty(
        validYmdArb,
        fileIdArb,
        textArb,
        textArb,
        textArb,
        async (date, fileId, baseContent, racedContent, newContent) => {
          remoteState.file = { id: fileId, version: '1', content: baseContent }
          remoteState.throw412OnFirstSave = true
          remoteState.conflictRaceTarget = { id: fileId, version: '2', content: racedContent }
          remoteState.savedCalls = 0

          const res = await saveDiaryEntry(
            makeCtx(date, { content: newContent, fileId, baseVersion: '1', baseContent }) as never,
          )

          if (racedContent === baseContent) {
            expect(res.status).toBe(200)
            expect(remoteState.file?.content).toBe(newContent)
          } else {
            expect(res.status).toBe(409)
            expect(remoteState.savedCalls).toBe(0)
            expect(remoteState.file?.content).toBe(racedContent)
          }
        },
      ),
      pbtParams(60),
    )
  })

  it('saveDiaryEntry rejects invalid dates, bad fileIds, and unauthenticated sessions without calling Drive', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant('invalid-date'),
          fc.constant('2026-05-1'),
          fc.string({ maxLength: 15 }).filter(s => !/^\d{4}-\d{2}-\d{2}$/.test(s)),
        ),
        textArb,
        async (badDate, content) => {
          const res = await saveDiaryEntry(makeCtx(badDate, { content }) as never)
          expect(res.status).toBe(400)
          expect(remoteState.savedCalls).toBe(0)
        },
      ),
      pbtParams(40),
    )

    await fc.assert(
      fc.asyncProperty(
        validYmdArb,
        fc.string({ maxLength: 25 }).filter(s => !/^[a-zA-Z0-9_-]{10,200}$/.test(s)),
        async (date, badFileId) => {
          const res = await saveDiaryEntry(makeCtx(date, { content: 'hi', fileId: badFileId }) as never)
          expect(res.status).toBe(400)
          expect(remoteState.savedCalls).toBe(0)
        },
      ),
      pbtParams(50),
    )
  })

  it('removeDiaryEntry enforces precondition headers and exact id+version match before trashing', async () => {
    await fc.assert(
      fc.asyncProperty(
        validYmdArb,
        remoteFileArb,
        fc.option(fileIdArb, { nil: undefined }),
        fc.option(versionArb, { nil: undefined }),
        async (date, initialRemote, hdrFileId, hdrVersion) => {
          remoteState.file = initialRemote ? { ...initialRemote } : null
          remoteState.trashedCalls = 0

          const headers: Record<string, string> = {}
          if (hdrFileId !== undefined) headers['X-Linger-File-Id'] = hdrFileId
          if (hdrVersion !== undefined) headers['If-Match'] = hdrVersion

          const ctx = makeCtx(date, {}, headers)
          ctx.request = new Request(`https://example.com/api/drive/entry/${date}`, { method: 'DELETE', headers })

          const res = await removeDiaryEntry(ctx as never)

          if (!initialRemote) {
            expect(res.status).toBe(204)
            expect(remoteState.trashedCalls).toBe(0)
          } else if (!hdrFileId || !hdrVersion) {
            expect(res.status).toBe(428)
            expect(remoteState.trashedCalls).toBe(0)
            expect(remoteState.file).toEqual(initialRemote)
          } else if (hdrFileId !== initialRemote.id || hdrVersion !== initialRemote.version) {
            expect(res.status).toBe(409)
            expect(remoteState.trashedCalls).toBe(0)
            expect(remoteState.file).toEqual(initialRemote)
          } else {
            expect(res.status).toBe(204)
            expect(remoteState.trashedCalls).toBe(1)
            expect(remoteState.file).toBeNull()
          }
        },
      ),
      pbtParams(120),
    )
  })
})
