import { useState, useEffect, useCallback } from 'react'

export type ThemeMode = 'light' | 'dark' | 'system'

const STORAGE_KEY = 'linger_theme'

function getSystemTheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function readStoredTheme(): ThemeMode {
  const stored = localStorage.getItem(STORAGE_KEY)
  if (stored === 'light' || stored === 'dark' || stored === 'system') return stored
  return 'system'
}

function applyTheme(mode: ThemeMode) {
  const effective = mode === 'system' ? getSystemTheme() : mode
  document.documentElement.setAttribute('data-theme', effective)

  const colorSchemeMeta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
  if (colorSchemeMeta) {
    colorSchemeMeta.content = mode === 'system' ? 'light dark' : mode
  }

  const lightThemeMeta = document.querySelector<HTMLMetaElement>('meta[data-theme-color="light"]')
  const darkThemeMeta = document.querySelector<HTMLMetaElement>('meta[data-theme-color="dark"]')
  if (lightThemeMeta && darkThemeMeta) {
    if (mode === 'system') {
      lightThemeMeta.media = '(prefers-color-scheme: light)'
      darkThemeMeta.media = '(prefers-color-scheme: dark)'
    } else {
      lightThemeMeta.media = mode === 'light' ? 'all' : 'not all'
      darkThemeMeta.media = mode === 'dark' ? 'all' : 'not all'
    }
  }
}

export function useTheme() {
  const [mode, setModeState] = useState<ThemeMode>(readStoredTheme)

  useEffect(() => {
    applyTheme(mode)
  }, [mode])

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY) return
      setModeState(readStoredTheme())
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [])

  useEffect(() => {
    if (mode !== 'system') return

    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const handler = () => applyTheme('system')
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [mode])

  const effectiveTheme = mode === 'system' ? getSystemTheme() : mode

  const setMode = useCallback((next: ThemeMode) => {
    localStorage.setItem(STORAGE_KEY, next)
    setModeState(next)
  }, [])

  const toggleTheme = useCallback(() => {
    setMode(effectiveTheme === 'dark' ? 'light' : 'dark')
  }, [effectiveTheme, setMode])

  return { mode, effectiveTheme, setMode, toggleTheme }
}
