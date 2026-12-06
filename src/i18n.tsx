import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { en, type Dictionary } from './i18n/en'
import { useWritingLanguage } from './hooks/useWritingLanguage'
import { useLatestRef } from './hooks/useEvent'

export const SUPPORTED_LANGUAGES = ['en', 'ja'] as const
export type Language = (typeof SUPPORTED_LANGUAGES)[number]
export const DEFAULT_LANGUAGE: Language = 'en'

export function isLanguage(value: string | null | undefined): value is Language {
  return value !== null && value !== undefined && (SUPPORTED_LANGUAGES as readonly string[]).includes(value)
}

const DEFAULT_LOCALES: Record<Language, string> = {
  en: 'en-US',
  ja: 'ja-JP',
}

const STORAGE_KEY = 'linger_language'

const loadedDictionaries: Partial<Record<Language, Dictionary>> = { en }
const inflightLoads: Partial<Record<Language, Promise<Dictionary>>> = {}
const DICTIONARY_LOADERS: Partial<Record<Language, () => Promise<Dictionary>>> = {
  ja: () => import('./i18n/ja').then((mod) => {
    loadedDictionaries.ja = mod.ja
    return mod.ja
  }),
}

function loadDictionary(language: Language): Promise<Dictionary> {
  const existing = loadedDictionaries[language]
  if (existing) return Promise.resolve(existing)
  const inflight = inflightLoads[language]
  if (inflight) return inflight

  const loader = DICTIONARY_LOADERS[language]?.() ?? Promise.resolve(en)

  inflightLoads[language] = loader.finally(() => {
    delete inflightLoads[language]
  })
  return inflightLoads[language]!
}

export function preloadLanguage(language?: Language): Promise<void> {
  const target = language ?? readStoredLanguage()
  if (loadedDictionaries[target]) return Promise.resolve()
  return loadDictionary(target).then(() => {})
}

interface I18nContextValue {
  language: Language
  landingLanguage?: Language
  locale: string
  writing: ReturnType<typeof useWritingLanguage>
  t: Dictionary
  setLanguage: (language: Language, options?: { persist?: boolean }) => void
  setTitleOverride: (title: string | null) => void
}

export function getBrowserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return []
  const list = Array.isArray(navigator.languages) ? navigator.languages : []
  return [...list, navigator.language].filter((tag): tag is string => Boolean(tag))
}

export function matchSupportedLanguage(tags: readonly string[]): Language {
  for (const tag of tags) {
    const trimmed = tag.trim()
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()
    if (isLanguage(lower)) return lower
    let base = lower.split('-')[0]
    try {
      base = new Intl.Locale(trimmed).language.toLowerCase()
    } catch {
      // Fall back to subtag split when tag is malformed.
    }
    if (isLanguage(base)) return base
  }
  return DEFAULT_LANGUAGE
}

function hasValidStoredLanguage(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return isLanguage(localStorage.getItem(STORAGE_KEY))
  } catch {
    return false
  }
}

export function readStoredLanguage(): Language {
  // Guarded for Node: the build-time prerender renders this provider server-side.
  if (typeof window === 'undefined') return DEFAULT_LANGUAGE
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (isLanguage(stored)) return stored
  } catch { /* Fall back to the browser language when storage is unavailable. */ }
  return matchSupportedLanguage(getBrowserLanguages())
}

export function resolveLocale(language: Language, browserTags: readonly string[] = getBrowserLanguages()): string {
  for (const tag of browserTags) {
    try {
      const parsed = new Intl.Locale(tag)
      if (parsed.language.toLowerCase() === language) {
        return parsed.baseName
      }
    } catch {
      // Ignore malformed browser locale tags.
    }
  }
  return DEFAULT_LOCALES[language]
}

function getDictionary(language: Language): Dictionary {
  return loadedDictionaries[language] ?? en
}

export function getActiveDictionary(preferredLang?: string): Dictionary {
  if (isLanguage(preferredLang)) {
    const dict = loadedDictionaries[preferredLang]
    if (dict) return dict
  }
  if (typeof document !== 'undefined') {
    const docLang = document.documentElement.lang
    if (isLanguage(docLang)) {
      const dict = loadedDictionaries[docLang]
      if (dict) return dict
    }
  }
  return loadedDictionaries[readStoredLanguage()] ?? en
}

const fallbackContext: I18nContextValue = {
  language: 'en',
  locale: 'en-US',
  writing: { language: 'en', preference: 'auto', setLanguage: () => {} },
  t: en,
  setLanguage: () => {},
  setTitleOverride: () => {},
}

const I18nContext = createContext<I18nContextValue>(fallbackContext)

export function I18nProvider({
  children,
  initialLanguage,
  landingLanguage,
  prepareUiFonts,
  prepareWritingFonts,
}: {
  children: ReactNode
  initialLanguage?: Language
  // Public landing pages use the URL's language. The diary keeps its own preference.
  landingLanguage?: Language
  prepareUiFonts?: (language: Language) => Promise<void> | undefined
  prepareWritingFonts?: (resolvedLanguage: string) => Promise<void> | undefined
}) {
  const [preferredLanguage, setLanguageState] = useState<Language>(
    () => initialLanguage ?? readStoredLanguage(),
  )
  const language = landingLanguage ?? preferredLanguage
  const writing = useWritingLanguage(prepareWritingFonts)
  const prepareUiFontsRef = useLatestRef(prepareUiFonts)
  const [dictVersion, setDictVersion] = useState(0)
  const [browserLangVersion, setBrowserLangVersion] = useState(0)
  const [titleOverride, setTitleOverride] = useState<string | null>(null)
  const switchGenerationRef = useRef(0)

  useEffect(() => {
    if (loadedDictionaries[language]) return
    let cancelled = false
    void loadDictionary(language).then(() => {
      if (!cancelled) setDictVersion(v => v + 1)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [language])

  useEffect(() => {
    const onLanguageChange = () => {
      setBrowserLangVersion(v => v + 1)
      if (initialLanguage !== undefined || landingLanguage !== undefined || hasValidStoredLanguage()) {
        return
      }
      const nextLanguage = matchSupportedLanguage(getBrowserLanguages())
      const generation = ++switchGenerationRef.current
      const needsDictionary = !loadedDictionaries[nextLanguage]
      const pendingFonts = prepareUiFontsRef.current?.(nextLanguage)
      if (!needsDictionary && !pendingFonts) {
        setLanguageState(nextLanguage)
        return
      }
      void Promise.allSettled([
        needsDictionary ? loadDictionary(nextLanguage) : Promise.resolve(),
        pendingFonts ?? Promise.resolve(),
      ]).then(() => {
        if (generation !== switchGenerationRef.current) return
        if (needsDictionary) setDictVersion(v => v + 1)
        setLanguageState(nextLanguage)
      })
    }
    window.addEventListener('languagechange', onLanguageChange)
    return () => window.removeEventListener('languagechange', onLanguageChange)
  }, [initialLanguage, landingLanguage, prepareUiFontsRef])

  const setLanguage = useCallback((nextLanguage: Language, options?: { persist?: boolean }) => {
    const generation = ++switchGenerationRef.current
    if (options?.persist !== false) {
      try {
        localStorage.setItem(STORAGE_KEY, nextLanguage)
      } catch {
        // Storage may be unavailable (private mode / SSR); language still applies in-memory.
      }
    }
    const needsDictionary = !loadedDictionaries[nextLanguage]
    const pendingFonts = prepareUiFontsRef.current?.(nextLanguage)
    if (!needsDictionary && !pendingFonts) {
      setLanguageState(nextLanguage)
      return
    }
    void Promise.allSettled([
      needsDictionary ? loadDictionary(nextLanguage) : Promise.resolve(),
      pendingFonts ?? Promise.resolve(),
    ]).then(() => {
      if (generation !== switchGenerationRef.current) return
      if (needsDictionary) setDictVersion(v => v + 1)
      setLanguageState(nextLanguage)
    })
  }, [prepareUiFontsRef])

  const browserTags = useMemo(() => {
    void browserLangVersion
    return getBrowserLanguages()
  }, [browserLangVersion])

  const value = useMemo<I18nContextValue>(() => ({
    language,
    landingLanguage,
    locale: landingLanguage ? DEFAULT_LOCALES[language] : resolveLocale(language, browserTags),
    writing,
    t: getDictionary(language),
    setLanguage,
    setTitleOverride,
  }), [language, landingLanguage, writing, setLanguage, dictVersion, browserTags])

  useEffect(() => {
    document.documentElement.lang = language
    document.title = titleOverride ?? getDictionary(language).documentTitle
  }, [language, dictVersion, titleOverride])

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext)
}
