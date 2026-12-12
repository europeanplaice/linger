import { DurableObject } from 'cloudflare:workers'
import type { DiaryFolderSelection, DiaryMutationInput, DiaryUploadInput, DiaryUploadResult, DiaryWriterAuth, PreferenceWriteInput, PreferenceWriteResult } from '../../../functions/_shared/diaryWriter'
import { DIARY_UPLOAD_URL, DIARY_WS_SESSION_HEADER, DIARY_WS_TICKET_HEADER, DIARY_WS_TICKET_TTL_SECONDS, DIARY_WS_URL, diaryUploadResponse } from '../../../functions/_shared/diaryWriter'
import { activePasskeySessionHandles, durableSessionHandle } from '../../../functions/_shared/authStore'
import type { BackfillProgress, BulkOperation, DiaryFolderSharing, DiarySocketClientMessage, DiarySocketEvent, DiarySyncChange } from '../../../src/types'
import { removeDiaryEntry, saveDiaryEntry } from '../../../functions/_shared/entryMutation'
import { mirrorCurrentEntry, mirrorEntryDelete, mirrorEntrySave } from '../../../functions/_shared/s3Settings'
import { beginEntryUpload, cancelEntryUpload, DriveConflictError, DriveError, ensureFolder, entryUploadStatus, findEntryMeta, generateFileIds, getDiaryFileMeta, getEntryContent, getEntryMeta, saveEntry } from '../../../functions/_shared/drive'
import type { DiaryEntry, DriveFileMeta } from '../../../functions/_shared/drive'
import { invalidateFolderScopedS3Cache, jsonResponse, saveSession } from '../../../functions/_shared/session'
import type { SessionData } from '../../../functions/_shared/session'
import { authorizedSession } from './runtime'
import type { WorkflowEnv } from './types'
import { openVaultValue, sealVaultValue, vaultLookupKey } from '../../../functions/_shared/vaultCrypto'

const PREFERENCE_WRITE_KEY = 'preferences:writer'
const PREFERENCE_LEASE_MS = 60_000
interface PreferenceWriter {
  folderId: string
  operationId: string
  expiresAt: number
  reservedId?: string
}

const PENDING_UPLOAD_PREFIX = 'upload:pending:'
const UPLOAD_RECEIPT_PREFIX = 'upload:receipt:'
const FILE_ID_POOL_KEY = 'file-id-pool:v1'
const FILE_ID_POOL_BATCH = 20
const UPLOAD_IDLE_MS = 15_000
const MAX_PENDING_UPLOADS = 32
const WS_TICKET_PREFIX = 'ws-ticket:'
const WS_TICKET_TTL_MS = DIARY_WS_TICKET_TTL_SECONDS * 1_000
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_WS_CLIENT_MESSAGE_BYTES = 512
const BULK_ID_RE = /^[0-9a-f-]{36}$/
const MIGRATION_PREFIX = 'bulk:migration:'
const MIGRATION_TTL_MS = 30 * 60_000

interface WsAttachment {
  editingDate?: string | null
  editingUntil?: number
  importId?: string | null
  bulkKind?: 'import' | 'migrate' | null
}

interface DiaryConnection {
  socket: WebSocket
  handle: string
}

function readWsAttachment(ws: WebSocket): WsAttachment {
  try {
    const raw = (ws as WebSocket & { deserializeAttachment?: () => unknown }).deserializeAttachment?.()
    if (!raw || typeof raw !== 'object') return {}
    const record = raw as Record<string, unknown>
    const editingDate = typeof record.editingDate === 'string' && DATE_RE.test(record.editingDate) ? record.editingDate : null
    const importId = typeof record.importId === 'string' && BULK_ID_RE.test(record.importId) ? record.importId : null
    const bulkKind = record.bulkKind === 'migrate' ? 'migrate' : record.bulkKind === 'import' ? 'import' : null
    return { editingDate, editingUntil: typeof record.editingUntil === 'number' ? record.editingUntil : undefined, importId, bulkKind }
  } catch {
    return {}
  }
}

function writeWsAttachment(ws: WebSocket, attachment: WsAttachment): void {
  try {
    ;(ws as WebSocket & { serializeAttachment?: (value: unknown) => void }).serializeAttachment?.(attachment)
  } catch {
    // Ignore if attachment serialization is unavailable
  }
}

function serializePublicSyncEvent(event: DiarySyncChange): string {
  switch (event.type) {
    case 'DIARY_UPDATED':
      return JSON.stringify({
        type: 'DIARY_UPDATED',
        date: event.date,
        ...(event.version !== undefined ? { version: event.version } : {}),
        ...(event.source === 'share' ? { source: 'share' } : {}),
      })
    case 'DIARY_REMOVED':
      return JSON.stringify({ type: 'DIARY_REMOVED', date: event.date })
    case 'PREFERENCES_UPDATED':
      return JSON.stringify({ type: 'PREFERENCES_UPDATED' })
    case 'MILESTONES_UPDATED':
      return JSON.stringify({ type: 'MILESTONES_UPDATED' })
    case 'S3_STATUS_UPDATED':
      return JSON.stringify({ type: 'S3_STATUS_UPDATED', date: event.date })
    case 'S3_SETTINGS_UPDATED':
      return JSON.stringify({ type: 'S3_SETTINGS_UPDATED' })
    case 'S3_BACKFILL_PROGRESS': {
      const progress: BackfillProgress | null = event.progress ? {
        total: event.progress.total,
        done: event.progress.done,
        failed: Array.isArray(event.progress.failed) ? [...event.progress.failed] : [],
        ...(typeof event.progress.finishedAt === 'string' ? { finishedAt: event.progress.finishedAt } : {}),
        ...(typeof event.progress.updatedAt === 'string' ? { updatedAt: event.progress.updatedAt } : {}),
      } : null
      return JSON.stringify({
        type: 'S3_BACKFILL_PROGRESS',
        progress,
        ...(event.lastSyncError !== undefined ? { lastSyncError: event.lastSyncError } : {}),
        ...(event.lastSyncErrorAt !== undefined ? { lastSyncErrorAt: event.lastSyncErrorAt } : {}),
      })
    }
    case 'PASSKEYS_UPDATED':
      return JSON.stringify({ type: 'PASSKEYS_UPDATED', action: event.action })
    case 'FOLDER_CHANGED':
      return JSON.stringify({ type: 'FOLDER_CHANGED' })
    case 'FOLDER_SHARING_UPDATED':
      return JSON.stringify({ type: 'FOLDER_SHARING_UPDATED', sharing: event.sharing })
    case 'BULK_OPERATION_STARTED':
      return JSON.stringify({ type: 'BULK_OPERATION_STARTED', operationId: event.operationId, kind: event.kind })
    case 'BULK_OPERATION_FINISHED':
      return JSON.stringify({ type: 'BULK_OPERATION_FINISHED', operationId: event.operationId, kind: event.kind, count: event.count })
  }
}

function isValidSharing(value: unknown): value is DiaryFolderSharing {
  return value === 'private' || value === 'shared' || value === 'unknown'
}

function parseClientMessage(raw: string): DiarySocketClientMessage | null {
  if (!raw || raw === 'ping' || raw.length > MAX_WS_CLIENT_MESSAGE_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) return null
  const msg = parsed as Record<string, unknown>
  if (msg.type === 'EDITING_STATE') {
    if (msg.date === null || (typeof msg.date === 'string' && DATE_RE.test(msg.date))) {
      return { type: 'EDITING_STATE', date: msg.date }
    }
    return null
  }
  if (msg.type === 'BULK_STATE') {
    if ((msg.kind === 'import' || msg.kind === 'migrate') && typeof msg.operationId === 'string' && BULK_ID_RE.test(msg.operationId)
      && (msg.state === 'started' || msg.state === 'finished')) {
      const count = typeof msg.count === 'number' && Number.isFinite(msg.count) ? Math.max(0, Math.floor(msg.count)) : undefined
      return { type: 'BULK_STATE', operationId: msg.operationId, kind: msg.kind, state: msg.state, ...(count !== undefined ? { count } : {}) }
    }
    return null
  }
  if (msg.type === 'PREFERENCES_UPDATED') return { type: 'PREFERENCES_UPDATED' }
  if (msg.type === 'SHARE_APPENDED') {
    if (typeof msg.date === 'string' && DATE_RE.test(msg.date)) {
      return { type: 'SHARE_APPENDED', date: msg.date }
    }
    return null
  }
  if (msg.type === 'FOLDER_SHARING_REPORT') {
    if (isValidSharing(msg.sharing)) {
      return { type: 'FOLDER_SHARING_REPORT', sharing: msg.sharing }
    }
    return null
  }
  return null
}

interface WsTicketRecord {
  sessionHandle: string
  expiresAt: number
}
interface PendingUpload {
  operationId: string
  date: string
  fileId: string
  url: string
  bytes: number
  startedAt: number
}
interface CompletedUpload {
  operationId: string
  meta: DriveFileMeta
}
const uploadBusy = {
  status: 429,
  body: { error: 'A diary upload is in progress' },
  retryAfter: '1',
} satisfies DiaryUploadResult

// One object per internal Linger account and deployment environment. All
// sessions/devices use this queue, including folder discovery and restores. Do not hold a storage
// transaction or blockConcurrencyWhile across remote Drive requests.
export class DiaryWriter extends DurableObject<WorkflowEnv> {
  private tail: Promise<unknown> = Promise.resolve()
  private socketTail: Promise<unknown> = Promise.resolve()
  private queued = 0

  constructor(ctx: DurableObjectState, env: WorkflowEnv) {
    super(ctx, env)
    if (typeof this.ctx.setWebSocketAutoResponse === 'function' && typeof WebSocketRequestResponsePair !== 'undefined') {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
    }
  }

  async issueWsTicket(sessionHandle: string): Promise<string> {
    if (!/^sha256:[0-9a-f]{64}$/.test(sessionHandle)) throw new Error('Invalid session handle')
    const bytes = new Uint8Array(24)
    crypto.getRandomValues(bytes)
    const ticket = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const now = Date.now()
    const existing = await this.ctx.storage.list<WsTicketRecord>({ prefix: WS_TICKET_PREFIX, limit: 16 })
    const expiredKeys: string[] = []
    for (const [key, value] of existing.entries()) {
      if (!value || value.expiresAt < now) expiredKeys.push(key)
    }
    if (expiredKeys.length > 0) await this.ctx.storage.delete(expiredKeys)
    await this.ctx.storage.put(`${WS_TICKET_PREFIX}${ticket}`, { sessionHandle, expiresAt: now + WS_TICKET_TTL_MS } satisfies WsTicketRecord)
    return ticket
  }

  async notifySyncEvent(event: DiarySyncChange, sourceSessionId?: string): Promise<void> {
    await this.serializeSocketEvent(async () => {
      if ((event.type === 'BULK_OPERATION_STARTED' || event.type === 'BULK_OPERATION_FINISHED') && event.kind === 'migrate') {
        const key = MIGRATION_PREFIX + event.operationId
        if (event.type === 'BULK_OPERATION_STARTED') {
          const alreadyActive = await this.ctx.storage.get<number>(key) !== undefined
          const expiresAt = Date.now() + MIGRATION_TTL_MS
          await this.ctx.storage.put(key, expiresAt)
          if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(expiresAt)
          if (alreadyActive) return
        } else if (!await this.ctx.storage.delete(key)) {
          return
        }
      }
      const sockets = await this.authorizedSockets()
      const sourceHandle = sourceSessionId ? await durableSessionHandle(sourceSessionId, this.env) : undefined
      this.sendTo(sockets.filter(({ handle }) => handle !== sourceHandle), serializePublicSyncEvent(event))
    })
  }

  private queueSyncEvent(event: DiarySyncChange, sourceSessionId?: string): void {
    this.ctx.waitUntil(this.notifySyncEvent(event, sourceSessionId).catch(() => {
      console.warn('Diary socket notification failed')
    }))
  }

  private serializeSocketEvent<T>(event: () => Promise<T>): Promise<T> {
    const result = this.socketTail.then(event)
    this.socketTail = result.catch(() => {})
    return result
  }

  revokeSocketSession(sessionHandle: string): Promise<void> {
    return this.revokeSocketSessions([sessionHandle])
  }

  revokeSocketSessions(sessionHandles: string[]): Promise<void> {
    const handles = new Set(sessionHandles)
    return this.serializeSocketEvent(async () => {
      const targets = this.ctx.getWebSockets().filter(socket => handles.has(this.ctx.getTags(socket)[0]))
      if (!targets.length) return
      const finishedImports = targets.map(socket => this.closeRevokedSocket(socket))
      const sockets = await this.authorizedSockets()
      this.broadcastFinishedImports(sockets, finishedImports)
      this.broadcastSocketState(sockets)
    })
  }

  revokeAllSockets(): Promise<void> {
    return this.serializeSocketEvent(async () => {
      for (const socket of this.ctx.getWebSockets()) this.closeRevokedSocket(socket)
    })
  }

  private closeRevokedSocket(socket: WebSocket): { operationId: string; kind: 'import' | 'migrate' } | null {
    const bulk = this.clearSocketImport(socket)
    try { socket.send(JSON.stringify({ type: 'SESSION_REVOKED' } satisfies DiarySocketEvent)) } catch { /* already closed */ }
    try { socket.close(4401, 'Session revoked') } catch { /* already closed */ }
    return bulk
  }

  private clearSocketImport(ws: WebSocket): { operationId: string; kind: 'import' | 'migrate' } | null {
    const attachment = readWsAttachment(ws)
    if (!attachment.importId) return null
    const kind = attachment.bulkKind ?? 'import'
    writeWsAttachment(ws, { ...attachment, importId: null, bulkKind: null })
    return { operationId: attachment.importId, kind }
  }

  private broadcastFinishedImports(sockets: DiaryConnection[], items: ({ operationId: string; kind: 'import' | 'migrate' } | null)[]): void {
    for (const item of items) {
      if (!item) continue
      this.sendTo(sockets, serializePublicSyncEvent({ type: 'BULK_OPERATION_FINISHED', kind: item.kind, operationId: item.operationId, count: 0 }))
    }
  }

  private sendTo(sockets: DiaryConnection[], payload: string): void {
    for (const { socket } of sockets) {
      try { socket.send(payload) } catch { /* already closed */ }
    }
  }

  private async authorizedSockets(exclude?: WebSocket): Promise<DiaryConnection[]> {
    if (typeof this.ctx.getWebSockets !== 'function') return []
    const sockets = this.ctx.getWebSockets()
      .filter(socket => socket !== exclude && socket.readyState === WebSocket.OPEN)
      .map(socket => ({ socket, handle: this.ctx.getTags(socket)[0] }))
    const active = await activePasskeySessionHandles([...new Set(sockets.map(({ handle }) => handle).filter(Boolean))], this.env)
    const authorized: DiaryConnection[] = []
    const finishedImports: ({ operationId: string; kind: 'import' | 'migrate' } | null)[] = []
    for (const connection of sockets) {
      if (!active.has(connection.handle)) finishedImports.push(this.closeRevokedSocket(connection.socket))
      else if (connection.socket.readyState === WebSocket.OPEN) authorized.push(connection)
    }
    if (finishedImports.length) {
      this.broadcastFinishedImports(authorized, finishedImports)
      this.broadcastSocketState(authorized)
    }
    return authorized
  }

  private broadcastEditingPresence(sockets: DiaryConnection[]): void {
    const attachments = sockets.map(({ socket }) => ({ socket, date: readWsAttachment(socket).editingDate ?? null }))
    for (const target of sockets) {
      const dates = new Set<string>()
      for (const { socket: other, date } of attachments) {
        if (other !== target.socket && date) dates.add(date)
      }
      const payload = JSON.stringify({ type: 'EDITING_PRESENCE', dates: [...dates].sort() } satisfies DiarySocketEvent)
      this.sendTo([target], payload)
    }
  }

  private broadcastSocketState(sockets: DiaryConnection[]): void {
    const count = new Set(sockets.map(({ handle }) => handle)).size
    this.sendTo(sockets, JSON.stringify({ type: 'CONNECTED_SESSIONS', count } satisfies DiarySocketEvent))
    this.broadcastEditingPresence(sockets)
  }

  async alarm(): Promise<void> {
    await this.serializeSocketEvent(async () => {
      const migrations = await this.ctx.storage.list<number>({ prefix: MIGRATION_PREFIX })
      const now = Date.now()
      const sockets = await this.authorizedSockets()
      let next = Infinity
      let expired = false
      for (const { socket } of sockets) {
        const state = readWsAttachment(socket)
        if (!state.editingDate) continue
        if (state.editingUntil && state.editingUntil > now) next = Math.min(next, state.editingUntil)
        else {
          writeWsAttachment(socket, { ...state, editingDate: null, editingUntil: undefined })
          expired = true
        }
      }
      if (expired) this.broadcastEditingPresence(sockets)
      for (const [key, expiresAt] of migrations) {
        if (expiresAt > now) {
          next = Math.min(next, expiresAt)
          continue
        }
        await this.ctx.storage.delete(key)
        const operationId = key.slice(MIGRATION_PREFIX.length)
        this.sendTo(sockets, serializePublicSyncEvent({ type: 'BULK_OPERATION_FINISHED', kind: 'migrate', operationId, count: 0 }))
      }
      if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next)
    })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Heartbeat 'ping' is handled without waking the DO via setWebSocketAutoResponse.
    if (typeof message !== 'string') return
    const parsed = parseClientMessage(message)
    if (!parsed) return
    await this.serializeSocketEvent(async () => {
      const sockets = await this.authorizedSockets()
      if (!sockets.some(({ socket }) => socket === ws)) return
      const others = sockets.filter(({ socket }) => socket !== ws)
      const attachment = readWsAttachment(ws)
      switch (parsed.type) {
        case 'EDITING_STATE': {
          const editingUntil = parsed.date ? Date.now() + 120_000 : undefined
          if (editingUntil) {
            const scheduled = await this.ctx.storage.getAlarm()
            if (scheduled === null || scheduled > editingUntil) await this.ctx.storage.setAlarm(editingUntil)
          }
          writeWsAttachment(ws, { ...attachment, editingDate: parsed.date, editingUntil })
          if (attachment.editingDate !== parsed.date) this.broadcastEditingPresence(sockets)
          break
        }
        case 'BULK_STATE': {
          const starting = parsed.state === 'started'
          if (starting ? Boolean(attachment.importId) : attachment.importId !== parsed.operationId) return
          writeWsAttachment(ws, { ...attachment, importId: starting ? parsed.operationId : null, bulkKind: starting ? parsed.kind : null })
          const event: DiarySyncChange = starting
            ? { type: 'BULK_OPERATION_STARTED', kind: parsed.kind, operationId: parsed.operationId }
            : { type: 'BULK_OPERATION_FINISHED', kind: parsed.kind, operationId: parsed.operationId, count: parsed.count ?? 0 }
          this.sendTo(others, serializePublicSyncEvent(event))
          break
        }
        case 'PREFERENCES_UPDATED':
          this.sendTo(others, serializePublicSyncEvent(parsed))
          break
        case 'SHARE_APPENDED': {
          this.sendTo(others, serializePublicSyncEvent({ type: 'DIARY_UPDATED', date: parsed.date, source: 'share' }))
          break
        }
        case 'FOLDER_SHARING_REPORT': {
          this.sendTo(others, serializePublicSyncEvent({ type: 'FOLDER_SHARING_UPDATED', sharing: parsed.sharing }))
          break
        }
      }
    })
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason)
      else ws.close()
    } catch { /* already closed */ }
    await this.socketDisconnected(ws)
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try { ws.close(1011, 'WebSocket error') } catch { /* already closed */ }
    await this.socketDisconnected(ws)
  }

  private socketDisconnected(ws: WebSocket): Promise<void> {
    return this.serializeSocketEvent(async () => {
      const importId = this.clearSocketImport(ws)
      const sockets = await this.authorizedSockets(ws)
      this.broadcastFinishedImports(sockets, [importId])
      this.broadcastSocketState(sockets)
    })
  }

  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    if (this.queued >= 32) throw new Error('Diary writer is busy')
    this.queued++
    const run = this.tail.catch(() => {}).then(operation)
    this.tail = run.then(() => {}, () => {})
    try { return await run } finally { this.queued-- }
  }

  private async authorizedSessionOnly(auth: DiaryWriterAuth): Promise<SessionData> {
    // Recheck after waiting in the queue: logout must cancel queued writes.
    return authorizedSession(this.env, auth)
  }

  private async session(auth: DiaryWriterAuth): Promise<SessionData> {
    // Recheck after waiting in the queue: logout must cancel queued writes.
    const session = await this.authorizedSessionOnly(auth)
    if (!auth.accessToken || !auth.expiresAt || auth.expiresAt <= Date.now()) throw new Error('Google access token expired')
    session.access_token = auth.accessToken
    session.expires_at = auth.expiresAt
    session.id_token = auth.idToken
    session.id_token_verified = Boolean(auth.idToken)
    return session
  }

  private async folder(auth: DiaryWriterAuth & { accessToken: string }, session: SessionData, verifyExisting = true): Promise<string> {
    await this.migrateLegacyMetadata(auth)
    const token = auth.accessToken
    const sessionFolderId = session.folder_id
    let stored = await this.readMetadata<string>('folder', auth)
    if (stored) {
      session.folder_id = stored
      if (!verifyExisting) {
        if (sessionFolderId !== stored) {
          invalidateFolderScopedS3Cache(session)
          await saveSession(auth.sessionId, session, this.env)
        }
        return stored
      }
    }
    // A persisted pointer must not pin an account to a folder the user has
    // since deleted/trashed in Drive. Preserve transient errors; only absence
    // or a non-folder invalidates the pointer.
    if (session.folder_id) {
      try {
        const meta = await getEntryMeta(token, session.folder_id)
        if (meta.trashed || meta.mimeType !== 'application/vnd.google-apps.folder') throw new DriveError(404, 'not_found')
      } catch (error) {
        if (!(error instanceof DriveError && error.status === 404)) throw error
        session.folder_id = stored ? sessionFolderId : undefined
        await this.ctx.storage.delete('folder')
        stored = undefined
        if (session.folder_id) {
          try {
            const fallbackMeta = await getEntryMeta(token, session.folder_id)
            if (fallbackMeta.trashed || fallbackMeta.mimeType !== 'application/vnd.google-apps.folder') {
              throw new DriveError(404, 'not_found')
            }
          } catch (fallbackError) {
            if (!(fallbackError instanceof DriveError && fallbackError.status === 404)) throw fallbackError
            session.folder_id = undefined
          }
        }
      }
    }
    const id = await ensureFolder(token, auth.sessionId, session, this.env, {
      withinCoordinator: true,
      discoverByName: !stored,
    })
    session.folder_id = id
    if (stored !== id) await this.writeMetadata('folder', auth, id)
    // A stored account pointer may replace a different per-session cache. Keep
    // the session aligned so later requests do not resurrect the stale ID.
    if (sessionFolderId !== id) {
      invalidateFolderScopedS3Cache(session)
      await saveSession(auth.sessionId, session, this.env)
    }
    return id
  }

  async ensureFolder(auth: DiaryWriterAuth): Promise<string> {
    return this.serialize(async () => {
      const session = await this.session(auth)
      const folderId = await this.folder({ ...auth, accessToken: auth.accessToken! }, session)
      // A page may close after the upload but before reporting completion.
      // Reading or opening the app still works while another tab is uploading.
      await this.recoverPendingUploads(auth, session).catch(() => {})
      return folderId
    })
  }

  // Serialize only the lease transitions. The browser talks directly to Drive
  // while it owns the lease, without blocking unrelated diary saves.
  async coordinatePreferenceWrite(input: PreferenceWriteInput): Promise<PreferenceWriteResult> {
    return this.serialize<PreferenceWriteResult>(async () => {
      const session = await this.authorizedSessionOnly(input)
      const folder = await this.readMetadata<string>('folder', input) ?? session.folder_id
      if (input.folderId !== folder) return { status: 'stale' }
      const stored = await this.readMetadata<PreferenceWriter>(PREFERENCE_WRITE_KEY, input)
      const previous = stored?.folderId === folder ? stored : undefined
      const now = Date.now()
      const active = previous && previous.expiresAt > now
      const owner = previous?.operationId === input.operationId
      if (input.action === 'acquire') {
        if (active && !owner) return { status: 'busy' }
        await this.writeMetadata(PREFERENCE_WRITE_KEY, input, {
          folderId: folder, operationId: input.operationId,
          expiresAt: now + PREFERENCE_LEASE_MS, reservedId: previous?.reservedId,
        })
        return { status: 'ok', reservedId: previous?.reservedId }
      }
      if (!active || !owner) return { status: 'stale' }
      // Keep the pre-generated ID through release and crash recovery, even
      // when Drive's name search cannot yet see a successful first upload.
      const next = input.action === 'reserve'
        ? { ...previous, reservedId: input.fileId }
        : { ...previous, expiresAt: 0 }
      await this.writeMetadata(PREFERENCE_WRITE_KEY, input, next)
      return { status: 'ok' }
    })
  }

  async getFolderId(auth: DiaryWriterAuth): Promise<string | null> {
    return this.serialize(async () => {
      const session = await this.authorizedSessionOnly(auth)
      await this.migrateLegacyMetadata(auth)
      const stored = await this.readMetadata<string>('folder', auth)
      if (stored) {
        if (session.folder_id !== stored) {
          session.folder_id = stored
          invalidateFolderScopedS3Cache(session)
          await saveSession(auth.sessionId, session, this.env)
        }
        return stored
      }
      if (session.folder_id) {
        await this.writeMetadata('folder', auth, session.folder_id)
        return session.folder_id
      }
      return null
    })
  }

  async claimFolder(input: DiaryWriterAuth & { folderId: string }): Promise<string> {
    if (!input.folderId || !/^[a-zA-Z0-9_-]{1,256}$/.test(input.folderId)) {
      throw new DriveError(400, 'FOLDER_UNAVAILABLE')
    }
    return this.serialize(async () => {
      const session = await this.authorizedSessionOnly(input)
      await this.migrateLegacyMetadata(input)
      const stored = await this.readMetadata<string>('folder', input)
      if (stored) {
        if (session.folder_id !== stored) {
          session.folder_id = stored
          invalidateFolderScopedS3Cache(session)
          await saveSession(input.sessionId, session, this.env)
        }
        return stored
      }
      await this.writeMetadata('folder', input, input.folderId)
      if (session.folder_id !== input.folderId) {
        session.folder_id = input.folderId
        invalidateFolderScopedS3Cache(session)
        await saveSession(input.sessionId, session, this.env)
      }
      return input.folderId
    })
  }

  async invalidateFolder(input: DiaryWriterAuth & { expectedFolderId?: string }): Promise<string | null> {
    return this.serialize(async () => {
      const session = await this.authorizedSessionOnly(input)
      await this.migrateLegacyMetadata(input)
      const stored = await this.readMetadata<string>('folder', input)
      if (input.expectedFolderId && stored && stored !== input.expectedFolderId) {
        return stored
      }
      await this.ctx.storage.delete('folder')
      if (session.folder_id) {
        session.folder_id = undefined
        session.changes_start_page_token = undefined
        invalidateFolderScopedS3Cache(session)
        await saveSession(input.sessionId, session, this.env)
      }
      return null
    })
  }

  async getEntryFileIdHint(input: DiaryWriterAuth & { date: string }): Promise<string | null> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new Error('Invalid date')
    return this.serialize(async () => {
      await this.authorizedSessionOnly(input)
      await this.migrateLegacyMetadata(input)
      if (!input.vaultKey) throw new Error('Vault key required to access protected Drive metadata')
      const dateKey = await vaultLookupKey(input.vaultKey, input.accountKey, 'diary-writer-date', input.date)
      return (await this.readMetadata<string>(`file:v2:${dateKey}`, input)) ?? null
    })
  }

  async markEntryDeleted(input: DiaryWriterAuth & { date: string }): Promise<void> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new Error('Invalid date')
    return this.serialize(async () => {
      await this.authorizedSessionOnly(input)
      await this.migrateLegacyMetadata(input)
      if (!input.vaultKey) throw new Error('Vault key required to access protected Drive metadata')
      const dateKey = await vaultLookupKey(input.vaultKey, input.accountKey, 'diary-writer-date', input.date)
      await this.ctx.storage.delete([
        `file:v2:${dateKey}`,
        `create:v2:${dateKey}`,
        `${UPLOAD_RECEIPT_PREFIX}${dateKey}`,
        `${PENDING_UPLOAD_PREFIX}${dateKey}`,
      ])
      this.queueSyncEvent({ type: 'DIARY_REMOVED', date: input.date }, input.sessionId)
    })
  }

  async getEntryMeta(input: DiaryWriterAuth & { date: string }): Promise<DriveFileMeta | null> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new Error('Invalid date')
    return this.serialize(async () => {
      const session = await this.session(input)
      await this.folder({ ...input, accessToken: input.accessToken! }, session, false)
      if (!input.vaultKey) throw new Error('Vault key required to access protected Drive metadata')
      const dateKey = await vaultLookupKey(input.vaultKey, input.accountKey, 'diary-writer-date', input.date)
      const key = `file:v2:${dateKey}`
      return this.findIndexedEntry({ ...input, accessToken: input.accessToken! }, session, input.date, key)
    })
  }

  async selectFolder(input: DiaryFolderSelection): Promise<string> {
    // A rebind must not race a write already executing or waiting in this
    // account queue. Later writes queue behind the completed rebind and use its
    // new pointer.
    if (this.queued !== 0) throw new DriveError(409, 'Diary activity is in progress; try selecting the folder again')
    if (!input.folderId || !/^[a-zA-Z0-9_-]{1,256}$/.test(input.folderId)) {
      throw new DriveError(400, 'A Drive folder must be selected')
    }
    return this.serialize(async () => {
      const session = await this.authorizedSessionOnly(input)
      await this.migrateLegacyMetadata(input)
      const preferences = await this.readMetadata<PreferenceWriter>(PREFERENCE_WRITE_KEY, input)
      if ((preferences && preferences.expiresAt > Date.now()) || !await this.recoverPendingUploads(input, session)) {
        throw new DriveError(409, 'Diary activity is in progress; try selecting the folder again')
      }

      const currentFolder = await this.readMetadata<string>('folder', input)
      if (currentFolder === input.folderId) return currentFolder

      // Clear old-folder S3 status only after the request has passed all
      // checks and the writer queue is clear. resetAllData refuses to proceed
      // while a live backfill is running, leaving both folder pointers intact.
      await this.env.S3_SYNC_INDEX.getByName(input.accountKey).resetAllData()

      // Clear per-date Drive IDs and pending create reservations before the new
      // pointer is visible. A failure here leaves the old folder selected with
      // empty, safely reconstructible caches.
      const [files, creates, receipts] = await Promise.all([
        this.ctx.storage.list({ prefix: 'file:' }),
        this.ctx.storage.list({ prefix: 'create:' }),
        this.ctx.storage.list({ prefix: UPLOAD_RECEIPT_PREFIX }),
      ])
      const cacheKeys = [...files.keys(), ...creates.keys(), ...receipts.keys()]
      for (let i = 0; i < cacheKeys.length; i += 128) {
        await this.ctx.storage.delete(cacheKeys.slice(i, i + 128))
      }

      session.folder_id = input.folderId
      session.changes_start_page_token = undefined
      invalidateFolderScopedS3Cache(session)
      await this.writeMetadata('folder', input, input.folderId)
      await saveSession(input.sessionId, session, this.env)
      this.queueSyncEvent({ type: 'FOLDER_CHANGED' }, input.sessionId)
      return input.folderId
    })
  }

  async resetVaultMetadata(accountKey: string): Promise<void> {
    return this.serialize(async () => {
      // A live S3 backfill makes resetAllData refuse; delete the writer
      // caches regardless so a failed S3 reset cannot leave every cached
      // envelope sealed with the superseded key. Mark the index reset as
      // pending so it drops superseded-key envelopes on read (and only
      // then — undecryptable rows remain fail-closed otherwise) while
      // entry state is rebuilt through reconciliation.
      const index = this.env.S3_SYNC_INDEX.getByName(accountKey)
      try {
        await index.resetAllData()
      } catch {
        console.warn('S3 sync index reset failed during vault metadata reset')
        try {
          await index.markVaultResetPending()
        } catch {
          console.warn('S3 sync index vault reset pending marker failed')
        }
      }
      const [files, creates, receipts, pending] = await Promise.all([
        this.ctx.storage.list({ prefix: 'file:' }),
        this.ctx.storage.list({ prefix: 'create:' }),
        this.ctx.storage.list({ prefix: UPLOAD_RECEIPT_PREFIX }),
        this.ctx.storage.list({ prefix: PENDING_UPLOAD_PREFIX }),
      ])
      const cacheKeys = ['folder', PREFERENCE_WRITE_KEY, FILE_ID_POOL_KEY, ...files.keys(), ...creates.keys(), ...receipts.keys(), ...pending.keys()]
      for (let i = 0; i < cacheKeys.length; i += 128) {
        await this.ctx.storage.delete(cacheKeys.slice(i, i + 128))
      }
    })
  }

  async mutate(input: DiaryMutationInput): Promise<Response> {
    return this.serialize(async () => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !['POST', 'DELETE'].includes(input.method)) {
        return jsonResponse({ error: 'Invalid diary mutation' }, 400)
      }
      const session = await this.session(input)
      await this.folder(input, session)
      const token = input.accessToken
      if (!input.vaultKey) throw new Error('Vault key required to access protected Drive metadata')
      const dateKey = await vaultLookupKey(input.vaultKey, input.accountKey, 'diary-writer-date', input.date)
      const upload = await this.readMetadata<PendingUpload>(`${PENDING_UPLOAD_PREFIX}${dateKey}`, input)
      if (upload && await this.recoverUpload(input, session, dateKey, upload) === 'incomplete') {
        return jsonResponse(uploadBusy.body, uploadBusy.status, { 'Retry-After': uploadBusy.retryAfter })
      }
      const key = `file:v2:${dateKey}`
      const reservationKey = `create:v2:${dateKey}`
      const findEntry = () => this.findIndexedEntry(input, session, input.date, key)
      const createEntry = async (entry: DiaryEntry, folderId: string): Promise<DriveFileMeta> => {
        // Persist a Drive-generated ID BEFORE creating. A timeout, lost response,
        // or object restart can retry this ID without creating a second file.
        const id = await this.reserveEntryId(input, folderId, reservationKey)
        let meta: DriveFileMeta
        try { meta = await saveEntry(token, entry, folderId, undefined, undefined, id) }
        catch (e) {
          if (!(e instanceof DriveError && e.status === 409)) throw e
          meta = await getDiaryFileMeta(token, input.sessionId, session, this.env, id, input.date, { withinCoordinator: true })
          await this.writeMetadata(key, input, meta.id)
          const existing = await getEntryContent(token, meta.id, input.date)
          if (existing.content !== entry.content) throw new DriveConflictError()
        }
        await this.writeMetadata(key, input, meta.id)
        await this.ctx.storage.delete(reservationKey)
        return meta
      }
      const headers = new Headers()
      if (input.fileId) headers.set('X-Linger-File-Id', input.fileId)
      if (input.baseVersion) headers.set('If-Match', input.baseVersion)
      const context = {
        request: new Request('https://diary-writer.internal/', { method: input.method, headers, ...(input.method === 'POST' ? { body: input.body } : {}) }),
        params: { date: input.date }, env: this.env,
        data: { sessionId: input.sessionId, accessToken: token, session },
        waitUntil: (promise: Promise<unknown>) => this.ctx.waitUntil(promise),
        findEntry, createEntry,
        onSaved: (meta: DriveFileMeta) => mirrorEntrySave(token, input.sessionId, session, this.env, input.date, (input.body ? JSON.parse(input.body) as { content?: string } : {}).content ?? '', meta.id, meta.version),
        onRemoved: () => mirrorEntryDelete(token, input.sessionId, session, this.env, input.date),
      }
      const response = await (input.method === 'POST' ? saveDiaryEntry(context) : removeDiaryEntry(context))
      if (session.folder_id) await this.writeMetadata('folder', input, session.folder_id)
      if (response.ok && input.method === 'DELETE') {
        await this.ctx.storage.delete([key, reservationKey, `${UPLOAD_RECEIPT_PREFIX}${dateKey}`])
        this.queueSyncEvent({ type: 'DIARY_REMOVED', date: input.date }, input.sessionId)
      } else if (response.ok) {
        const meta = await response.clone().json() as DriveFileMeta
        await this.writeMetadata(key, input, meta.id)
        this.queueSyncEvent({ type: 'DIARY_UPDATED', date: input.date, version: meta.version }, input.sessionId)
      }
      return response
    })
  }

  private async findIndexedEntry(auth: DiaryWriterAuth & { accessToken: string }, session: SessionData, date: string, key: string): Promise<DriveFileMeta | null> {
    const known = await this.readMetadata<string>(key, auth)
    if (known) {
      const meta = await this.lookupEntry(auth, session, date, known)
      if (meta) return meta
      await this.ctx.storage.delete(key)
    }
    const meta = await findEntryMeta(auth.accessToken, auth.sessionId, session, this.env, date, { withinCoordinator: true })
    if (meta) await this.writeMetadata(key, auth, meta.id)
    return meta
  }

  private async lookupEntry(auth: DiaryWriterAuth & { accessToken: string }, session: SessionData, date: string, id: string): Promise<DriveFileMeta | null> {
    try {
      return await getDiaryFileMeta(auth.accessToken, auth.sessionId, session, this.env, id, date, { withinCoordinator: true })
    } catch (error) {
      if (error instanceof DriveError && error.status === 404) return null
      throw error
    }
  }

  private async reserveEntryId(auth: DiaryWriterAuth & { accessToken: string }, folderId: string, key: string): Promise<string> {
    const reservation = await this.readMetadata<{ id: string; folderId: string }>(key, auth)
    if (reservation?.folderId === folderId) return reservation.id
    let pool = await this.readMetadata<string[]>(FILE_ID_POOL_KEY, auth) ?? []
    if (!Array.isArray(pool) || pool.length === 0) {
      pool = await generateFileIds(auth.accessToken, FILE_ID_POOL_BATCH)
    }
    const [id, ...rest] = pool
    if (rest.length > 0) await this.writeMetadata(FILE_ID_POOL_KEY, auth, rest)
    else await this.ctx.storage.delete(FILE_ID_POOL_KEY)
    await this.writeMetadata(key, auth, { id, folderId })
    return id
  }

  async fetch(request: Request): Promise<Response> {
    if (request.url === DIARY_WS_URL && request.method === 'GET' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const ticket = request.headers.get(DIARY_WS_TICKET_HEADER)
      const sessionHandle = request.headers.get(DIARY_WS_SESSION_HEADER)
      if (!ticket || !sessionHandle) return new Response('Unauthorized', { status: 401 })
      const ticketKey = `${WS_TICKET_PREFIX}${ticket}`
      const record = await this.ctx.storage.transaction(async txn => {
        const value = await txn.get<WsTicketRecord>(ticketKey)
        if (value) await txn.delete(ticketKey)
        return value
      })
      if (!record || record.sessionHandle !== sessionHandle || record.expiresAt <= Date.now()) {
        return new Response('Unauthorized', { status: 401 })
      }
      return this.serializeSocketEvent(async () => {
        const active = await activePasskeySessionHandles([sessionHandle], this.env)
        if (!active.has(sessionHandle) || record.expiresAt <= Date.now()) {
          return new Response('Unauthorized', { status: 401 })
        }
        const migrations = await this.ctx.storage.list<number>({ prefix: MIGRATION_PREFIX })
        const sockets = await this.authorizedSockets()
        const pair = new WebSocketPair()
        const client = pair[0]
        const server = pair[1]
        const connection = { socket: server, handle: sessionHandle }
        this.ctx.acceptWebSocket(server, [sessionHandle])
        writeWsAttachment(server, { editingDate: null, importId: null })
        const operations: BulkOperation[] = []
        for (const { socket } of sockets) {
          const att = readWsAttachment(socket)
          if (att.importId) operations.push({ operationId: att.importId, kind: att.bulkKind ?? 'import' })
        }
        for (const key of migrations.keys()) {
          operations.push({ operationId: key.slice(MIGRATION_PREFIX.length), kind: 'migrate' })
        }
        this.sendTo([connection], JSON.stringify({ type: 'BULK_OPERATIONS_ACTIVE', operations } satisfies DiarySocketEvent))
        this.broadcastSocketState([...sockets, connection])
        return new Response(null, { status: 101, webSocket: client })
      })
    }
    if (request.url !== DIARY_UPLOAD_URL || request.method !== 'POST') return new Response(null, { status: 404 })
    const input = await request.json<DiaryUploadInput>()
    try {
      return diaryUploadResponse(await this.upload(input))
    } catch {
      if (input.action === 'prepare') console.warn('Diary upload prepare coordinator failed')
      else console.warn('Diary upload complete coordinator failed')
      return jsonResponse({ error: 'Diary writer temporarily unavailable' }, 503)
    }
  }

  async upload(input: DiaryUploadInput): Promise<DiaryUploadResult> {
    return this.serialize<DiaryUploadResult>(async () => {
      const session = await this.session(input)
      if (!input.vaultKey) throw new Error('Vault key required to access protected Drive metadata')
      const dateKey = await vaultLookupKey(input.vaultKey, input.accountKey, 'diary-writer-date', input.date)
      const pendingKey = `${PENDING_UPLOAD_PREFIX}${dateKey}`
      const receipt = await this.readMetadata<CompletedUpload>(`${UPLOAD_RECEIPT_PREFIX}${dateKey}`, input)
      if (receipt?.operationId === input.operationId) return { status: 200, body: { meta: receipt.meta } }
      const upload = await this.readMetadata<PendingUpload>(pendingKey, input)
      if (upload) {
        const matches = upload.operationId === input.operationId
        const result = await this.recoverUpload(input, session, dateKey, upload)
        if (result === 'incomplete') {
          if (matches && input.action === 'prepare' && input.bytes === upload.bytes) return { status: 200, body: { uploadUrl: upload.url } }
          return uploadBusy
        }
        if (matches && result !== 'expired') return { status: 200, body: { meta: result } }
      }
      if (input.action === 'complete') return { status: 409, body: { error: 'Upload session expired' } }

      const pending = await this.ctx.storage.list({ prefix: PENDING_UPLOAD_PREFIX, limit: MAX_PENDING_UPLOADS })
      if (pending.size >= MAX_PENDING_UPLOADS && !await this.recoverPendingUploads(input, session)) return uploadBusy

      let folderId = await this.folder(input, session, false)
      const key = `file:v2:${dateKey}`
      const reservationKey = `create:v2:${dateKey}`
      let meta = input.fileId ? await this.lookupEntry(input, session, input.date, input.fileId) : null
      if (!meta) {
        meta = await this.findIndexedEntry(input, session, input.date, key)
      }
      if (!meta && !input.fileId) {
        const reservation = await this.readMetadata<{ id: string; folderId: string }>(reservationKey, input)
        if (reservation?.folderId === folderId) meta = await this.lookupEntry(input, session, input.date, reservation.id)
      }
      const identityMismatch = Boolean(meta && input.fileId && meta.id !== input.fileId)
      if (identityMismatch || (!meta && (input.fileId || (!input.force && input.baseVersion != null)))
        || (meta && !input.force && (!meta.version || meta.version !== input.baseVersion))) {
        return { status: 409, body: { conflict: meta, canRebase: !identityMismatch && Boolean(meta?.version) } }
      }
      let fileId = meta?.id ?? await this.reserveEntryId(input, folderId, reservationKey)
      let url: string
      try {
        url = await beginEntryUpload(input.accessToken, input.origin, input.date, folderId, fileId, !meta, input.bytes)
      } catch (error) {
        if (!meta && error instanceof DriveError && error.status === 404) {
          folderId = await this.folder(input, session, true)
          fileId = await this.reserveEntryId(input, folderId, reservationKey)
          url = await beginEntryUpload(input.accessToken, input.origin, input.date, folderId, fileId, true, input.bytes)
        } else {
          throw error
        }
      }
      await this.writeMetadata(pendingKey, input, {
        operationId: input.operationId, date: input.date, fileId, url, bytes: input.bytes, startedAt: Date.now(),
      } satisfies PendingUpload)
      return { status: 200, body: { uploadUrl: url } }
    }).catch(error => {
      if (error instanceof DriveError) return { status: error.status, body: { error: 'Drive upload temporarily unavailable' } }
      throw error
    })
  }

  private async recoverPendingUploads(auth: DiaryWriterAuth, session: SessionData): Promise<boolean> {
    const pending = await this.ctx.storage.list({ prefix: PENDING_UPLOAD_PREFIX })
    const statuses = await Promise.allSettled([...pending.keys()].map(async key => {
      const upload = await this.readMetadata<PendingUpload>(key, auth)
      return upload && this.recoverUpload(auth, session, key.slice(PENDING_UPLOAD_PREFIX.length), upload)
    }))
    return statuses.every(status => status.status === 'fulfilled' && status.value !== 'incomplete')
  }

  private async recoverUpload(auth: DiaryWriterAuth, session: SessionData, dateKey: string, upload: PendingUpload): Promise<DriveFileMeta | 'incomplete' | 'expired'> {
    const pendingKey = `${PENDING_UPLOAD_PREFIX}${dateKey}`
    let result = await entryUploadStatus(upload.url, upload.bytes)
    if (result === 'incomplete' && Date.now() >= upload.startedAt + UPLOAD_IDLE_MS) {
      // Confirm the old URL can no longer commit before allowing another writer.
      await cancelEntryUpload(upload.url)
      result = await entryUploadStatus(upload.url, upload.bytes)
    }
    if (result === 'expired') await this.ctx.storage.delete(pendingKey)
    if (typeof result === 'string') return result
    if (result.id !== upload.fileId || typeof result.version !== 'string' || typeof result.name !== 'string') {
      throw new DriveError(502, 'Unexpected Drive upload receipt')
    }
    if (!auth.vaultKey) throw new Error('Vault key required to persist protected Drive metadata')
    const fileKey = `file:v2:${dateKey}`
    const receiptKey = `${UPLOAD_RECEIPT_PREFIX}${dateKey}`
    const [fileEnvelope, receiptEnvelope] = await Promise.all([
      sealVaultValue(auth.vaultKey, auth.accountKey, `diary-writer:${fileKey}`, result.id),
      sealVaultValue(auth.vaultKey, auth.accountKey, `diary-writer:${receiptKey}`, { operationId: upload.operationId, meta: result } satisfies CompletedUpload),
    ])
    await this.ctx.storage.transaction(async txn => {
      await txn.put({ [fileKey]: fileEnvelope, [receiptKey]: receiptEnvelope })
      await txn.delete([pendingKey, `create:v2:${dateKey}`])
    })
    if (auth.accessToken) {
      this.ctx.waitUntil(
        mirrorCurrentEntry(auth.accessToken, auth.sessionId, session, this.env, upload.date)
          .then(() => this.notifySyncEvent({ type: 'S3_STATUS_UPDATED', date: upload.date }))
          .catch(() => {})
      )
    }
    this.queueSyncEvent({ type: 'DIARY_UPDATED', date: upload.date, version: result.version }, auth.sessionId)
    return result
  }

  private async readMetadata<T>(storageKey: string, auth: DiaryWriterAuth): Promise<T | undefined> {
    if (!auth.vaultKey) throw new Error('Vault key required to access protected Drive metadata')
    const envelope = await this.ctx.storage.get<string>(storageKey)
    if (envelope === undefined) return undefined
    // The prior DO namespace used Google subjects. Any value reached through a
    // new user_id namespace without a versioned envelope is legacy plaintext or
    // an old object-shaped reservation. Drop it and reconstruct from Drive.
    if (typeof envelope !== 'string' || !envelope.startsWith('v1.')) {
      await this.ctx.storage.delete(storageKey)
      return undefined
    }
    try {
      return await openVaultValue<T>(auth.vaultKey, auth.accountKey, `diary-writer:${storageKey}`, envelope)
    } catch {
      // Sealed with a superseded key (e.g. the vault domain migration ran
      // while this reset was missed): drop it and let the caller rebuild
      // the value from Drive instead of failing every operation.
      await this.ctx.storage.delete(storageKey)
      return undefined
    }
  }

  private async migrateDateMetadata(oldKey: string, newKey: string, auth: DiaryWriterAuth): Promise<void> {
    const raw = await this.ctx.storage.get<unknown>(oldKey)
    // A reservation from the pre-envelope format may already name a Drive file
    // created before a response was lost. Preserve its ID when it has the
    // expected shape; the create path still checks its folder and Drive result.
    const legacyReservation = oldKey.startsWith('create:') && raw !== null && typeof raw === 'object'
      && 'id' in raw && typeof raw.id === 'string' && raw.id.length > 0 && raw.id.length <= 512
      && 'folderId' in raw && typeof raw.folderId === 'string' && raw.folderId.length > 0 && raw.folderId.length <= 512
      ? { id: raw.id, folderId: raw.folderId } : undefined
    const old = legacyReservation ?? await this.readMetadata<unknown>(oldKey, auth)
    if (old === undefined) return
    // A completed new write takes precedence if a previous migration was interrupted.
    const existing = await this.ctx.storage.get<unknown>(newKey)
    if (existing === undefined) {
      await this.writeMetadata(newKey, auth, old)
    } else {
      if (typeof existing !== 'string' || !auth.vaultKey) throw new Error('Invalid protected diary metadata')
      await openVaultValue(auth.vaultKey, auth.accountKey, `diary-writer:${newKey}`, existing)
    }
    await this.ctx.storage.delete(oldKey)
  }

  private async migrateLegacyMetadata(auth: DiaryWriterAuth): Promise<void> {
    if (!auth.vaultKey) throw new Error('Vault key required to access protected Drive metadata')
    // Retain create reservations: they are needed to safely retry an ambiguous
    // Drive create. A restart can repeat this migration without replacing a more
    // recent v2 value. Never store the vault key or plaintext date in v2 keys.
    for (const prefix of ['file:', 'create:']) {
      // Legacy dates start with a digit; v2 digests start with "v2:". Avoid
      // loading every already-migrated entry on each diary operation.
      const rows = await this.ctx.storage.list({ prefix, start: `${prefix}0`, end: `${prefix}:` })
      for (const oldKey of rows.keys()) {
        const date = oldKey.slice(prefix.length)
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
        const digest = await vaultLookupKey(auth.vaultKey, auth.accountKey, 'diary-writer-date', date)
        await this.migrateDateMetadata(oldKey, `${prefix}v2:${digest}`, auth)
      }
    }
  }

  private async writeMetadata(storageKey: string, auth: DiaryWriterAuth, value: unknown): Promise<void> {
    if (!auth.vaultKey) throw new Error('Vault key required to persist protected Drive metadata')
    const envelope = await sealVaultValue(auth.vaultKey, auth.accountKey, `diary-writer:${storageKey}`, value)
    await this.ctx.storage.put(storageKey, envelope)
  }
}
