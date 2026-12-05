import japaneseFonts from './entry-fonts-ja.css?url'
import koreanFonts from './entry-fonts-ko.css?url'
import simplifiedChineseFonts from './entry-fonts-zh-hans.css?url'
import taiwaneseFonts from './entry-fonts-zh-hant-tw.css?url'
import hongKongFonts from './entry-fonts-zh-hant-hk.css?url'
import { FONT_STYLESHEET_WAIT_MS, ensureEntryFontStylesheets, isEntryFontStylesheetLoaded } from './entryFontStylesheets'

/**
 * Single source of truth for the regional (CJK) entry webfonts: which writing
 * languages use them, the lazily loaded stylesheet that declares them, and the
 * family names. The `:lang()` rules in styles.css must reference the same
 * family names.
 */
export interface EntryFontRegion {
  id: 'ja' | 'ko' | 'zh-Hans' | 'zh-Hant-TW' | 'zh-Hant-HK'
  stylesheet: string
  sans: string
  serif: string
}

export const ENTRY_FONT_REGIONS: Record<EntryFontRegion['id'], EntryFontRegion> = {
  ja: { id: 'ja', stylesheet: japaneseFonts, sans: 'LINE Seed JP', serif: 'Noto Serif JP Variable' },
  ko: { id: 'ko', stylesheet: koreanFonts, sans: 'Noto Sans KR Variable', serif: 'Noto Serif KR Variable' },
  'zh-Hans': { id: 'zh-Hans', stylesheet: simplifiedChineseFonts, sans: 'Noto Sans SC Variable', serif: 'Noto Serif SC Variable' },
  'zh-Hant-TW': { id: 'zh-Hant-TW', stylesheet: taiwaneseFonts, sans: 'Noto Sans TC Variable', serif: 'Noto Serif TC Variable' },
  'zh-Hant-HK': { id: 'zh-Hant-HK', stylesheet: hongKongFonts, sans: 'Noto Sans HK Variable', serif: 'Noto Serif HK Variable' },
}

const hasPrefix = (lang: string, prefix: string) => lang === prefix || lang.startsWith(`${prefix}-`)

export function getEntryFontRegion(writingLanguage: string): EntryFontRegion | undefined {
  if (hasPrefix(writingLanguage, 'ja')) return ENTRY_FONT_REGIONS.ja
  if (hasPrefix(writingLanguage, 'ko')) return ENTRY_FONT_REGIONS.ko
  if (hasPrefix(writingLanguage, 'zh-Hans')) return ENTRY_FONT_REGIONS['zh-Hans']
  if (hasPrefix(writingLanguage, 'zh-Hant-HK') || hasPrefix(writingLanguage, 'zh-Hant-MO')) return ENTRY_FONT_REGIONS['zh-Hant-HK']
  if (hasPrefix(writingLanguage, 'zh-Hant')) return ENTRY_FONT_REGIONS['zh-Hant-TW']
  return undefined
}

export function getActiveEntryFontStylesheets(
  uiLanguage: string,
  writingLanguage: string,
  entryFontsEnabled: boolean,
): string[] {
  const writingRegion = getEntryFontRegion(writingLanguage)
  const useJapanese = uiLanguage === 'ja' || (entryFontsEnabled && writingRegion?.id === 'ja')
  const regionalFonts = entryFontsEnabled && writingRegion && writingRegion.id !== 'ja'
    ? writingRegion.stylesheet
    : undefined
  return [
    ...(useJapanese ? [ENTRY_FONT_REGIONS.ja.stylesheet] : []),
    ...(regionalFonts !== undefined ? [regionalFonts] : []),
  ]
}

export function prepareUiFontStylesheets(uiLanguage: string): Promise<void> | undefined {
  if (uiLanguage !== 'ja' || isEntryFontStylesheetLoaded(ENTRY_FONT_REGIONS.ja.stylesheet)) {
    return undefined
  }
  return ensureEntryFontStylesheets([ENTRY_FONT_REGIONS.ja.stylesheet], FONT_STYLESHEET_WAIT_MS)
}

export function prepareWritingFontStylesheets(
  writingLanguage: string,
  options?: { ignoreSystemMode?: boolean },
): Promise<void> | undefined {
  if (
    !options?.ignoreSystemMode
    && typeof document !== 'undefined'
    && document.documentElement.getAttribute('data-font') === 'system'
  ) {
    return undefined
  }
  const region = getEntryFontRegion(writingLanguage)
  if (!region || isEntryFontStylesheetLoaded(region.stylesheet)) {
    return undefined
  }
  return ensureEntryFontStylesheets([region.stylesheet], FONT_STYLESHEET_WAIT_MS)
}
