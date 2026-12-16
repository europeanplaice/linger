import type { AccentColor } from '../hooks/useAccentColor'
import type { FontMode } from '../hooks/useFont'
import type { FontSize } from '../hooks/useFontSize'
import type { ThemeMode } from '../hooks/useTheme'
import { isWritingLanguagePreference, type WritingLanguagePreference } from '../hooks/useWritingLanguage'
import { isLanguage, type Language } from '../i18n'
import { isHolidayCountry, type HolidayCountry } from '../utils/holidays'

export interface Preferences {
  theme?: ThemeMode
  accent?: AccentColor
  font?: FontMode
  fontSize?: FontSize
  writingLanguage?: WritingLanguagePreference
  language?: Language
  holidayCountry?: HolidayCountry
}

export interface LocalPreferences extends Preferences {
  autoSave?: boolean
}

export function parsePreferences(raw: unknown): Preferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid settings file')
  const { theme, accent, font, fontSize, writingLanguage, language, holidayCountry } = raw as Record<string, unknown>
  const prefs: Preferences = {}
  if (theme === 'system' || theme === 'dark' || theme === 'light') prefs.theme = theme
  if (accent === 'indigo' || accent === 'sage' || accent === 'terracotta') prefs.accent = accent
  if (font === 'system' || font === 'sans' || font === 'serif') prefs.font = font
  if (fontSize === 'sm' || fontSize === 'md' || fontSize === 'lg' || fontSize === 'xl') prefs.fontSize = fontSize
  if (typeof writingLanguage === 'string' && isWritingLanguagePreference(writingLanguage)) prefs.writingLanguage = writingLanguage
  if (typeof language === 'string' && isLanguage(language)) prefs.language = language
  if (typeof holidayCountry === 'string' && isHolidayCountry(holidayCountry)) prefs.holidayCountry = holidayCountry
  return prefs
}

export function parseLocalPreferences(raw: unknown): LocalPreferences {
  const prefs: LocalPreferences = parsePreferences(raw)
  const { autoSave } = raw as Record<string, unknown>
  if (typeof autoSave === 'boolean') prefs.autoSave = autoSave
  return prefs
}
