import type { PublicChange } from '../../src/lib/diaryProtocol'
import type { DiaryFolderSharing } from '../../src/types'

export interface DiaryWriterAuth {
  vaultKey?: string // request-scoped; never persisted
  sessionId: string
  accountKey: string
}

export type PreferenceWriteInput = DiaryWriterAuth & { folderId: string; operationId: string } & (
  | { action: 'acquire' | 'release' }
  | { action: 'reserve'; fileId: string }
)
export type PreferenceWriteResult = { status: 'ok'; reservedId?: string } | { status: 'busy' | 'stale' }

export interface DiaryFolderSelection extends DiaryWriterAuth {
  folderId: string
  allowEmpty?: boolean
  acknowledgeSharing?: Exclude<DiaryFolderSharing, 'private'>
}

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

export interface DiaryWriterService {
  coordinatePreferenceWrite(input: PreferenceWriteInput): Promise<PreferenceWriteResult>
  getDiaryFolderId(input: DiaryWriterAuth): Promise<string | null>
  claimDiaryFolder(input: DiaryWriterAuth & { folderId: string }): Promise<string>
  invalidateDiaryFolder(input: DiaryWriterAuth & { expectedFolderId?: string }): Promise<string | null>
  ensureDiaryFolder(input: DiaryWriterAuth): Promise<string>
  selectDiaryFolder(input: DiaryFolderSelection): Promise<string>
  issueWsTicket(input: DiaryWriterAuth): Promise<string>
  notifySyncEvent(input: DiaryWriterAuth & { event: PublicChange }): Promise<void>
}
