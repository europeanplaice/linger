import { useEffect } from 'react'
import { apiFetch } from '../api/driveEntries'
import type { DiarySocketEvent } from '../types'
import { useLatestRef } from './useEvent'

const HEARTBEAT_INTERVAL_MS = 45_000
const BASE_RECONNECT_MS = 1_000
const MAX_RECONNECT_MS = 30_000

function isDiarySocketEvent(value: unknown): value is DiarySocketEvent {
  if (!value || typeof value !== 'object' || !('type' in value)) return false
  if (value.type === 'MILESTONES_UPDATED' || value.type === 'SESSION_REVOKED') return true
  return (value.type === 'DIARY_UPDATED' || value.type === 'DIARY_REMOVED' || value.type === 'S3_STATUS_UPDATED')
    && 'date' in value && typeof value.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.date)
}

export function useDiarySocket(account: string | null, onEvent: (event: DiarySocketEvent) => void, onOpen: () => void): void {
  const callbacks = useLatestRef({ onEvent, onOpen })

  useEffect(() => {
    if (!account || typeof WebSocket === 'undefined') return

    let disposed = false
    let revoked = false
    let ws: WebSocket | null = null
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let ticketController: AbortController | null = null
    let attempt = 0

    const clearTimers = () => {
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

        socket.addEventListener('open', () => {
          if (disposed || revoked || ws !== socket) {
            socket.close(1000)
            return
          }
          attempt = 0
          clearTimers()
          heartbeatTimer = setInterval(() => {
            if (socket.readyState === WebSocket.OPEN && document.visibilityState === 'visible') {
              socket.send('ping')
            }
          }, HEARTBEAT_INTERVAL_MS)
          callbacks.current.onOpen()
        })

        socket.addEventListener('message', (message) => {
          if (disposed || revoked || ws !== socket || typeof message.data !== 'string' || message.data === 'pong') return
          let parsed: unknown
          try {
            parsed = JSON.parse(message.data)
          } catch {
            return
          }
          if (!isDiarySocketEvent(parsed)) return
          if (parsed.type === 'SESSION_REVOKED') revoke()
          else callbacks.current.onEvent(parsed)
        })

        socket.addEventListener('close', (closeEvent) => {
          if (ws !== socket) return
          ws = null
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
      window.removeEventListener('online', handleOnline)
      ticketController?.abort()
      clearTimers()
      if (ws) {
        ws.close(1000)
        ws = null
      }
    }
  }, [account, callbacks])
}
