import { useEffect } from 'react'
import { useI18n } from '../i18n'
import japaneseFonts from './entry-fonts-ja.css?url'
import koreanFonts from './entry-fonts-ko.css?url'
import simplifiedChineseFonts from './entry-fonts-zh-hans.css?url'
import taiwaneseFonts from './entry-fonts-zh-hant-tw.css?url'
import hongKongFonts from './entry-fonts-zh-hant-hk.css?url'

const REGIONAL_FONTS = new Map([
  ['ko', koreanFonts],
  ['zh-Hans', simplifiedChineseFonts],
  ['zh-Hant-TW', taiwaneseFonts],
  ['zh-Hant-HK', hongKongFonts],
])

export function EntryFontStyles({ enabled }: { enabled: boolean }) {
  const { language, writing } = useI18n()
  const writingRegion = writing.language.startsWith('ko-') ? 'ko' : writing.language
  const regionalFonts = enabled ? REGIONAL_FONTS.get(writingRegion) : undefined
  const useJapanese = language === 'ja' || (enabled && (writingRegion === 'ja' || writingRegion.startsWith('ja-')))

  useEffect(() => {
    function load() {
      for (const stylesheet of [useJapanese ? japaneseFonts : undefined, regionalFonts]) {
        if (!stylesheet) continue
        const href = new URL(stylesheet, document.baseURI).href
        if (Array.from(document.querySelectorAll<HTMLLinkElement>('link[data-entry-fonts]')).some(link => link.href === href)) continue
        const link = document.createElement('link')
        link.rel = 'stylesheet'
        link.href = href
        link.dataset.entryFonts = ''
        link.addEventListener('error', () => link.remove(), { once: true })
        document.head.appendChild(link)
      }
    }
    load()
    window.addEventListener('online', load)
    return () => window.removeEventListener('online', load)
  }, [regionalFonts, useJapanese])

  return null
}
