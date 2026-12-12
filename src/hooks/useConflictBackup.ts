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
    if (!owner || !backup) return
    const removed = await conflictBackups(owner).remove(date, current => current.savedAt === backup.savedAt)
    if (removed) setRecord(current => current === record ? null : current)
  }
  return { backup, forget }
}
