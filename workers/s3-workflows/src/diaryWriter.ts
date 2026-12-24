import { DurableObject } from 'cloudflare:workers'
import type { PublicChange, WriteCommand, WriteReply } from '../../../src/lib/diaryProtocol'
import {
  BULK_ID_RE, deletionReceipt, parseCommand, parseSocketClientMessage, parseSocketWriteRpc, SEALED, WRITE_LEASE_MS,
} from '../../../src/lib/diaryProtocol'
import { DIARY_WS_SESSION_HEADER, DIARY_WS_TICKET_HEADER, DIARY_WS_TICKET_TTL_SECONDS, DIARY_WS_URL } from '../../../functions/_shared/diaryWriter'
import { activePasskeySessionHandles, durableSessionHandle } from '../../../functions/_shared/authStore'
import type { BulkOperation, DiarySocketEvent } from '../../../src/types'
import type { WorkflowEnv } from './types'
const PREFERENCE_WRITE_KEY = 'preferences:writer'
const LOCK = 'lock:v3:'
const HINT = 'hint:v3:'
const DELETION_GENERATION = 'deletion-generation:v1:'
const EPOCH = 'epoch:v1:'
const FOLDER_EPOCH_KEY = 'folder-epoch:v1'
interface Lock { lease: string; handle: string; until: number; pending?: string }
interface KeptDeletion { generation: number; receipt: string }
export interface Pointers { folder?: string; preferences?: string }

const PENDING_UPLOAD_PREFIX = 'upload:pending:'
const LEGACY_PENDING_CLEARED_KEY = 'legacy-pending-cleared:v1'
const UPLOAD_RECEIPT_PREFIX = 'upload:receipt:'
const FILE_ID_POOL_KEY = 'file-id-pool:v1'
const WS_TICKET_PREFIX = 'ws-ticket:'
const WS_TICKET_TTL_MS = DIARY_WS_TICKET_TTL_SECONDS * 1_000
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
    const editingDate = typeof record.editingDate === 'string' && SEALED.test(record.editingDate) ? record.editingDate : null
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

function serializePublicSyncEvent(event: PublicChange): string {
  switch (event.type) {
    case 'SEALED_BACKUP':
      return JSON.stringify({ type: 'SEALED_BACKUP', payload: event.payload })
    case 'PREFERENCES_UPDATED':
      return JSON.stringify({ type: 'PREFERENCES_UPDATED' })
    case 'MILESTONES_UPDATED':
      return JSON.stringify({ type: 'MILESTONES_UPDATED' })
    case 'S3_SETTINGS_UPDATED':
      return JSON.stringify({ type: 'S3_SETTINGS_UPDATED' })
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

interface WsTicketRecord {
  sessionHandle: string
  expiresAt: number
}
// One coordinator per account. No Drive credentials or decryption keys.
export class DiaryWriter extends DurableObject<WorkflowEnv> {
  private tail: Promise<unknown> = Promise.resolve()
  private socketTail: Promise<unknown> = Promise.resolve()
  private queued = 0
  private legacyPendingCleared = false
  private liveLockUpperBound: number | null = null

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

  async notifySyncEvent(event: PublicChange, sourceSessionId?: string): Promise<void> {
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

  private queueSyncEvent(event: PublicChange, sourceSessionId?: string): void {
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
    const rpc = parseSocketWriteRpc(message)
    if (rpc) {
      const handle = this.ctx.getTags(ws)[0]
      if (!handle) return
      const reply = await this.coordinate(rpc.command, handle)
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'WRITE_REPLY', id: rpc.id, reply }))
        } catch { /* already closed */ }
      }
      return
    }
    const parsed = parseSocketClientMessage(message)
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
          const event: PublicChange = starting
            ? { type: 'BULK_OPERATION_STARTED', kind: parsed.kind, operationId: parsed.operationId }
            : { type: 'BULK_OPERATION_FINISHED', kind: parsed.kind, operationId: parsed.operationId, count: parsed.count ?? 0 }
          this.sendTo(others, serializePublicSyncEvent(event))
          break
        }
        case 'PREFERENCES_UPDATED':
          this.sendTo(others, serializePublicSyncEvent(parsed))
          break
        case 'SHARE_APPENDED': {
          this.sendTo(others, JSON.stringify({ type: 'SEALED_DIARY', payload: parsed.date }))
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

  // Expiry transfers responsibility for recovery. It never discards an
  // outstanding Drive session or authorizes a second upload by itself.
  async coordinate(input: WriteCommand, handle: string): Promise<WriteReply> {
    return this.serialize<WriteReply>(async () => {
      const command = parseCommand(input)
      if (!command || !(await activePasskeySessionHandles([handle], this.env)).has(handle)) return { status: 'stale' }
      const storage = this.ctx.storage
      if (command.action === 'retire') {
        const key = PENDING_UPLOAD_PREFIX + command.entryKey
        if (await storage.get(key) !== command.pending) return { status: 'stale' }
        let cleared = false
        await storage.transaction(async txn => {
          cleared = false
          await txn.put(HINT + command.newKey, command.hint)
          await txn.delete(key)
          const remaining = await txn.list({ prefix: PENDING_UPLOAD_PREFIX, limit: 1 })
          if (remaining.size === 0) {
            await txn.put(LEGACY_PENDING_CLEARED_KEY, true)
            cleared = true
          }
        })
        if (cleared) this.legacyPendingCleared = true
        if (command.event) this.ctx.waitUntil(this.broadcastSealed(command.event, handle))
        return { status: 'ok' }
      }
      if (command.action === 'inspect' || command.action === 'acquire' || command.action === 'rollover') {
        const legacy = await this.findLegacyPending()
        if (legacy) return { status: 'legacy', ...legacy }
        if (command.action === 'inspect') {
          const [locks, kept] = await Promise.all([
            this.liveLocks(),
            storage.list<KeptDeletion>({ prefix: DELETION_GENERATION }),
          ])
          const entries = [...locks].filter(([, lock]) => lock.until <= Date.now()).map(([key]) => key.slice(LOCK.length))
          const generations: Record<string, number> = {}
          for (const [k, value] of kept) {
            if (value && Number.isSafeInteger(value.generation) && value.generation > 0) {
              generations[k.slice(DELETION_GENERATION.length)] = value.generation
            }
          }
          return {
            status: 'ok',
            entries,
            active: entries.length < locks.size,
            ...(Object.keys(generations).length > 0 ? { generations } : {}),
          }
        }
      }
      const key = LOCK + command.entryKey
      const hintKey = HINT + command.entryKey
      const generationKey = DELETION_GENERATION + command.entryKey
      const epochKey = EPOCH + command.entryKey
      if (command.action === 'hint') {
        const rows = await storage.get([hintKey, generationKey, epochKey, key, FOLDER_EPOCH_KEY])
        const hint = rows.get(hintKey) as string | undefined
        const keep = rows.get(generationKey) as KeptDeletion | undefined
        const epoch = rows.get(epochKey) as number | undefined
        const lock = rows.get(key) as Lock | undefined
        const folderEpoch = rows.get(FOLDER_EPOCH_KEY) as number | undefined
        const lockActive = Boolean(lock && (lock.pending || lock.until > Date.now()))
        return {
          status: 'ok',
          hint,
          ...(lockActive ? {} : { writeEpoch: (folderEpoch ?? 0) + (epoch ?? 0) }),
          ...(keep?.generation ? { deletionGeneration: keep.generation } : {}),
        }
      }
      if (command.action === 'acquire' || command.action === 'rollover') {
        const rows = await storage.get([key, hintKey, generationKey, 'folder', epochKey, FOLDER_EPOCH_KEY])
        const lock = rows.get(key) as Lock | undefined
        const hint = rows.get(hintKey) as string | undefined
        const keep = rows.get(generationKey) as KeptDeletion | undefined
        const folder = rows.get('folder') as string | undefined
        const epoch = rows.get(epochKey) as number | undefined
        const folderEpoch = rows.get(FOLDER_EPOCH_KEY) as number | undefined
        const currentEntryEpoch = epoch ?? 0
        const effectiveEpoch = (folderEpoch ?? 0) + currentEntryEpoch
        if (command.action === 'rollover' && lock && lock.lease === command.lease && lock.handle === handle && !lock.pending) {
          const canApplyPrev = lock.until > Date.now()
          const newLease = crypto.randomUUID()
          await storage.transaction(async txn => {
            if (canApplyPrev) {
              if (command.hint) await txn.put(hintKey, command.hint)
              else await txn.delete(hintKey)
            }
            await txn.put(epochKey, currentEntryEpoch + 1)
            await txn.put(key, { lease: newLease, handle, until: Date.now() + WRITE_LEASE_MS } satisfies Lock)
          })
          if (canApplyPrev && command.event) this.ctx.waitUntil(this.broadcastSealed(command.event, handle))
          return {
            status: 'ok',
            lease: newLease,
            hint: canApplyPrev ? (command.hint ?? undefined) : hint,
            folder: folder ?? null,
            directFinish: true,
            rollover: true,
            writeEpoch: effectiveEpoch,
            deletionGeneration: keep?.generation,
            keptDeletion: keep?.receipt,
          }
        }
        if (lock && lock.until > Date.now()) return { status: 'busy' }
        if (!lock && (this.liveLockUpperBound === null || this.liveLockUpperBound >= 32) && (await this.liveLocks()).size >= 32) {
          return { status: 'busy' }
        }
        const lease = crypto.randomUUID()
        await storage.transaction(async txn => {
          await txn.put(epochKey, currentEntryEpoch + 1)
          await txn.put(key, { lease, handle, until: Date.now() + WRITE_LEASE_MS, pending: lock?.pending } satisfies Lock)
        })
        if (!lock && this.liveLockUpperBound !== null) this.liveLockUpperBound++
        return {
          status: 'ok',
          lease,
          pending: lock?.pending,
          hint,
          folder: folder ?? null,
          directFinish: true,
          rollover: true,
          writeEpoch: effectiveEpoch,
          deletionGeneration: keep?.generation,
          keptDeletion: keep?.receipt,
        }
      }
      const lock = await storage.get<Lock>(key)
      if (!lock || lock.lease !== command.lease || lock.handle !== handle) return { status: 'stale' }
      if (command.action === 'stage') {
        if (lock.until <= Date.now() || (lock.pending && lock.pending !== command.pending)) return { status: 'stale' }
        await storage.put(key, { ...lock, pending: command.pending, until: Date.now() + WRITE_LEASE_MS })
      } else if (command.action === 'finish') {
        if (command.keep && !lock.pending) return { status: 'stale' }
        if (!lock.pending && lock.until <= Date.now()) return { status: 'stale' }
        const receipt = command.keep && lock.pending ? await deletionReceipt(lock.pending) : undefined
        await storage.transaction(async txn => {
          if (receipt) {
            // Fence queued deletes in the same transaction that clears the pending request.
            const generation = ((await txn.get<KeptDeletion>(generationKey))?.generation ?? 0) + 1
            if (!Number.isSafeInteger(generation)) throw new Error('Deletion generation exhausted')
            await txn.put(generationKey, { generation, receipt } satisfies KeptDeletion)
          }
          if (command.hint) await txn.put(hintKey, command.hint)
          else await txn.delete(hintKey)
          await txn.delete(key)
        })
        if (this.liveLockUpperBound !== null && this.liveLockUpperBound > 0) this.liveLockUpperBound--
        if (command.event) this.ctx.waitUntil(this.broadcastSealed(command.event, handle))
      } else if (lock.pending) {
        await storage.put(key, { ...lock, until: 0 })
      } else {
        await storage.delete(key)
        if (this.liveLockUpperBound !== null && this.liveLockUpperBound > 0) this.liveLockUpperBound--
      }
      if (command.action === 'finish') {
        const keep = command.keep ? await storage.get<KeptDeletion>(generationKey) : undefined
        return { status: 'ok', ...(keep?.generation ? { deletionGeneration: keep.generation } : {}) }
      }
      return { status: 'ok' }
    })
  }

  private async findLegacyPending(): Promise<{ entryKey: string; pending: string } | null> {
    if (this.legacyPendingCleared) return null
    const storage = this.ctx.storage
    if (await storage.get<boolean>(LEGACY_PENDING_CLEARED_KEY)) {
      this.legacyPendingCleared = true
      return null
    }
    const old = await storage.list<string>({ prefix: PENDING_UPLOAD_PREFIX, limit: 1 })
    for (const [key, pending] of old) {
      return { entryKey: key.slice(PENDING_UPLOAD_PREFIX.length), pending }
    }
    await storage.put(LEGACY_PENDING_CLEARED_KEY, true)
    this.legacyPendingCleared = true
    return null
  }

  private async liveLocks() {
    const locks = await this.ctx.storage.list<Lock>({ prefix: LOCK })
    for (const [key, lock] of locks) {
      if (!lock.pending && lock.until <= Date.now()) {
        await this.ctx.storage.delete(key)
        locks.delete(key)
      }
    }
    this.liveLockUpperBound = locks.size
    return locks
  }

  private broadcastSealed(payload: string, handle: string) {
    return this.serializeSocketEvent(async () => {
      const sockets = await this.authorizedSockets()
      this.sendTo(sockets.filter(s => s.handle !== handle), JSON.stringify({ type: 'SEALED_DIARY', payload }))
    })
  }

  // Folder and preference envelopes are opened by the authenticated service.
  // CAS on both prevents a folder switch racing a preference reservation.
  async pointers(): Promise<Pointers> {
    return this.serialize(async () => {
      const rows = await this.ctx.storage.get<string>(['folder', PREFERENCE_WRITE_KEY])
      return { folder: rows.get('folder'), preferences: rows.get(PREFERENCE_WRITE_KEY) }
    })
  }

  async swapPointer(expected: Pointers, field: keyof Pointers, value: string | null, accountKey: string, handle: string, selecting = false): Promise<boolean> {
    return this.serialize(async () => {
      const storage = this.ctx.storage
      if (!(await activePasskeySessionHandles([handle], this.env)).has(handle)) throw new Error('Unauthorized')
      const rows = await storage.get<string>(['folder', PREFERENCE_WRITE_KEY])
      if (expected.folder !== rows.get('folder') || expected.preferences !== rows.get(PREFERENCE_WRITE_KEY)) return false
      if (value !== null && !SEALED.test(value)) throw new Error('Invalid pointer')
      if (field === 'preferences') {
        if (!value) throw new Error('Missing reservation')
        await storage.put(PREFERENCE_WRITE_KEY, value)
        return true
      }
      if (expected.folder || selecting) {
        if ((await this.liveLocks()).size || (await this.findLegacyPending()) !== null) {
          throw new Error('Diary activity is in progress')
        }
        await this.env.S3_SYNC_INDEX.getByName(accountKey).resetAllData()
        await this.clearPrefixes([HINT])
      }
      await storage.transaction(async txn => {
        await txn.delete(PREFERENCE_WRITE_KEY)
        if (expected.folder || selecting) {
          const folderEpoch = (await txn.get<number>(FOLDER_EPOCH_KEY)) ?? 0
          await txn.put(FOLDER_EPOCH_KEY, folderEpoch + 1)
        }
        if (value) await txn.put('folder', value)
        else await txn.delete('folder')
      })
      if (expected.folder || selecting) this.queueSyncEvent({ type: 'FOLDER_CHANGED' }, handle)
      return true
    })
  }

  private async clearPrefixes(prefixes: string[]) {
    for (const prefix of prefixes) {
      for (;;) {
        const rows = await this.ctx.storage.list({ prefix, limit: 128 })
        if (!rows.size) break
        await this.ctx.storage.delete([...rows.keys()])
        if (rows.size < 128) break
      }
    }
  }

  async retireLegacyCaches(): Promise<void> {
    return this.serialize(async () => {
      if (await this.ctx.storage.get('retired:v3')) return
      await this.clearPrefixes(['file:', 'create:', UPLOAD_RECEIPT_PREFIX])
      await this.ctx.storage.delete(FILE_ID_POOL_KEY)
      await this.ctx.storage.put('retired:v3', true)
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
      await this.clearPrefixes(['file:', 'create:', UPLOAD_RECEIPT_PREFIX, PENDING_UPLOAD_PREFIX, LOCK, HINT, DELETION_GENERATION, EPOCH])
      this.liveLockUpperBound = 0
      await this.ctx.storage.delete(['folder', PREFERENCE_WRITE_KEY, FILE_ID_POOL_KEY, FOLDER_EPOCH_KEY])
      await this.ctx.storage.put(LEGACY_PENDING_CLEARED_KEY, true)
      this.legacyPendingCleared = true
    })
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
    return new Response(null, { status: 404 })
  }
}
