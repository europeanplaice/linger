import { renderHook, act } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { defaultHolidayCountry, useHolidayCountry } from '../../src/hooks/useHolidayCountry'

const STORAGE_KEY = 'linger_holiday_country'

function setBrowserLanguages(languages: string[]) {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages)
  vi.spyOn(navigator, 'language', 'get').mockReturnValue(languages[0] ?? '')
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

test('defaultHolidayCountry infers supported regions from browser locale tags', () => {
  expect(defaultHolidayCountry(['ja-JP'])).toBe('JP')
  expect(defaultHolidayCountry(['ja'])).toBe('JP')
  expect(defaultHolidayCountry(['en-GB'])).toBe('GB')
  expect(defaultHolidayCountry(['de-DE'])).toBe('DE')
  expect(defaultHolidayCountry(['fr-FR'])).toBe('FR')
  expect(defaultHolidayCountry(['en-US'])).toBe('US')
  expect(defaultHolidayCountry(['en'])).toBe('US')
  expect(defaultHolidayCountry(['ko-KR'])).toBe('off')
  expect(defaultHolidayCountry(['en-CA'])).toBe('off')
  expect(defaultHolidayCountry(['ko-KR', 'de-DE'])).toBe('DE')
  expect(defaultHolidayCountry([])).toBe('off')
})

test('defaults from browser languages when nothing is stored', () => {
  setBrowserLanguages(['ja-JP'])
  const { result } = renderHook(() => useHolidayCountry())
  expect(result.current.country).toBe('JP')
})

test('defaults to off when browser language region is not supported', () => {
  setBrowserLanguages(['ko-KR'])
  const { result } = renderHook(() => useHolidayCountry())
  expect(result.current.country).toBe('off')
})

test('follows browser languagechange events when the user has not chosen explicitly', () => {
  setBrowserLanguages(['ja-JP'])
  const { result } = renderHook(() => useHolidayCountry())
  expect(result.current.country).toBe('JP')

  act(() => {
    setBrowserLanguages(['en-GB'])
    window.dispatchEvent(new Event('languagechange'))
  })
  expect(result.current.country).toBe('GB')
})

test('an explicit choice is persisted and overrides browser language changes', () => {
  setBrowserLanguages(['ja-JP'])
  const { result } = renderHook(() => useHolidayCountry())

  act(() => result.current.setCountry('FR'))
  expect(result.current.country).toBe('FR')
  expect(localStorage.getItem(STORAGE_KEY)).toBe('FR')

  act(() => {
    setBrowserLanguages(['de-DE'])
    window.dispatchEvent(new Event('languagechange'))
  })
  expect(result.current.country).toBe('FR')
})

test('an explicit "off" is respected and does not fall back to the browser default', () => {
  setBrowserLanguages(['ja-JP'])
  localStorage.setItem(STORAGE_KEY, 'off')
  const { result } = renderHook(() => useHolidayCountry())
  expect(result.current.country).toBe('off')
})

test('reads a stored country code on init', () => {
  setBrowserLanguages(['en-US'])
  localStorage.setItem(STORAGE_KEY, 'DE')
  const { result } = renderHook(() => useHolidayCountry())
  expect(result.current.country).toBe('DE')
})

test('ignores an invalid stored value and uses the browser default', () => {
  setBrowserLanguages(['en-GB'])
  localStorage.setItem(STORAGE_KEY, 'XX')
  const { result } = renderHook(() => useHolidayCountry())
  expect(result.current.country).toBe('GB')
})
