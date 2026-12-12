import { useCallback, useEffect, useRef, useState } from 'react'
import { parsePreferences, PreferenceWriterBusy, syncDrivePreferences, type Preferences } from '../api/drivePreferences'
import { authEventAccountToken, getAccountSnapshot } from '../lib/accountSession'
import { useLatestRef } from './useEvent'

// Immutable keys let two offline tabs enqueue synchronously without either
// replacing the other's work. Only remove the exact records we uploaded.
function pendingEdits(prefix: string, memory: Map<string, Preferences>) {
  const matches = (key: string) => key === prefix || key.startsWith(prefix + ':')
  const keys = new Set([...memory.keys()].filter(matches))
  try {
    for (const key of Object.keys(localStorage)) if (matches(key)) keys.add(key)
  } catch { /* Use memory if storage is unavailable. */ }
  const edits: Preferences = {}
  const records: string[] = []
  for (const key of [...keys].sort()) {
    try {
      const item = memory.get(key) ?? parsePreferences(JSON.parse(localStorage.getItem(key) ?? 'null'))
      Object.assign(edits, item)
      records.push(key)
    } catch { /* Ignore invalid or concurrently removed records. */ }
  }
  return { edits, records }
}

export function useDrivePreferences(
  owner: string | null,
  enabled: boolean,
  initial: Preferences,
  apply: (values: Preferences) => void,
  notify: () => void,
) {
  const callbacks = useLatestRef({ initial, apply, notify })
  const [failed, setFailed] = useState(false)
  const memory = useRef(new Map<string, Preferences>())
  const schedule = useRef<(edits?: Preferences) => void>(() => {})
  const change = useCallback((edits: Preferences) => {
    callbacks.current.apply(edits)
    schedule.current(edits)
  }, [callbacks])
  const refresh = useCallback(() => schedule.current(), [])

  useEffect(() => {
    if (!owner) return
    const prefix = `linger_pending_preferences_${authEventAccountToken(owner)}`
    const account = getAccountSnapshot()
    const controller = new AbortController()
    let timer: number | undefined
    let running = false
    let queued = false
    let retryMs = 250
    const current = () => !controller.signal.aborted && account === getAccountSnapshot()

    async function reconcile() {
      if (!current()) return
      const { edits, records } = pendingEdits(prefix, memory.current)
      const values = await syncDrivePreferences(edits, callbacks.current.initial, controller.signal)
      if (!current()) return
      for (const key of records) {
        memory.current.delete(key)
        try { localStorage.removeItem(key) } catch { /* A future sync can replay this edit. */ }
      }
      if (records.length) callbacks.current.notify()
      const newer = pendingEdits(prefix, memory.current)
      if (!newer.records.length) callbacks.current.apply(values)
      retryMs = 250
      setFailed(false)
    }

    async function sync() {
      if (!current() || !enabled) return
      if (running) { queued = true; return }
      running = true
      try {
        // Re-read inside the lock so a waiting tab won't replay an edit that
        // was already committed. The server coordinates separate devices.
        if (navigator.locks) await navigator.locks.request(prefix, reconcile)
        else await reconcile()
      } catch (error) {
        if (current() && error instanceof PreferenceWriterBusy) {
          clearTimeout(timer)
          timer = window.setTimeout(sync, retryMs)
          retryMs = Math.min(retryMs * 2, 5000)
        } else if (current()) setFailed(true)
      } finally {
        running = false
        if (queued && current()) { queued = false; void sync() }
      }
    }

    schedule.current = edits => {
      if (!current()) return
      if (edits) {
        const last = pendingEdits(prefix, memory.current).records.at(-1)
        const previous = Number(last?.slice(prefix.length + 1).split(':')[0]) || 0
        const order = Math.max(Date.now(), previous + 1)
        const key = `${prefix}:${String(order).padStart(16, '0')}:${crypto.randomUUID()}`
        try { localStorage.setItem(key, JSON.stringify(edits)) } catch { memory.current.set(key, edits) }
      }
      clearTimeout(timer)
      if (enabled) timer = window.setTimeout(sync, edits ? 300 : 0)
    }
    schedule.current()
    return () => {
      controller.abort()
      clearTimeout(timer)
      schedule.current = () => {}
    }
  }, [owner, enabled, callbacks])

  return { change, refresh, failed }
}
