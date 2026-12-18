import { diaryCrypto } from '../lib/diaryCrypto'
import { handleDiaryWriteSocketReply, registerDiaryWriteSocket } from '../lib/diarySocketRpc'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '../api/driveEntries'
import type { BackfillProgress, BulkOperation, DiaryFolderSharing, DiarySocketClientMessage, DiarySocketEvent } from '../types'
import { useLatestRef } from './useEvent'

const HEARTBEAT_INTERVAL_MS = 45_000
const BASE_RECONNECT_MS = 1_000
const MAX_RECONNECT_MS = 30_000
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const BULK_ID_RE = /^[0-9a-f-]{36}$/

function isBulkOperation(value: unknown): value is BulkOperation {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.operationId === 'string' && BULK_ID_RE.test(v.operationId) && (v.kind === 'import' || v.kind === 'migrate')
}

function isValidBackfillProgress(value: unknown): value is BackfillProgress {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.total === 'number' && typeof v.done === 'number'
    && Array.isArray(v.failed) && v.failed.every(item => typeof item === 'string')
    && (v.finishedAt === undefined || typeof v.finishedAt === 'string')
    && (v.updatedAt === undefined || typeof v.updatedAt === 'string')
}

function isValidSharing(value: unknown): value is DiaryFolderSharing {
  return value === 'private' || value === 'shared' || value === 'unknown'
}

function isDiarySocketEvent(value: unknown): value is DiarySocketEvent {
  if (!value || typeof value !== 'object' || !('type' in value)) return false
  const v = value as Record<string, unknown>
  switch (v.type) {
    case 'MILESTONES_UPDATED':
    case 'PREFERENCES_UPDATED':
    case 'SESSION_REVOKED':
    case 'S3_SETTINGS_UPDATED':
    case 'FOLDER_CHANGED':
      return true
    case 'DIARY_UPDATED':
      return typeof v.date === 'string' && DATE_RE.test(v.date)
        && (v.version === undefined || typeof v.version === 'string')
        && (v.source === undefined || v.source === 'share')
    case 'DIARY_REMOVED':
    case 'S3_STATUS_UPDATED':
      return typeof v.date === 'string' && DATE_RE.test(v.date)
    case 'S3_BACKFILL_PROGRESS':
      return (v.progress === null || isValidBackfillProgress(v.progress))
        && (v.lastSyncError === undefined || v.lastSyncError === null || typeof v.lastSyncError === 'string')
        && (v.lastSyncErrorAt === undefined || v.lastSyncErrorAt === null || typeof v.lastSyncErrorAt === 'string')
    case 'PASSKEYS_UPDATED':
      return v.action === 'added' || v.action === 'renamed' || v.action === 'deleted'
    case 'FOLDER_SHARING_UPDATED':
      return isValidSharing(v.sharing)
    case 'BULK_OPERATION_STARTED':
      return isBulkOperation(v)
    case 'BULK_OPERATION_FINISHED':
      return typeof v.count === 'number' && Number.isFinite(v.count) && isBulkOperation(v)
    case 'BULK_OPERATIONS_ACTIVE':
      return Array.isArray(v.operations) && v.operations.every(isBulkOperation)
    case 'EDITING_PRESENCE':
      return Array.isArray(v.dates) && v.dates.every(d => typeof d === 'string' && DATE_RE.test(d))
    case 'CONNECTED_SESSIONS':
      return typeof v.count === 'number' && Number.isFinite(v.count) && v.count >= 0
    default:
      return false
  }
}

async function decodeEvent(value: unknown): Promise<DiarySocketEvent | null> {
  if (!value || typeof value !== 'object') return null
  const { type, payload, dates } = value as Record<string, unknown>
  if (type === 'SEALED_DIARY' && typeof payload === 'string') {
    const event = await diaryCrypto().open<unknown>('event', payload)
    return isDiarySocketEvent(event) && (event.type === 'DIARY_UPDATED' || event.type === 'DIARY_REMOVED') ? event : null
  }
  if (type === 'SEALED_BACKUP' && typeof payload === 'string') {
    const event = await diaryCrypto().openServerRecord<unknown>('backup-event', payload)
    return isDiarySocketEvent(event) && (event.type === 'S3_STATUS_UPDATED' || event.type === 'S3_BACKFILL_PROGRESS') ? event : null
  }
  if (type === 'EDITING_PRESENCE' && Array.isArray(dates)) {
    const opened = await Promise.all(dates.map(d => diaryCrypto().open<string>('presence', d)))
    const event = { type, dates: [...new Set(opened)].sort() }
    return isDiarySocketEvent(event) ? event : null
  }
  if (type === 'DIARY_UPDATED' || type === 'DIARY_REMOVED' || type === 'S3_STATUS_UPDATED' || type === 'S3_BACKFILL_PROGRESS') return null
  return isDiarySocketEvent(value) ? value : null
}

export interface UseDiarySocketResult {
  connected: boolean
  send: (message: DiarySocketClientMessage) => void
}

export function useDiarySocket(account: string | null, onEvent: (event: DiarySocketEvent) => void, onOpen: () => void): UseDiarySocketResult {
  const callbacks = useLatestRef({ onEvent, onOpen })
  const [connected, setConnected] = useState(false)
  const wsRef = useRef<WebSocket | null>(null)

  const outgoing = useRef(Promise.resolve())
  const send = useCallback((message: DiarySocketClientMessage) => {
    const socket = wsRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    outgoing.current = outgoing.current.then(async () => {
      if (socket !== wsRef.current) return
      let wire = message
      if (message.type === 'EDITING_STATE' && message.date) {
        wire = { ...message, date: await diaryCrypto().seal('presence', message.date) }
      } else if (message.type === 'SHARE_APPENDED') {
        wire = { ...message, date: await diaryCrypto().seal('event', { type: 'DIARY_UPDATED', date: message.date, source: 'share' }) }
      }
      if (socket === wsRef.current && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(wire))
    }).catch(() => { /* Vault locked or socket closed. */ })
  }, [])

  useEffect(() => {
    if (!account || typeof WebSocket === 'undefined') {
      setConnected(false)
      wsRef.current = null
      return
    }

    let disposed = false
    let revoked = false
    let ws: WebSocket | null = null
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let ticketController: AbortController | null = null
    let unregisterWriteSocket: (() => void) | null = null
    let attempt = 0

    const clearTimers = () => {
      unregisterWriteSocket?.()
      unregisterWriteSocket = null
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
    }

    const scheduleReconnect = () => {
      if (disposed || revoked || reconnectTimer !== null) return
      const delay = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** Math.min(attempt, 5))
      attempt += 1
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        void connect()
      }, delay)
    }

    const revoke = () => {
      if (disposed || revoked) return
      revoked = true
      setConnected(false)
      clearTimers()
      callbacks.current.onEvent({ type: 'SESSION_REVOKED' })
    }

    const connect = async () => {
      if (disposed || revoked || ws || ticketController) return
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        scheduleReconnect()
        return
      }

      const controller = new AbortController()
      ticketController = controller
      try {
        const { data } = await apiFetch<{ connectionId: string }>('/api/drive/ws-ticket', {
          method: 'POST',
          signal: controller.signal,
        })
        if (disposed || revoked) return
        if (!data?.connectionId) {
          scheduleReconnect()
          return
        }

        const socketUrl = new URL('/ws/diary', window.location.href)
        socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:'
        socketUrl.searchParams.set('connection', data.connectionId)
        const socket = new WebSocket(socketUrl)
        ws = socket
        wsRef.current = socket

        socket.addEventListener('open', () => {
          if (disposed || revoked || ws !== socket) {
            socket.close(1000)
            return
          }
          attempt = 0
          clearTimers()
          unregisterWriteSocket = registerDiaryWriteSocket(socket)
          setConnected(true)
          heartbeatTimer = setInterval(() => {
            if (socket.readyState === WebSocket.OPEN && document.visibilityState === 'visible') {
              socket.send('ping')
            }
          }, HEARTBEAT_INTERVAL_MS)
          callbacks.current.onOpen()
        })

        let incoming = Promise.resolve()
        socket.addEventListener('message', (message) => {
          if (disposed || revoked || ws !== socket || typeof message.data !== 'string' || message.data === 'pong') return
          let parsed: unknown
          try {
            parsed = JSON.parse(message.data)
          } catch {
            return
          }
          if (isDiarySocketEvent(parsed) && parsed.type === 'SESSION_REVOKED') return revoke()
          if (handleDiaryWriteSocketReply(parsed)) return
          incoming = incoming.then(async () => {
            const event = await decodeEvent(parsed)
            if (event && !disposed && !revoked && ws === socket) callbacks.current.onEvent(event)
          }).catch(() => { /* Ignore tampered or obsolete envelopes. */ })
        })

        socket.addEventListener('close', (closeEvent) => {
          if (ws !== socket) return
          ws = null
          if (wsRef.current === socket) wsRef.current = null
          setConnected(false)
          clearTimers()
          if (closeEvent.code === 4401) revoke()
          else scheduleReconnect()
        })
      } catch (error) {
        if (disposed) return
        if (error instanceof DOMException && error.name === 'AbortError') return
        // A ticket request can fail while Google credentials are refreshing.
        // Each retry picks up the current credentials.
        scheduleReconnect()
      } finally {
        ticketController = null
      }
    }

    const handleOnline = () => {
      if (!disposed && !revoked && !ws && reconnectTimer === null) {
        attempt = 0
        void connect()
      }
    }

    window.addEventListener('online', handleOnline)
    void connect()

    return () => {
      disposed = true
      setConnected(false)
      window.removeEventListener('online', handleOnline)
      ticketController?.abort()
      clearTimers()
      if (ws) {
        ws.close(1000)
        ws = null
      }
      wsRef.current = null
    }
  }, [account, callbacks])

  return { connected, send }
}
