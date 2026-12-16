import { PREFERENCE_BYTES, readLimitedText } from './limitedResponse'
import { parsePreferences, type Preferences } from '../lib/preferencesSchema'
import { accountRequest } from '../lib/accountSession'
import { apiFetch, clearCachedFolderId, driveFetch, escapeDriveQueryValue, resolveCurrentFolderId } from './driveEntries'
import { createJsonFile, updateJsonFile } from './driveJsonFile'

export { parsePreferences, type Preferences }

const FILES = 'https://www.googleapis.com/drive/v3/files'
const NAME = 'settings.json'

export class PreferenceWriterBusy extends Error {}

type Coordination = { status: 'ok' | 'busy' | 'stale'; reservedId?: string }

async function coordinate(folderId: string, operationId: string, signal: AbortSignal, action: 'acquire' | 'reserve' | 'release', fileId?: string) {
  const { status, data } = await apiFetch<Coordination>('/api/drive/preferences', {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, folderId, operationId, fileId }),
  }, [409])
  if (status === 409 && data.status === 'busy') throw new PreferenceWriterBusy()
  if (status === 409 && data.status === 'stale') clearCachedFolderId()
  if (status !== 200 || data?.status !== 'ok') throw new Error('Preference writer unavailable')
  return data
}

async function locatePreferences(folder: string, account: ReturnType<typeof accountRequest>, signal: AbortSignal, reservedId?: string) {
  const q = `name='${NAME}' and '${escapeDriveQueryValue(folder)}' in parents and trashed=false and mimeType='application/json'`
  const list = await driveFetch(`${FILES}?q=${encodeURIComponent(q)}&fields=files(id,name)&orderBy=modifiedTime%20desc&pageSize=10`, {}, { signal })
  const { files } = await list.json() as { files: { id: string; name: string }[] }
  const file = files.find(f => f.name === NAME && f.id)
  if (file || !reservedId) return { id: file?.id }

  // A preceding create may have succeeded even if its response was lost
  // or the Drive filename index hasn't caught up. Check the ID directly.
  account.assertCurrent()
  const response = await driveFetch(`${FILES}/${encodeURIComponent(reservedId)}?fields=id,name,mimeType,parents,trashed`, {}, { signal, acceptStatuses: [404] })
  if (response.status === 404) {
    await response.body?.cancel()
    return { createId: reservedId }
  }
  const meta = await response.json() as { id: string; name: string; mimeType: string; parents?: string[]; trashed?: boolean }
  if (meta.id === reservedId && meta.name === NAME && !meta.trashed && meta.mimeType === 'application/json' && meta.parents?.includes(folder)) {
    return { id: reservedId }
  }
  return {}
}

export async function syncDrivePreferences(edits: Preferences, initial: Preferences, signal: AbortSignal) {
  const account = accountRequest()
  const folder = await resolveCurrentFolderId(signal)
  account.assertCurrent()
  const writing = Object.keys(edits).length > 0
  const operationId = crypto.randomUUID()
  // End client work well before the writer's 60s crash-recovery deadline.
  const deadline = Date.now() + 30_000
  const work = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  const lease = writing ? await coordinate(folder, operationId, work, 'acquire') : null
  try {
    account.assertCurrent()
    const { id, createId } = await locatePreferences(folder, account, work, lease?.reservedId)
    account.assertCurrent()
    let remote: Preferences = {}
    if (id) {
      const body = await driveFetch(`${FILES}/${encodeURIComponent(id)}?alt=media`, {}, { signal: work })
      remote = parsePreferences(JSON.parse(await readLimitedText(body, PREFERENCE_BYTES)))
      account.assertCurrent()
    }
    if (!writing) return remote

    let target = id ?? createId
    if (!target) {
      const res = await driveFetch(`${FILES}/generateIds?count=1&space=drive&type=files`, {}, { signal: work })
      const { ids } = await res.json() as { ids: string[] }
      account.assertCurrent()
      target = ids[0]
      if (!target) throw new Error('Missing Drive file ID')
      await coordinate(folder, operationId, work, 'reserve', target)
    }
    account.assertCurrent()
    if (Date.now() >= deadline) throw new Error('Preference write expired')
    const merged = parsePreferences({ ...(id ? remote : initial), ...edits })
    const json = JSON.stringify(merged)
    const saved = id
      ? await updateJsonFile(id, json, account, work)
      : await createJsonFile({ name: NAME, id: target }, folder, json, account, work)
    if (saved?.id !== target) throw new Error('Could not save settings')
    return merged
  } finally {
    if (lease) {
      account.assertCurrent()
      // A confirmed upload stays confirmed even if releasing the lease fails.
      await coordinate(folder, operationId, AbortSignal.timeout(5_000), 'release').catch(() => {})
    }
  }
}
