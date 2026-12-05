import { useState, useEffect, useCallback } from 'react'

export type FontMode = 'serif' | 'sans' | 'system'

const STORAGE_KEY = 'linger_font'

export function readStoredFont(): FontMode {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'serif' || stored === 'system') return stored
  } catch { /* Local storage can be unavailable. */ }
  return 'sans'
}

function applyFont(mode: FontMode) {
  document.documentElement.setAttribute('data-font', mode)
}

export function useFont() {
  const [mode, setMode] = useState<FontMode>(readStoredFont)

  useEffect(() => {
    applyFont(mode)
    try { localStorage.setItem(STORAGE_KEY, mode) } catch { /* Apply for this session. */ }
  }, [mode])

  const toggleFont = useCallback(() => {
    setMode(prev => prev === 'serif' ? 'sans' : 'serif')
  }, [])

  return { mode, setMode, toggleFont }
}
