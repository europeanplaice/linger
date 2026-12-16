type EntryVersion = { id: string; version?: string | null }

export function canLeaveDiary(editorDirty: boolean, backgroundSaving: boolean): boolean {
  return !editorDirty && !backgroundSaving
}

export function needsVersionCheck(
  current: EntryVersion | null, baseVersion?: string | null, force = false,
): boolean {
  if (force) return false
  return current ? !current.version || current.version !== baseVersion : baseVersion != null
}

export function matchesDeleteTarget(
  current: EntryVersion, fileId: string, baseVersion?: string,
): boolean {
  return !!baseVersion && current.id === fileId && current.version === baseVersion
}

// Without Web Locks, serialize callers in this tab only. Never retry a failed write.
const pending = new Map<string, Promise<void>>()

export async function withDiaryLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(key, run)
  }
  const previous = pending.get(key)
  let release!: () => void
  const next = new Promise<void>(resolve => { release = resolve })
  pending.set(key, next)
  try {
    await previous
    return await run()
  } finally {
    release()
    if (pending.get(key) === next) pending.delete(key)
  }
}
