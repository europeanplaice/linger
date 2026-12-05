import { useEffect } from 'react'
import { useI18n } from '../i18n'
import { getActiveEntryFontStylesheets } from './entryFontRegions'
import { ensureEntryFontStylesheet } from './entryFontStylesheets'

export function EntryFontStyles({ enabled }: { enabled: boolean }) {
  const { language, writing } = useI18n()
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
