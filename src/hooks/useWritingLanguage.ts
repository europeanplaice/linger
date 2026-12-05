import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLatestRef } from './useEvent'

export const WRITING_LANGUAGES = {
  en: { label: 'English', sample: 'A quiet moment to look back on today.\nEven the little things are worth remembering.' },
  ja: { label: '日本語', sample: '今日のことを、少しだけ振り返る。\n何気ない出来事も、大切な思い出に。' },
  ko: { label: '한국어', sample: '잠시 멈춰 오늘을 돌아본다.\n사소한 일도 소중한 추억이 된다.' },
  'zh-Hans': { label: '简体中文', sample: '静下来，回想今天发生的事。\n平凡的小事，也值得记住。' },
  'zh-Hant-TW': { label: '繁體中文（台灣）', sample: '靜下心來，回想今天發生的事。\n平凡的小事，也值得記住。' },
  'zh-Hant-HK': { label: '繁體中文（香港）', sample: '靜下來，想想今天發生的事。\n再平凡的小事，也值得記低。' },
  ar: { label: 'العربية', sample: 'لحظة هادئة أستعيد فيها أحداث اليوم.\nحتى التفاصيل الصغيرة تستحق أن نتذكرها.' },
  he: { label: 'עברית', sample: 'רגע שקט להיזכר במה שקרה היום.\nגם את הדברים הקטנים כדאי לזכור.' },
} as const

type WritingLanguage = keyof typeof WRITING_LANGUAGES
export type WritingLanguagePreference = WritingLanguage | 'auto'

const STORAGE_KEY = 'linger_writing_language'

export function isWritingLanguagePreference(value: string | null): value is WritingLanguagePreference {
  return value === 'auto' || (value !== null && Object.hasOwn(WRITING_LANGUAGES, value))
}

function browserWritingLanguage(): string {
  if (typeof window === 'undefined') return 'en'
  for (const tag of [...navigator.languages, navigator.language]) {
    try {
      const locale = new Intl.Locale(tag)
      if (locale.language === 'zh') {
        const { script, region } = locale.maximize()
        if (script === 'Hans') return 'zh-Hans'
        if (script === 'Hant') return region === 'HK' || region === 'MO' ? 'zh-Hant-HK' : 'zh-Hant-TW'
      }
      return locale.baseName
    } catch {
      // Try the next browser preference if a locale is malformed.
    }
  }
  return 'en'
}

function supportedWritingLanguage(tag: string): WritingLanguage | undefined {
  if (isWritingLanguagePreference(tag) && tag !== 'auto') return tag
  const base = tag.split('-')[0]
  return isWritingLanguagePreference(base) && base !== 'auto' ? base : undefined
}

export function getWritingSample(tag: string) {
  const language = supportedWritingLanguage(tag)
  return language ? { language, text: WRITING_LANGUAGES[language].sample } : undefined
}

function readWritingLanguage(): WritingLanguagePreference {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (isWritingLanguagePreference(stored)) return stored
  } catch { /* Local storage can be unavailable. */ }
  return 'auto'
}

export function resolveWritingLanguage(): string {
  const preference = readWritingLanguage()
  return preference === 'auto' ? browserWritingLanguage() : preference
}

export function useWritingLanguage(prepareFonts?: (resolvedLanguage: string) => Promise<void> | undefined) {
  const [preference, setPreference] = useState(readWritingLanguage)
  const [language, setActiveLanguage] = useState(
    () => (preference === 'auto' ? browserWritingLanguage() : preference),
  )
  const prepareFontsRef = useLatestRef(prepareFonts)
  const preferenceRef = useLatestRef(preference)
  const switchGenRef = useRef(0)

  useEffect(() => {
    const update = () => {
      if (preferenceRef.current !== 'auto') return
      const gen = ++switchGenRef.current
      const resolved = browserWritingLanguage()
      const pending = prepareFontsRef.current?.(resolved)
      if (!pending) {
        setActiveLanguage(resolved)
        return
      }
      void pending.then(() => {
        if (gen === switchGenRef.current) setActiveLanguage(resolved)
      })
    }
    window.addEventListener('languagechange', update)
    return () => window.removeEventListener('languagechange', update)
  }, [preferenceRef, prepareFontsRef])

  const setLanguage = useCallback((next: WritingLanguagePreference) => {
    const gen = ++switchGenRef.current
    try { localStorage.setItem(STORAGE_KEY, next) } catch { /* Apply for this session. */ }
    setPreference(next)
    const resolved = next === 'auto' ? browserWritingLanguage() : next
    const pending = prepareFontsRef.current?.(resolved)
    if (!pending) {
      setActiveLanguage(resolved)
      return
    }
    void pending.then(() => {
      if (gen === switchGenRef.current) setActiveLanguage(resolved)
    })
  }, [prepareFontsRef])

  return useMemo(() => ({ language, preference, setLanguage }), [language, preference, setLanguage])
}
