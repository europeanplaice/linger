import { useEffect } from 'react'
import { useI18n } from '../i18n'
import type { FontMode } from '../hooks/useFont'
import { getEntryFontRegion, getActiveEntryFontStylesheets } from './entryFontRegions'
import { ensureEntryFontStylesheet } from './entryFontStylesheets'

export function EntryFontStyles({ enabled, localFont }: { enabled: boolean, localFont?: FontMode }) {
  const { language, writing } = useI18n()
  useEffect(() => {
    if (!enabled || !localFont || localFont === 'system' || getEntryFontRegion(writing.language)?.id !== 'ja') return
    const worker = navigator.serviceWorker
    if (!worker) return
    let cancelled = false
    function prepare() {
      if (!navigator.onLine) return
      void worker.ready.then(registration => {
        if (!cancelled) registration.active?.postMessage({ type: 'linger-cache-japanese', mode: localFont })
      })
    }
    prepare()
    worker.addEventListener('controllerchange', prepare)
    window.addEventListener('online', prepare)
    return () => {
      cancelled = true
      worker.removeEventListener('controllerchange', prepare)
      window.removeEventListener('online', prepare)
    }
  }, [enabled, localFont, writing.language])

  const stylesheets = getActiveEntryFontStylesheets(language, writing.language, enabled)
  const stylesheetsKey = stylesheets.join('\n')

  useEffect(() => {
    const active = stylesheetsKey ? stylesheetsKey.split('\n') : []
    function load() {
      for (const stylesheet of active) {
        void ensureEntryFontStylesheet(stylesheet)
      }
    }
    load()
    window.addEventListener('online', load)
    return () => window.removeEventListener('online', load)
  }, [stylesheetsKey])

  return null
}
