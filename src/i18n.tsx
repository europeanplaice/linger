import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { en, type Dictionary } from './i18n/en'
import { useWritingLanguage } from './hooks/useWritingLanguage'
import { useLatestRef } from './hooks/useEvent'

export type Language = 'ja' | 'en'

const STORAGE_KEY = 'linger_language'

const loadedDictionaries: Partial<Record<Language, Dictionary>> = { en }
const inflightLoads: Partial<Record<Language, Promise<Dictionary>>> = {}

function loadDictionary(language: Language): Promise<Dictionary> {
  const existing = loadedDictionaries[language]
  if (existing) return Promise.resolve(existing)
  const inflight = inflightLoads[language]
  if (inflight) return inflight

  const loader = language === 'ja'
    ? import('./i18n/ja').then((mod) => {
        loadedDictionaries.ja = mod.ja
        return mod.ja
      })
    : Promise.resolve(en)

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
  setLanguage: (language: Language) => void
  setTitleOverride: (title: string | null) => void
}

export function readStoredLanguage(): Language {
  // Guarded for Node: the build-time prerender renders this provider server-side.
  if (typeof window === 'undefined') return 'en'
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'en' || stored === 'ja') return stored
  } catch { /* Fall back to the browser language when storage is unavailable. */ }
  const browserLang = navigator.language.split('-')[0]
  if (browserLang === 'ja') return 'ja'
  return 'en'
}

function getLocale(language: Language): string {
  switch (language) {
    case 'en':
      return 'en-US'
    case 'ja':
      return 'ja-JP'
  }
}

function getDictionary(language: Language): Dictionary {
  return loadedDictionaries[language] ?? en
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

  const setLanguage = useCallback((nextLanguage: Language) => {
    const generation = ++switchGenerationRef.current
    try {
      localStorage.setItem(STORAGE_KEY, nextLanguage)
    } catch {
      // Storage may be unavailable (private mode / SSR); language still applies in-memory.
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

  const value = useMemo<I18nContextValue>(() => ({
    language,
    landingLanguage,
    locale: getLocale(language),
    writing,
    t: getDictionary(language),
    setLanguage,
    setTitleOverride,
  }), [language, landingLanguage, writing, setLanguage, dictVersion])

  useEffect(() => {
    document.documentElement.lang = language
    document.title = titleOverride ?? getDictionary(language).documentTitle
  }, [language, dictVersion, titleOverride])

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext)
}
