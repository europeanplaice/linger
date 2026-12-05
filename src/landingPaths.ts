import type { Language } from './i18n'

export const landingPaths = { en: '/', ja: '/ja/' } as const satisfies Record<Language, string>

export function landingLanguageForPath(pathname: string): Language {
  const normalized = pathname.endsWith('/') ? pathname : `${pathname}/`
  for (const [lang, path] of Object.entries(landingPaths) as [Language, string][]) {
    if (path !== '/' && normalized === path) return lang
  }
  return 'en'
}
