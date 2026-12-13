import type { FontMode } from '../hooks/useFont'
import { getEntryFontRegion } from './entryFontRegions'
import { ensureEntryFontStylesheet } from './entryFontStylesheets'

// Upper bound on how long a loaded entry stays behind the skeleton while its
// webfont subsets download. Cached subsets resolve almost immediately. Measured
// cold-cache times for a ~400-character Japanese entry (≈28 unicode-range
// subsets, 430–800 KB): ~170ms on broadband (20ms RTT, 50Mbps), 430–730ms on
// fast 4G, 2–4s on slow 4G. 250ms covers broadband with headroom; slower links
// fall back to font-display: swap for CJK entry fonts (preventing FOIT during
// IME typing) rather than holding the skeleton for seconds.
export const DEFAULT_PRELOAD_TIMEOUT_MS = 250

function readFontMode(): FontMode {
  if (typeof document === 'undefined') return 'sans'
  const attr = document.documentElement.getAttribute('data-font')
  if (attr === 'serif' || attr === 'system') return attr
  return 'sans'
}

export function getEntryFontFamilies(writingLanguage: string, mode: FontMode = readFontMode()): string[] {
  if (mode === 'system') return []
  const base = mode === 'serif' ? 'Source Serif 4 Variable' : 'Inter Variable'
  const regional = getEntryFontRegion(writingLanguage)
  if (!regional) return [base]
  return [base, mode === 'serif' ? regional.serif : regional.sans]
}

/**
 * Triggers and briefly waits for the unicode-range webfont subsets needed to
 * render `text`, avoiding a per-character FOUT flash when switching entry dates.
 * Waits for the regional font stylesheet first (it is injected lazily, and
 * without its @font-face rules document.fonts.load() is a no-op).
 * Always resolves within `timeoutMs` so slow or offline loads never block.
 */
export async function preloadEntryFonts(
  text: string,
  writingLanguage: string,
  timeoutMs = DEFAULT_PRELOAD_TIMEOUT_MS,
): Promise<void> {
  if (!text) return
  if (typeof document === 'undefined' || typeof document.fonts?.load !== 'function') return

  const mode = readFontMode()
  const families = getEntryFontFamilies(writingLanguage, mode)
  if (families.length === 0) return
  const region = getEntryFontRegion(writingLanguage)

  const loads = (async () => {
    if (region) await ensureEntryFontStylesheet(region.stylesheet)
    await Promise.allSettled(families.map(family => document.fonts.load(`400 16px "${family}"`, text)))
  })()

  if (timeoutMs <= 0) {
    await loads
    return
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, timeoutMs)
  })

  try {
    await Promise.race([loads, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
