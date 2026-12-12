import { SecureLocalData } from './secureLocalData'

export interface ConflictBackup {
  local: string
  remote: string | null
  savedAt: number
}

// Separate from drafts so saving and replay cannot consume the reviewed pair.
export function conflictBackups(owner: string) {
  return new SecureLocalData<ConflictBackup>('conflict-backup', owner)
}

type Listener = (owner: string, date: string, backup: ConflictBackup) => void
const listeners = new Set<Listener>()

export function subscribeConflictBackups(listener: Listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export async function preserveConflict(owner: string, date: string, local: string, remote: string | null) {
  const backup = await conflictBackups(owner).update(date, () => ({ local, remote, savedAt: Date.now() }))
  for (const notify of listeners) notify(owner, date, backup)
}
