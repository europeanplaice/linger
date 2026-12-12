import { jsonResponse } from './session'
import type { DriveFileMeta } from './drive'
import type { DiaryFolderSharing, DiarySyncChange } from '../../src/types'

export interface DiaryWriterAuth {
  vaultKey?: string // request-scoped; never persisted
  sessionId: string
  accountKey: string
  accessToken?: string
  expiresAt?: number
  idToken?: string
}

export type PreferenceWriteInput = DiaryWriterAuth & { folderId: string; operationId: string } & (
  | { action: 'acquire' | 'release' }
  | { action: 'reserve'; fileId: string }
)
export type PreferenceWriteResult = { status: 'ok'; reservedId?: string } | { status: 'busy' | 'stale' }

export interface DiaryMutationInput extends DiaryWriterAuth {
  accessToken: string
  expiresAt: number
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

export type DiaryUploadInput = DiaryWriterAuth & { accessToken: string; expiresAt: number; date: string; operationId: string } & (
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
  coordinatePreferenceWrite(input: PreferenceWriteInput): Promise<PreferenceWriteResult>
  getDiaryEntryMeta(input: DiaryWriterAuth & { date: string }): Promise<DriveFileMeta | null>
  getDiaryFolderId(input: DiaryWriterAuth): Promise<string | null>
  claimDiaryFolder(input: DiaryWriterAuth & { folderId: string }): Promise<string>
  invalidateDiaryFolder(input: DiaryWriterAuth & { expectedFolderId?: string }): Promise<string | null>
  ensureDiaryFolder(input: DiaryWriterAuth): Promise<string>
  selectDiaryFolder(input: DiaryFolderSelection): Promise<string>
  mutateDiaryEntry(input: DiaryMutationInput): Promise<Response>
  uploadDiaryEntry(input: DiaryUploadInput): Promise<DiaryUploadResult>
  markEntryDeleted(input: DiaryWriterAuth & { date: string }): Promise<void>
  getEntryFileIdHint(input: DiaryWriterAuth & { date: string }): Promise<string | null>
  issueWsTicket(input: DiaryWriterAuth): Promise<string>
  notifySyncEvent(input: DiaryWriterAuth & { event: DiarySyncChange }): Promise<void>
}
