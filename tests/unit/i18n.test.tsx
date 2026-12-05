import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import {
  I18nProvider,
  matchSupportedLanguage,
  preloadLanguage,
  readStoredLanguage,
  resolveLocale,
  useI18n,
} from '../../src/i18n'
import { landingLanguageForPath } from '../../src/landingPaths'
import { getHolidayDisplayName } from '../../src/utils/holidays'
import { ErrorBoundary } from '../../src/components/ErrorBoundary'

function Probe() {
  const { language, locale } = useI18n()
  return <div data-testid="probe">{`${language}:${locale}`}</div>
}

function ThrowingChild() {
  throw new Error('boom')
  return null
}

beforeEach(() => {
  localStorage.clear()
  document.documentElement.lang = 'en'
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('i18n browser language and locale resolution', () => {
  it('matches supported languages from navigator.languages in priority order', () => {
    expect(matchSupportedLanguage(['fr-FR', 'ja-JP'])).toBe('ja')
    expect(matchSupportedLanguage(['de-DE', 'ko-KR'])).toBe('en')
    expect(matchSupportedLanguage(['en-GB', 'ja-JP'])).toBe('en')
    expect(matchSupportedLanguage(['ja'])).toBe('ja')
    expect(matchSupportedLanguage([])).toBe('en')
  })

  it('derives formatting locale from matching browser tag with fallback', () => {
    expect(resolveLocale('en', ['en-GB'])).toBe('en-GB')
    expect(resolveLocale('en', ['fr-FR', 'en-AU'])).toBe('en-AU')
    expect(resolveLocale('en', ['fr-FR'])).toBe('en-US')
    expect(resolveLocale('ja', ['ja-JP'])).toBe('ja-JP')
    expect(resolveLocale('ja', ['en-US'])).toBe('ja-JP')
  })

  it('readStoredLanguage respects stored preference and falls back to browser languages', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['fr-FR', 'ja-JP'])
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('fr-FR')
    expect(readStoredLanguage()).toBe('ja')

    localStorage.setItem('linger_language', 'en')
    expect(readStoredLanguage()).toBe('en')
  })

  it('tracks browser languagechange events in I18nProvider when no preference is stored', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-GB'])
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-GB')

    render(
      <I18nProvider>
        <Probe />
      </I18nProvider>,
    )
    expect(screen.getByTestId('probe').textContent).toBe('en:en-GB')

    act(() => {
      vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ja-JP'])
      vi.spyOn(navigator, 'language', 'get').mockReturnValue('ja-JP')
      window.dispatchEvent(new Event('languagechange'))
    })

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('ja:ja-JP')
    })
  })

  it('resolves landingLanguageForPath cleanly', () => {
    expect(landingLanguageForPath('/')).toBe('en')
    expect(landingLanguageForPath('/ja')).toBe('ja')
    expect(landingLanguageForPath('/ja/')).toBe('ja')
    expect(landingLanguageForPath('/unknown')).toBe('en')
  })

  it('getHolidayDisplayName picks localName only when UI language matches holiday country primary language', () => {
    const jpHoliday = { localName: '元日', name: "New Year's Day" }
    const deHoliday = { localName: 'Tag der Deutschen Einheit', name: 'German Unity Day' }

    expect(getHolidayDisplayName(jpHoliday, 'JP', 'ja')).toBe('元日')
    expect(getHolidayDisplayName(jpHoliday, 'JP', 'en')).toBe("New Year's Day")
    expect(getHolidayDisplayName(deHoliday, 'DE', 'de-DE')).toBe('Tag der Deutschen Einheit')
    expect(getHolidayDisplayName(deHoliday, 'DE', 'en')).toBe('German Unity Day')
    expect(getHolidayDisplayName(jpHoliday, 'off', 'ja')).toBe("New Year's Day")
  })

  it('ErrorBoundary renders localized fallback when active dictionary is loaded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await preloadLanguage('ja')
    document.documentElement.lang = 'ja'

    render(
      <ErrorBoundary>
        <ThrowingChild />
      </ErrorBoundary>,
    )

    expect(screen.getByText('問題が発生しました。')).toBeTruthy()
    expect(screen.getByRole('button', { name: '再読み込み' })).toBeTruthy()
  })
})
