import type { Data, Env } from './session'
import { jsonResponse } from './session'
import type { DriveFileMeta } from './drive'
import type { DiaryFolderSharing, DiarySyncChange } from '../../src/types'

export interface DiaryWriterAuth {
  vaultKey?: string // request-scoped; never persisted
  sessionId: string
  accountKey: string
  accessToken: string
  expiresAt: number
  idToken?: string
}

export interface DiaryMutationInput extends DiaryWriterAuth {
  date: string
  method: 'POST' | 'DELETE'
  body?: string
  fileId?: string
  baseVersion?: string
}

export interface DiaryFolderSelection extends DiaryWriterAuth {
  folderId: string
  allowEmpty?: boolean
  acknowledgeSharing?: Exclude<DiaryFolderSharing, 'private'>
}

export type DiaryUploadInput = DiaryWriterAuth & { date: string; operationId: string } & (
  | { action: 'prepare'; origin: string; bytes: number; fileId?: string; baseVersion?: string | null; force?: boolean }
  | { action: 'complete' }
)

export type DiaryUploadResult =
  | { status: 200; body: { uploadUrl: string } | { meta: DriveFileMeta } }
  | { status: 409; body: { conflict: DriveFileMeta | null; canRebase: boolean } }
  | { status: number; body: { error: string }; retryAfter?: string }

export const DIARY_UPLOAD_URL = 'https://diary-writer.internal/upload'
export const DIARY_WS_URL = 'https://diary-writer.internal/ws'
export const DIARY_WS_SESSION_HEADER = 'X-Linger-Session-Handle'
export const DIARY_WS_TICKET_HEADER = 'X-Linger-WebSocket-Ticket'
export const DIARY_WS_TICKET_TTL_SECONDS = 30

function wsTicketCookieName(connectionId: string, secure = false): string {
  return `${secure ? '__Secure-' : ''}linger_diary_ws_${connectionId}`
}

export function makeWsTicketCookie(connectionId: string, ticket: string, secure: boolean): string {
  return `${wsTicketCookieName(connectionId, secure)}=${ticket}; HttpOnly${secure ? '; Secure' : ''}; SameSite=Strict; Path=/ws/diary; Max-Age=${DIARY_WS_TICKET_TTL_SECONDS}`
}

export function readWsTicketCookie(request: Request, connectionId: string): string | null {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(connectionId)) return null
  const parts = (request.headers.get('Cookie') ?? '').split(';').map(part => part.trim())
  for (const name of [wsTicketCookieName(connectionId, true), wsTicketCookieName(connectionId, false)]) {
    const prefix = `${name}=`
    const cookie = parts.find(part => part.startsWith(prefix))
    const ticket = cookie?.slice(prefix.length)
    if (ticket && /^[A-Za-z0-9_-]{32}$/.test(ticket)) return ticket
  }
  return null
}

export function diaryUploadResponse(result: DiaryUploadResult): Response {
  const retryAfter = 'retryAfter' in result ? result.retryAfter : undefined
  return jsonResponse(result.body, result.status, retryAfter ? { 'Retry-After': retryAfter } : undefined)
}

export interface DiaryWriterService {
  getDiaryEntryMeta(input: DiaryWriterAuth & { date: string }): Promise<DriveFileMeta | null>
  ensureDiaryFolder(input: DiaryWriterAuth): Promise<string>
  selectDiaryFolder(input: DiaryFolderSelection): Promise<string>
  mutateDiaryEntry(input: DiaryMutationInput): Promise<Response>
  uploadDiaryEntry(input: DiaryUploadInput): Promise<DiaryUploadResult>
  issueWsTicket(input: DiaryWriterAuth): Promise<string>
  notifySyncEvent(input: DiaryWriterAuth & { event: DiarySyncChange }): Promise<void>
}

// Never fall back to an uncoordinated write when the service is unavailable.
export const forwardDiaryMutation: PagesFunction<Env, 'date', Data> = async context => {
  const date = context.params.date as string
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return jsonResponse({ error: 'Invalid date' }, 400)
  const accountKey = context.data.session?.user_id
  if (!accountKey) return jsonResponse({ error: 'Please sign in again' }, 401)
  const writer = context.env.S3_WORKFLOW_SERVICE
  if (!writer) return jsonResponse({ error: 'Diary writer temporarily unavailable' }, 503)

  let body: string | undefined
  if (context.request.method === 'POST') {
    // Bound the actual streamed body, including requests without Content-Length.
    const reader = context.request.body?.getReader()
    if (!reader) return jsonResponse({ error: 'Invalid JSON body' }, 400)
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 1_000_000) {
        await reader.cancel()
        return jsonResponse({ error: 'Entry is too large' }, 413)
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    body = new TextDecoder().decode(bytes)
  }
  try {
    return await writer.mutateDiaryEntry({
      sessionId: context.data.sessionId, accountKey,
      vaultKey: context.data.session.vault_key,
      accessToken: context.data.accessToken,
      expiresAt: context.data.session.expires_at ?? 0,
      idToken: context.data.idToken,
      date,
      method: context.request.method === 'DELETE' ? 'DELETE' : 'POST', body,
      fileId: context.request.headers.get('X-Linger-File-Id') ?? undefined,
      baseVersion: context.request.headers.get('If-Match') ?? undefined,
    })
  } catch {
    return jsonResponse({ error: 'Diary writer temporarily unavailable' }, 503)
  }
}
