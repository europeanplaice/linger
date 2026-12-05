import { useCallback, useEffect, useMemo, useState } from 'react'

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

export function useWritingLanguage() {
  const [preference, setPreference] = useState(readWritingLanguage)
  const [browserLanguage, setBrowserLanguage] = useState(browserWritingLanguage)
  const language = preference === 'auto' ? browserLanguage : preference

  useEffect(() => {
    const update = () => setBrowserLanguage(browserWritingLanguage())
    window.addEventListener('languagechange', update)
    return () => window.removeEventListener('languagechange', update)
  }, [])

  const setLanguage = useCallback((next: WritingLanguagePreference) => {
    try { localStorage.setItem(STORAGE_KEY, next) } catch { /* Apply for this session. */ }
    setPreference(next)
  }, [])

  return useMemo(() => ({ language, preference, setLanguage }), [language, preference, setLanguage])
}
