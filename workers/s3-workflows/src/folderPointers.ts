import { durableSessionHandle } from '../../../functions/_shared/authStore'
import type { DiaryWriterAuth, PreferenceWriteInput, PreferenceWriteResult } from '../../../functions/_shared/diaryWriter'
import { invalidateFolderScopedS3Cache, saveSession, type SessionData } from '../../../functions/_shared/session'
import { openVaultValue, sealVaultValue } from '../../../functions/_shared/vaultCrypto'
import type { WorkflowEnv } from './types'

interface PreferenceWriter {
  folderId: string
  operationId: string
  expiresAt: number
  reservedId?: string
}

type Change = { action: 'get' } | { action: 'invalidate'; expectedFolderId?: string }
  | { action: 'claim' | 'select'; folderId: string }

// The service has already authenticated this account. Only ciphertext and
// session digests cross the object boundary, including on S3 requests.
export async function folderPointer(env: WorkflowEnv, auth: DiaryWriterAuth, session: SessionData, change: Change): Promise<string | null> {
  const { accountKey, vaultKey, sessionId } = auth
  if (!vaultKey) throw new Error('Vault locked')
  const writer = env.DIARY_WRITER.getByName(accountKey)
  const handle = await durableSessionHandle(sessionId, env)
  await writer.retireLegacyCaches()
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await writer.pointers()
    const current = state.folder ? await openVaultValue<string>(vaultKey, accountKey, 'diary-writer:folder', state.folder) : null
    let next = current
    if (change.action === 'get') next ??= session.folder_id ?? null
    if (change.action === 'claim') next ??= change.folderId
    if (change.action === 'select') next = change.folderId
    if (change.action === 'invalidate' && (!change.expectedFolderId || current === change.expectedFolderId)) next = null
    if (next && !/^[\w-]{1,256}$/.test(next)) throw new Error('FOLDER_UNAVAILABLE')
    if (next !== current) {
      if (state.preferences) {
        const prefs = await openVaultValue<PreferenceWriter>(vaultKey, accountKey, 'diary-writer:preferences:writer', state.preferences)
        if (prefs.expiresAt > Date.now()) throw new Error('Preference write in progress')
      }
      const sealed = next && await sealVaultValue(vaultKey, accountKey, 'diary-writer:folder', next)
      if (!await writer.swapPointer(state, 'folder', sealed, accountKey, handle, change.action === 'select')) continue
    }
    if ((session.folder_id ?? null) !== next) {
      session.folder_id = next ?? undefined
      session.changes_start_page_token = undefined
      invalidateFolderScopedS3Cache(session)
      await saveSession(sessionId, session, env)
    }
    return next
  }
  throw new Error('Diary writer is busy')
}

export async function preferenceWrite(env: WorkflowEnv, input: PreferenceWriteInput): Promise<PreferenceWriteResult> {
  const { accountKey, vaultKey, sessionId, operationId, folderId } = input
  if (!vaultKey) throw new Error('Vault locked')
  const writer = env.DIARY_WRITER.getByName(accountKey)
  const handle = await durableSessionHandle(sessionId, env)
  const purpose = 'diary-writer:preferences:writer'
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await writer.pointers()
    if (!state.folder || await openVaultValue(vaultKey, accountKey, 'diary-writer:folder', state.folder) !== folderId) {
      return { status: 'stale' }
    }
    const prev = state.preferences ? await openVaultValue<PreferenceWriter>(vaultKey, accountKey, purpose, state.preferences) : undefined
    const now = Date.now()
    const active = prev && prev.folderId === folderId && prev.expiresAt > now
    let next: PreferenceWriter
    if (input.action === 'acquire') {
      if (active && prev.operationId !== operationId) return { status: 'busy' }
      next = { folderId, operationId, expiresAt: now + 60_000, reservedId: prev?.reservedId }
    } else {
      if (!active || prev.operationId !== operationId) return { status: 'stale' }
      next = input.action === 'reserve' ? { ...prev, reservedId: input.fileId } : { ...prev, expiresAt: 0 }
    }
    const sealed = await sealVaultValue(vaultKey, accountKey, purpose, next)
    if (await writer.swapPointer(state, 'preferences', sealed, accountKey, handle)) {
      return input.action === 'acquire' ? { status: 'ok', reservedId: next.reservedId } : { status: 'ok' }
    }
  }
  return { status: 'busy' }
}
