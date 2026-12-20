import { driveChecksum } from './helpers/driveChecksum'
import { useState, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { useDiary, EntryConflictError } from '../src/hooks/useDiary'
import { confirmLegacyUpgrade, getDatabaseNotice, putCached, putDraft, subscribeDatabaseNotice } from '../src/lib/diaryCache'
import { getAllDrafts } from '../src/lib/draftStorage'
import { setActiveAccount } from '../src/lib/accountSession'
import { clearVaultKey, unlockVaultWithKey } from '../src/lib/passkeyVault'
import type { CachedEntry } from '../src/lib/diaryCache'
import type { DiaryExportResult, LoadedDiaryEntry } from '../src/types'
import type { ImportResult } from '../src/hooks/useDiary'
import { setOAuthCredentials } from '../src/lib/oauthCredentials'
import { clearCachedFolderId } from '../src/api/driveEntries'
import { mockUploadUrl } from './helpers/mockGoogleDrive'
import { todayYmd } from '../src/utils/date'

subscribeDatabaseNotice(() => { if (getDatabaseNotice() === 'confirm-upgrade') queueMicrotask(confirmLegacyUpgrade) })

type FetchCall = { url: string; method: string; body?: string }
type QueuedResponse = { status: number; body: unknown; delayMs?: number }

const fetchCalls: FetchCall[] = []
const queue: QueuedResponse[] = []
const issuedIds = new WeakSet<QueuedResponse>()
const contentById = new Map<string, string>()
const pendingReads = new Map<string, Promise<void>>()
let writing: QueuedResponse | undefined
let startupToday: QueuedResponse | undefined
let startupList: QueuedResponse | undefined
const evictedCalls: string[][] = []
let currentEmail: string | null = 'user@example.com'
let _setSelectedDate: ((date: string | undefined) => void) | null = null

const normalizeDriveFile = (file: Record<string, unknown>) => ({
  mimeType: 'text/plain',
  parents: ['folder-1'],
  trashed: false,
  ...file,
})

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input)
  const body = typeof init?.body === 'string' ? init.body : undefined
  if (url === '/api/drive/folders?current=1') {
    return Response.json({ folderId: 'folder-1' })
  }
  if (url.startsWith('https://www.googleapis.com/drive/v3/changes/startPageToken')) {
    return Response.json({ startPageToken: 'tok-start' })
  }
  const parsedUrl = new URL(url, window.location.origin)
  if (url === '/api/drive/upload') {
    const command = JSON.parse(body!)
    if (command.action === 'acquire') {
      fetchCalls.push({ url, method: 'POST', body })
      const response = queue.shift()
      if (!response) throw new Error('Offline')
      if (response.delayMs) await new Promise(r => setTimeout(r, response.delayMs))
      if (![200, 409].includes(response.status)) return Response.json(response.body, { status: response.status })
      writing = response
    }
    if (command.action === 'finish' || command.action === 'release') writing = undefined
    return Response.json({ status: 'ok', lease: crypto.randomUUID() })
  }
  if (parsedUrl.origin === 'https://www.googleapis.com' && parsedUrl.pathname === '/drive/v3/files/generateIds') {
    // Prefetch can precede acquire. Only acquire consumes the queued save response.
    const response = writing ?? queue[0]
    const id = (response?.body as { id?: string } | undefined)?.id
    if (!id || issuedIds.has(response)) return Response.json({ ids: [] })
    issuedIds.add(response)
    return Response.json({ ids: [id] })
  }
  if (writing && parsedUrl.origin === 'https://www.googleapis.com') {
    const meta = writing.body as { id: string; conflict?: LoadedDiaryEntry; version: string }
    if (parsedUrl.pathname.startsWith('/upload/drive/')) {
      if (init?.method === 'PUT') return Response.json(meta)
      return new Response(null, { headers: { Location: mockUploadUrl('session') } })
    }
    if (!parsedUrl.searchParams.has('alt') && !parsedUrl.pathname.endsWith('/folder-1')) {
      const list = parsedUrl.pathname.endsWith('/files')
      if (meta.conflict) {
        const { meta: remote, entry } = meta.conflict
        contentById.set(remote.id, entry.content)
        const file = normalizeDriveFile({ ...remote })
        return Response.json(list ? { files: [file] } : file)
      }
      if (list) return Response.json({ files: [] })
      return Response.json(normalizeDriveFile({ ...meta, version: String(Number(meta.version) - 1) }))
    }
  }

  if (parsedUrl.origin === 'https://www.googleapis.com' && parsedUrl.pathname.startsWith('/drive/v3/files/')) {
    const id = decodeURIComponent(parsedUrl.pathname.slice('/drive/v3/files/'.length))
    if (id === 'folder-1' && parsedUrl.searchParams.has('fields')) {
      return Response.json({ id: 'folder-1', name: 'linger_diary', mimeType: 'application/vnd.google-apps.folder', trashed: false })
    }
    if (init?.method === 'PATCH') {
      return Response.json({ id })
    }
    if (parsedUrl.searchParams.get('alt') === 'media') {
      await pendingReads.get(id)
      const text = contentById.get(id)
      return new Response(text, { status: text === undefined ? 404 : 200 })
    }
    if (parsedUrl.searchParams.has('fields')) {
      const dateMatch = id.match(/^file-(\d{4}-\d{2}-\d{2})$/)
      fetchCalls.push({ url, method: 'GET', body: dateMatch ? JSON.stringify({ date: dateMatch[1] }) : undefined })
      let releaseRead!: () => void
      const readGate = new Promise<void>(resolve => { releaseRead = resolve })
      pendingReads.set(id, readGate)
      try {
        const resp = dateMatch?.[1] === todayYmd() && startupToday
          ? (() => { const r = startupToday; startupToday = undefined; return r })()
          : queue.shift()
        if (!resp) throw new Error(`Unexpected fetch: ${url}`)
        if (resp.delayMs) await new Promise(r => setTimeout(r, resp.delayMs))
        if (resp.status === 200) {
          const loaded = resp.body as LoadedDiaryEntry
          contentById.set(loaded.meta.id, loaded.entry.content)
          return Response.json(normalizeDriveFile({ ...loaded.meta, sha256Checksum: await driveChecksum(loaded.entry.content) }))
        }
        return Response.json(resp.body ?? null, { status: resp.status })
      } finally {
        releaseRead()
        if (pendingReads.get(id) === readGate) pendingReads.delete(id)
      }
    }
  }

  if (parsedUrl.origin === 'https://www.googleapis.com' && parsedUrl.pathname === '/drive/v3/files') {
    const q = parsedUrl.searchParams.get('q') ?? ''
    const dateMatch = q.match(/name='diary-(\d{4}-\d{2}-\d{2})\.(?:md|txt)'/)
    if (dateMatch) {
      fetchCalls.push({ url, method: 'GET', body: JSON.stringify({ date: dateMatch[1] }) })
      const resp = dateMatch[1] === todayYmd() && startupToday
        ? (() => { const r = startupToday; startupToday = undefined; return r })()
        : queue.shift()
      if (!resp) throw new Error(`Unexpected fetch: ${url}`)
      if (resp.delayMs) await new Promise(r => setTimeout(r, resp.delayMs))
      if (resp.status === 404) return Response.json({ files: [] })
      if (resp.status === 200) {
        const loaded = resp.body as LoadedDiaryEntry
        contentById.set(loaded.meta.id, loaded.entry.content)
        return Response.json({ files: [normalizeDriveFile({ ...loaded.meta, sha256Checksum: await driveChecksum(loaded.entry.content) })] })
      }
      return Response.json(resp.body ?? null, { status: resp.status })
    }
    fetchCalls.push({ url, method: 'GET', body })
    const resp = !q.includes('fullText contains') && startupList
      ? (() => { const r = startupList; startupList = undefined; return r })()
      : queue.shift()
    if (!resp) throw new Error(`Unexpected fetch: ${url}`)
    if (resp.delayMs) await new Promise(r => setTimeout(r, resp.delayMs))
    if (resp.status === 200 && resp.body && typeof resp.body === 'object' && 'files' in resp.body) {
      const files = ((resp.body as { files?: Array<Record<string, unknown>> }).files ?? []).map(normalizeDriveFile)
      return Response.json({ ...(resp.body as Record<string, unknown>), files })
    }
    return Response.json(resp.body ?? null, { status: resp.status })
  }

  fetchCalls.push({ url, method: String(init?.method ?? 'GET'), body })
  const resp = queue.shift()
  if (!resp) throw new Error(`Unexpected fetch: ${String(input)}`)
  if (resp.delayMs) {
    await new Promise(r => setTimeout(r, resp.delayMs))
  }
  if (resp.status === 304) return new Response(null, { status: 304 })
  return Response.json(resp.body ?? null, { status: resp.status })
}

type SaveFn = (date: string, content: string, baseVersion: string | null, force?: boolean, baseContent?: string | null) => Promise<LoadedDiaryEntry>
type GetContentFn = (date: string, options?: { forceNetwork?: boolean; background?: boolean }) => Promise<LoadedDiaryEntry | null>
type SearchFn = (query: string) => Promise<{ results: { date: string; snippet: string }[]; unindexedCount: number; totalCount: number }>
type ExportAllFn = (onProgress?: (done: number, total: number) => void) => Promise<DiaryExportResult>
type ImportAllFn = (entries: { date: string; content: string }[], onProgress?: (done: number, total: number) => void) => Promise<ImportResult>
let _save: SaveFn | null = null
let _getContent: GetContentFn | null = null
let _search: SearchFn | null = null
let _exportAll: ExportAllFn | null = null
let _importAll: ImportAllFn | null = null
let _refreshEntries: (() => Promise<boolean>) | null = null
let _retryPendingSave: (() => Promise<LoadedDiaryEntry | null>) | null = null
let expiredCount = 0
let progressCalls: { done: number; total: number }[] = []

function Harness() {
  const [selectedDate, setSelectedDate] = useState<string | undefined>(undefined)

  useEffect(() => { _setSelectedDate = setSelectedDate }, [])

  const diary = useDiary('signedIn', currentEmail, () => { expiredCount++ }, (dates) => {
    evictedCalls.push([...dates])
  }, selectedDate)

  useEffect(() => {
    _save = diary.save
    _getContent = diary.getContent
    _search = diary.search
    _exportAll = progress => diary.exportAll(diary.dates, progress)
    _importAll = diary.importAll
    _refreshEntries = diary.refreshEntries
    _retryPendingSave = diary.retryPendingSave
  })

  return (
    <div
      id={diary.loading ? 'harness-loading' : 'harness-ready'}
      data-dates={diary.dates.join(',')}
    >
      {diary.loading ? 'loading' : 'ready'}
    </div>
  )
}

const root = createRoot(document.getElementById('root') as HTMLElement)

window.diaryHarness = {
  q: (...responses) => queue.push(...responses),
  calls: () => [...fetchCalls],
  clearCalls: () => fetchCalls.splice(0),
  start: async () => {
    clearCachedFolderId()
    // The initial list and today read can arrive in either order, or today's
    // read can be served by cache. Keep their fixtures separate from the FIFO.
    if (queue[0]?.status === 404 && queue[1]?.status === 200) {
      startupToday = queue.shift()
      startupList = queue.shift()
    }
    if (currentEmail) {
      setOAuthCredentials({ accessToken: 'harness-token', idToken: 'harness-id', expiresAt: Date.now() + 60 * 60 * 1000 })
      await unlockVaultWithKey(`harness:${currentEmail}`, new Uint8Array(32).fill(17))
      setActiveAccount(`email:${encodeURIComponent(currentEmail)}`, false, currentEmail)
    } else {
      clearVaultKey()
      setActiveAccount(null)
    }
    root.render(<Harness />)
  },
  save: async (date, content, baseVersion, force, baseContent) => {
    if (!_save) throw new Error('harness not started')
    try {
      const result = await _save(date, content, baseVersion, force, baseContent)
      return { ok: true, result }
    } catch (e) {
      if (e instanceof EntryConflictError) {
        return { ok: false, conflict: e.remote, error: 'conflict' }
      }
      return { ok: false, conflict: null, error: String(e) }
    }
  },
  triggerGetContent: async (date, options) => {
    if (!_getContent) throw new Error('harness not started')
    return _getContent(date, options)
  },
  search: async (query) => {
    if (!_search) throw new Error('harness not started')
    return _search(query)
  },
  exportAll: async () => {
    if (!_exportAll) throw new Error('harness not started')
    progressCalls = []
    return _exportAll((done, total) => progressCalls.push({ done, total }))
  },
  importAll: async (entries) => {
    if (!_importAll) throw new Error('harness not started')
    progressCalls = []
    try {
      const result = await _importAll(entries, (done, total) => progressCalls.push({ done, total }))
      return { ok: true, result }
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  },
  refreshEntries: async () => {
    if (!_refreshEntries) throw new Error('harness not started')
    await _refreshEntries()
  },
  retryPendingSave: async () => {
    if (!_retryPendingSave) throw new Error('harness not started')
    try {
      const result = await _retryPendingSave()
      return { ok: true, result }
    } catch (e) {
      if (e instanceof EntryConflictError) {
        return { ok: false, conflict: e.remote, error: 'conflict' }
      }
      return { ok: false, conflict: null, error: String(e) }
    }
  },
  progressCalls: () => [...progressCalls],
  resetFolderState: () => {
    clearCachedFolderId()
    contentById.clear()
    writing = undefined
    queue.splice(0)
    startupToday = undefined
    startupList = undefined
    fetchCalls.splice(0)
    progressCalls = []
  },
  expiredCalls: () => expiredCount,
  clearExpiredCalls: () => { expiredCount = 0 },
  evictedCalls: () => evictedCalls.map(d => [...d]),
  clearEvictedCalls: () => { evictedCalls.splice(0) },
  setEmail: (e: string | null) => { currentEmail = e },
  setSelectedDate: (date: string | undefined) => { _setSelectedDate?.(date) },
  seedLocalStorageUser: (u: string | null) => {
    if (u === null) localStorage.removeItem('linger_session_user')
    else localStorage.setItem('linger_session_user', u)
  },
  seedIdb: async (entries: { owner?: string; date: string; meta: unknown; content?: unknown; snippet?: string }[]) => {
    await Promise.all(entries.map(e => putCached(e as CachedEntry)))
  },
  seedDrafts: async (drafts) => {
    const owner = currentEmail ?? undefined
    await Promise.all(drafts.map(d => putDraft({ ...d, owner })))
  },
  getDrafts: () => getAllDrafts(currentEmail ?? undefined),
}
