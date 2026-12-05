import { useState, useCallback, useEffect } from 'react'
import type { HolidayCountry } from '../utils/holidays'
import { isHolidayCountry, isHolidayCountryCode } from '../utils/holidays'
import { getBrowserLanguages } from '../i18n'

const STORAGE_KEY = 'linger_holiday_country'

// With no explicit choice, infer the holiday calendar from the browser's
// preferred language/region list; fall back to 'off' when none match a supported
// holiday country so users in other regions aren't shown another country's holidays.
export function defaultHolidayCountry(browserTags: readonly string[] = getBrowserLanguages()): HolidayCountry {
  for (const tag of browserTags) {
    try {
      const locale = new Intl.Locale(tag)
      const region = (locale.region ?? locale.maximize().region)?.toUpperCase()
      if (region && isHolidayCountryCode(region)) {
        return region
      }
    } catch {
      // Ignore malformed browser locale tags.
    }
  }
  return 'off'
}

function readStored(): HolidayCountry | null {
  if (typeof window === 'undefined') return null
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    return stored && isHolidayCountry(stored) ? stored : null
  } catch {
    return null
  }
}

export function useHolidayCountry() {
  // A stored value is an explicit user choice; its absence means "follow the
  // browser region default", so the effective country tracks browser language
  // changes until the user picks one themselves (including 'off').
  const [stored, setStored] = useState<HolidayCountry | null>(readStored)
  const [browserDefault, setBrowserDefault] = useState<HolidayCountry>(() => defaultHolidayCountry())

  useEffect(() => {
    const update = () => setBrowserDefault(defaultHolidayCountry())
    window.addEventListener('languagechange', update)
    return () => window.removeEventListener('languagechange', update)
  }, [])

  const country = stored ?? browserDefault

  const setCountry = useCallback((next: HolidayCountry) => {
    try {
      localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // Storage may be unavailable (private mode); selection still applies in-memory.
    }
    setStored(next)
  }, [])

  return { country, setCountry }
}
