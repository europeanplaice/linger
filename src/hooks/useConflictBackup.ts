import { useEffect, useState } from 'react'
import { conflictBackups, subscribeConflictBackups, type ConflictBackup } from '../lib/conflictBackup'

export function useConflictBackup(owner: string | null, date: string) {
  const [record, setRecord] = useState<{ owner: string; date: string; value: ConflictBackup } | null>(null)
  useEffect(() => {
    setRecord(null)
    if (!owner) return
    let stale = false
    const unsubscribe = subscribeConflictBackups((account, day, value) => {
      if (owner !== account || date !== day) return
      stale = true
      setRecord({ owner, date, value })
    })
    void conflictBackups(owner).get(date).then(value => {
      if (value && !stale) setRecord({ owner, date, value })
    }).catch(() => {})
    return () => { stale = true; unsubscribe() }
  }, [date, owner])

  const backup = record?.owner === owner && record.date === date ? record.value : null
  async function forget() {
    if (!owner || !backup) return false
    const store = conflictBackups(owner)
    // Two tabs can preserve different pairs in the same millisecond.
    const removed = await store.remove(date, current =>
      current.savedAt === backup.savedAt &&
      current.local === backup.local &&
      current.remote === backup.remote
    )
    // Refresh a stale view without retrying the deletion against the replacement.
    const latest = removed ? null : await store.get(date)
    setRecord(current => {
      if (current !== record) return current
      return latest ? { owner, date, value: latest } : null
    })
    return latest === null
  }
  return { backup, forget }
}
