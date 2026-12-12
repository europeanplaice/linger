import type { BrowserContext, Page, Request as PlaywrightRequest } from '@playwright/test'

const origin = 'https://www.googleapis.com'

export function mockUploadUrl(operationId: string): string {
  return `${origin}/upload/drive/v3/files?upload_id=${encodeURIComponent(operationId)}`
}

export interface DirectDriveEntryFixture {
  id: string
  name: string
  version?: string
  modifiedTime?: string
  content?: string
}

export async function mockGoogleDrive(
  target: Page | BrowserContext,
  options: {
    folderId?: string
    entries?: DirectDriveEntryFixture[] | (() => DirectDriveEntryFixture[])
    lookupEntry?: (date: string, request: PlaywrightRequest) => Promise<DirectDriveEntryFixture | null> | DirectDriveEntryFixture | null
    preferences?: () => unknown
    milestones?: unknown[] | (() => unknown[] | undefined)
    read?: (fileId: string) => string | undefined
    save?: (operationId: string, content: string) => void
    search?: (query: string) => Array<{ id: string; name: string; version?: string }>
    createFile?: (body: string) => { id: string; name: string; version?: string }
    updateFile?: (fileId: string, body: string) => { id: string; name: string; version?: string }
    trashFile?: (fileId: string) => void
  } = {},
): Promise<void> {
  const folderId = options.folderId ?? 'folder-1'
  const resolveEntries = () => (typeof options.entries === 'function' ? options.entries() : options.entries)
  const resolveMilestones = () => (typeof options.milestones === 'function' ? options.milestones() : options.milestones)
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Upload-Content-Type, X-Upload-Content-Length, Content-Range',
    'Access-Control-Expose-Headers': 'Location',
  }

  const sessions = new Map<string, { id: string; name: string }>()
  await target.route(/^https:\/\/www\.googleapis\.com\/(?:drive|upload\/drive)\/v3\/(?:files|changes)(?:[/?]|$)/, async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: corsHeaders })

    if (url.pathname === '/drive/v3/files/generateIds' && url.searchParams.has('type')) {
      return route.fulfill({ headers: corsHeaders, json: { ids: ['file-123456'] } })
    }
    if (url.searchParams.get('uploadType') === 'resumable') {
      const id = url.pathname.split('/').pop()!
      const operation = crypto.randomUUID()
      const existing = resolveEntries()?.find(file => file.id === id)
      sessions.set(operation, request.method() === 'POST' ? request.postDataJSON()
        : { id, name: existing?.name ?? 'diary-' + id.slice(-10) + '.txt' })
      return route.fulfill({ headers: { ...corsHeaders, Location: mockUploadUrl(operation) } })
    }
    if (url.pathname === '/drive/v3/files/generateIds' && options.preferences) {
      return route.fulfill({ status: 200, headers: corsHeaders, json: { ids: ['settings-1'] } })
    }
    if (url.pathname === '/drive/v3/changes/startPageToken') {
      return route.fulfill({ status: 200, headers: corsHeaders, json: { startPageToken: 'tok-start' } })
    }
    if (url.pathname === '/drive/v3/changes') {
      return route.fulfill({ status: 200, headers: corsHeaders, json: { changes: [], newStartPageToken: 'tok-next' } })
    }

    if (request.method() === 'PUT' && url.searchParams.has('upload_id')) {
      const operation = url.searchParams.get('upload_id')!
      const meta = sessions.get(operation)!
      options.save?.(meta.id, request.postData() ?? '')
      return route.fulfill({ headers: corsHeaders, json: { ...meta, version: '2' } })
    }
    if (request.method() === 'POST' && options.createFile && url.pathname === '/upload/drive/v3/files') {
      const meta = options.createFile(request.postData() ?? '')
      return route.fulfill({ status: 200, headers: corsHeaders, json: meta })
    }
    if (request.method() === 'PATCH' && options.updateFile && url.pathname.startsWith('/upload/drive/v3/files/')) {
      const fileId = decodeURIComponent(url.pathname.split('/').pop()!)
      const meta = options.updateFile(fileId, request.postData() ?? '')
      return route.fulfill({ status: 200, headers: corsHeaders, json: meta })
    }
    if (request.method() === 'POST' && url.pathname === '/drive/v3/files') {
      return route.fulfill({ status: 200, headers: corsHeaders, json: { id: folderId, name: 'linger_diary', mimeType: 'application/vnd.google-apps.folder' } })
    }
    if (request.method() === 'PATCH' && url.pathname.startsWith('/drive/v3/files/')) {
      const fileId = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length))
      const payload = request.postDataJSON() as { trashed?: boolean; name?: string } | null
      if (payload?.trashed) options.trashFile?.(fileId)
      return route.fulfill({ status: 200, headers: corsHeaders, json: { id: fileId, trashed: payload?.trashed } })
    }
    if (request.method() === 'GET' && url.pathname === '/drive/v3/files') {
      const q = url.searchParams.get('q') ?? ''
      const currentEntries = resolveEntries()
      const currentMilestones = resolveMilestones()
      if (q.includes("name='settings.json'")) {
        const files = options.preferences?.() ? [{ id: 'settings-1', name: 'settings.json' }] : []
        return route.fulfill({ status: 200, headers: corsHeaders, json: { files } })
      }
      if (options.search && (q.includes('fullText contains') || !currentEntries)) {
        const files = options.search(q).map(f => ({ mimeType: 'text/plain', parents: [folderId], trashed: false, ...f }))
        return route.fulfill({ status: 200, headers: corsHeaders, json: { files } })
      }
      if (q.includes("name='milestones.json'")) {
        const files = currentMilestones ? [{ id: 'milestones-file-1', name: 'milestones.json' }] : []
        return route.fulfill({ status: 200, headers: corsHeaders, json: { files } })
      }
      const dateMatch = q.match(/name='diary-(\d{4}-\d{2}-\d{2})\.(?:md|txt)'/)
      if (dateMatch) {
        const d = dateMatch[1]
        const found = options.lookupEntry
          ? await options.lookupEntry(d, request)
          : currentEntries?.find(e => e.name === `diary-${d}.txt` || e.name === `diary-${d}.md`)
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          json: {
            files: found
              ? [{ id: found.id, name: found.name, version: found.version ?? '1', modifiedTime: found.modifiedTime, mimeType: 'text/plain', parents: [folderId], trashed: false }]
              : [],
          },
        })
      }
      if (currentEntries) {
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          json: {
            files: currentEntries.map(e => ({
              id: e.id,
              name: e.name,
              version: e.version ?? '1',
              modifiedTime: e.modifiedTime,
              mimeType: 'text/plain',
              parents: [folderId],
              trashed: false,
            })),
          },
        })
      }
      return route.fulfill({ status: 200, headers: corsHeaders, json: { files: [] } })
    }
    if (request.method() === 'GET' && url.pathname.startsWith('/drive/v3/files/')) {
      const fileId = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length))
      const currentEntries = resolveEntries()
      const currentMilestones = resolveMilestones()
      if (url.searchParams.get('alt') === 'media') {
        if (fileId === 'settings-1' && options.preferences) {
          return route.fulfill({ status: 200, headers: corsHeaders, json: options.preferences() })
        }
        if (fileId === 'milestones-file-1' && currentMilestones) {
          return route.fulfill({ status: 200, headers: corsHeaders, json: currentMilestones })
        }
        const entryFromList = currentEntries?.find(e => e.id === fileId)?.content
        const body = options.read?.(fileId) ?? entryFromList
        if (body !== undefined) return route.fulfill({ body, headers: corsHeaders, contentType: 'text/plain; charset=utf-8' })
        return route.fulfill({ status: 404, headers: corsHeaders })
      }
      if (fileId === folderId) {
        return route.fulfill({ status: 200, headers: corsHeaders, json: { id: folderId, name: 'linger_diary', mimeType: 'application/vnd.google-apps.folder', trashed: false } })
      }
      const listed = currentEntries?.find(e => e.id === fileId)
      if (listed) {
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          json: { id: listed.id, name: listed.name, version: listed.version ?? '1', modifiedTime: listed.modifiedTime, mimeType: 'text/plain', parents: [folderId], trashed: false },
        })
      }
      const dateMatch = fileId.match(/(\d{4}-\d{2}-\d{2})/)
      if (dateMatch && options.read?.(fileId) !== undefined) {
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          json: { id: fileId, name: `diary-${dateMatch[1]}.txt`, version: '1', mimeType: 'text/plain', parents: [folderId], trashed: false },
        })
      }
      return route.fulfill({ status: 404, headers: corsHeaders })
    }
    return route.fulfill({ status: 404, headers: corsHeaders })
  })
}
