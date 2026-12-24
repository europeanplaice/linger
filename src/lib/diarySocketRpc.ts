import { MAX_WS_WRITE_RPC_BYTES, type WriteCommand, type WriteReply } from './diaryProtocol'

const WS_OPEN = 1
const WS_RPC_TIMEOUT_MS = 10_000

interface PendingRpc {
  socket: WebSocket
  resolve: (reply: WriteReply) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
}

let activeSocket: WebSocket | null = null
const pendingRpcs = new Map<string, PendingRpc>()

function settlePending(id: string): PendingRpc | null {
  const entry = pendingRpcs.get(id)
  if (!entry) return null
  pendingRpcs.delete(id)
  clearTimeout(entry.timer)
  entry.cleanupAbort?.()
  return entry
}

function rejectSocketPending(socket: WebSocket, reason: string): void {
  for (const [id, entry] of pendingRpcs) {
    if (entry.socket !== socket) continue
    settlePending(id)?.reject(new Error(reason))
  }
}

/**
 * Registers an open DiaryWriter WebSocket for low-latency write RPCs.
 * Returns an unregister callback that rejects any in-flight RPCs on that socket.
 */
export function registerDiaryWriteSocket(socket: WebSocket): () => void {
  activeSocket = socket
  return () => {
    if (activeSocket === socket) activeSocket = null
    rejectSocketPending(socket, 'Diary WebSocket closed')
  }
}

export function isDiaryWriteSocketOpen(): boolean {
  return Boolean(activeSocket && activeSocket.readyState === WS_OPEN)
}

/**
 * Dispatches an incoming parsed JSON WebSocket frame to a waiting write RPC.
 * Returns true if the frame was a WRITE_REPLY and was consumed.
 */
export function handleDiaryWriteSocketReply(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') return false
  const msg = parsed as Record<string, unknown>
  if (msg.type !== 'WRITE_REPLY' || typeof msg.id !== 'string') return false
  const entry = settlePending(msg.id)
  if (!entry) return true
  const reply = msg.reply
  if (!reply || typeof reply !== 'object' || typeof (reply as { status?: unknown }).status !== 'string') {
    entry.reject(new Error('Invalid write reply'))
    return true
  }
  entry.resolve(reply as WriteReply)
  return true
}

/**
 * Sends a WriteCommand over the active WebSocket if open and within size bounds.
 * Returns null if no open WebSocket is available (caller may fall back to HTTP).
 * Once sent, mid-flight close/abort/timeout rejects rather than returning null so
 * non-idempotent commands are never silently re-issued over HTTP.
 */
export function sendDiaryWriteViaSocket(input: WriteCommand, signal?: AbortSignal): Promise<WriteReply | null> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
  }
  const socket = activeSocket
  if (!socket || socket.readyState !== WS_OPEN) return Promise.resolve(null)

  const id = crypto.randomUUID()
  const payload = JSON.stringify({ type: 'WRITE_CMD', id, command: input })
  if (payload.length > MAX_WS_WRITE_RPC_BYTES) return Promise.resolve(null)

  return new Promise<WriteReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      settlePending(id)?.reject(new Error('Diary WebSocket RPC timed out'))
    }, WS_RPC_TIMEOUT_MS)

    let cleanupAbort: (() => void) | undefined
    if (signal) {
      const onAbort = () => {
        settlePending(id)?.reject(
          signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'),
        )
      }
      signal.addEventListener('abort', onAbort, { once: true })
      cleanupAbort = () => signal.removeEventListener('abort', onAbort)
    }

    pendingRpcs.set(id, { socket, resolve, reject, timer, cleanupAbort })
    try {
      socket.send(payload)
    } catch (error) {
      settlePending(id)
      // If send itself threw before transmission, fall back to HTTP only when socket isn't open.
      reject(error instanceof Error ? error : new Error('Diary WebSocket send failed'))
    }
  })
}
