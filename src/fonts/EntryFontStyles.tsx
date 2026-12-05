import { useEffect } from 'react'
import { useI18n } from '../i18n'
import { ENTRY_FONT_REGIONS, getEntryFontRegion } from './entryFontRegions'
import { ensureEntryFontStylesheet } from './entryFontStylesheets'

export function EntryFontStyles({ enabled }: { enabled: boolean }) {
  const { language, writing } = useI18n()
  const writingRegion = getEntryFontRegion(writing.language)
  const regionalFonts = enabled && writingRegion && writingRegion.id !== 'ja' ? writingRegion.stylesheet : undefined
  const useJapanese = language === 'ja' || (enabled && writingRegion?.id === 'ja')

  useEffect(() => {
    function load() {
      for (const stylesheet of [useJapanese ? ENTRY_FONT_REGIONS.ja.stylesheet : undefined, regionalFonts]) {
        if (stylesheet) void ensureEntryFontStylesheet(stylesheet)
      }
    }
    load()
    window.addEventListener('online', load)
    return () => window.removeEventListener('online', load)
  }, [regionalFonts, useJapanese])

  return null
}
