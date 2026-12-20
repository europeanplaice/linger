import { useEffect, useRef } from 'react'
import type { DiarySocketClientMessage } from '../types'

export function useEditingPresence(
  connected: boolean, send: (message: DiarySocketClientMessage) => void,
  editorDirty: boolean, selectedDate: string,
) {
  const announcedDate = useRef<string | null>(null)
  useEffect(() => {
    if (!connected) {
      announcedDate.current = null
      return
    }
    const publish = (date: string | null) => {
      announcedDate.current = date
      send({ type: 'EDITING_STATE', date })
    }
    if (!editorDirty) {
      // Bridge short pauses between autosaves without advertising a previous date.
      if (announcedDate.current === selectedDate) {
        const timer = setTimeout(() => publish(null), 8_000)
        return () => clearTimeout(timer)
      }
      publish(null)
      return
    }
    publish(selectedDate)
    const timer = setInterval(() => publish(selectedDate), 45_000)
    return () => clearInterval(timer)
  }, [connected, send, editorDirty, selectedDate])
}
