import { useEffect, useRef } from 'react'
import { apiFetch, TokenExpiredError } from '../api/driveEntries'

export type DiarySocketEvent =
  | { type: 'DIARY_UPDATED'; date: string; version?: string; sourceSessionId?: string }
  | { type: 'DIARY_REMOVED'; date: string; sourceSessionId?: string }
  | { type: 'MILESTONES_UPDATED'; sourceSessionId?: string }
  | { type: 'S3_STATUS_UPDATED'; date: string; sourceSessionId?: string }
  | { type: 'SESSION_REVOKED'; sessionId: string }

const HEARTBEAT_INTERVAL_MS = 45_000
const BASE_RECONNECT_MS = 1_000
const MAX_RECONNECT_MS = 30_000

function isDiarySocketEvent(value: unknown): value is DiarySocketEvent {
  if (!value || typeof value !== 'object' || !('type' in value)) return false
  const type = (value as { type?: unknown }).type
  return type === 'DIARY_UPDATED'
    || type === 'DIARY_REMOVED'
    || type === 'MILESTONES_UPDATED'
    || type === 'S3_STATUS_UPDATED'
    || type === 'SESSION_REVOKED'
}

export function useDiarySocket(enabled: boolean, onEvent: (event: DiarySocketEvent) => void): void {
  const onEventRef = useRef(onEvent)
  useEffect(() => {
    onEventRef.current = onEvent
  }, [onEvent])

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof WebSocket === 'undefined') return

    let disposed = false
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
      if (disposed || reconnectTimer !== null) return
      const delay = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** Math.min(attempt, 5))
      attempt += 1
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        void connect()
      }, delay)
    }

    const connect = async () => {
      if (disposed) return
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        scheduleReconnect()
        return
      }

      ticketController?.abort()
      ticketController = new AbortController()
      try {
        const { data } = await apiFetch<{ ticket: string }>('/api/drive/ws-ticket', {
          method: 'POST',
          signal: ticketController.signal,
        })
        if (disposed || !data?.ticket) return

        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
        const socketUrl = `${protocol}//${window.location.host}/ws/diary?ticket=${encodeURIComponent(data.ticket)}`
        const socket = new WebSocket(socketUrl)
        ws = socket

        socket.addEventListener('open', () => {
          if (disposed) {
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
        })

        socket.addEventListener('message', (message) => {
          if (disposed || typeof message.data !== 'string' || message.data === 'pong') return
          try {
            const parsed: unknown = JSON.parse(message.data)
            if (isDiarySocketEvent(parsed)) {
              onEventRef.current(parsed)
            }
          } catch {
            // Ignore malformed socket payloads.
          }
        })

        socket.addEventListener('close', (closeEvent) => {
          if (ws === socket) ws = null
          clearTimers()
          if (!disposed && closeEvent.code !== 1000 && closeEvent.code !== 4401) {
            scheduleReconnect()
          }
        })

        socket.addEventListener('error', () => {
          // Close event follows and handles backoff reconnection.
        })
      } catch (error) {
        if (disposed) return
        if (error instanceof DOMException && error.name === 'AbortError') return
        if (error instanceof TokenExpiredError) return
        scheduleReconnect()
      }
    }

    const handleOnline = () => {
      if (!disposed && !ws && reconnectTimer === null) {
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
  }, [enabled])
}
