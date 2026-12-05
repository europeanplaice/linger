import type { FontMode } from '../hooks/useFont'

const REGIONAL_FONT_FAMILIES: Array<{
  matches: (lang: string) => boolean
  sans: string
  serif: string
}> = [
  {
    matches: lang => lang === 'ja' || lang.startsWith('ja-'),
    sans: 'LINE Seed JP',
    serif: 'Noto Serif JP Variable',
  },
  {
    matches: lang => lang === 'ko' || lang.startsWith('ko-'),
    sans: 'Noto Sans KR Variable',
    serif: 'Noto Serif KR Variable',
  },
  {
    matches: lang => lang === 'zh-Hans' || lang.startsWith('zh-Hans-'),
    sans: 'Noto Sans SC Variable',
    serif: 'Noto Serif SC Variable',
  },
  {
    matches: lang => lang === 'zh-Hant-HK',
    sans: 'Noto Sans HK Variable',
    serif: 'Noto Serif HK Variable',
  },
  {
    matches: lang => lang === 'zh-Hant' || lang.startsWith('zh-Hant-'),
    sans: 'Noto Sans TC Variable',
    serif: 'Noto Serif TC Variable',
  },
]

const DEFAULT_PRELOAD_TIMEOUT_MS = 150

function readFontMode(): FontMode {
  if (typeof document === 'undefined') return 'sans'
  const attr = document.documentElement.getAttribute('data-font')
  if (attr === 'serif' || attr === 'system') return attr
  return 'sans'
}

export function getEntryFontFamilies(writingLanguage: string, mode: FontMode = readFontMode()): string[] {
  if (mode === 'system') return []
  const base = mode === 'serif' ? 'Source Serif 4 Variable' : 'Inter Variable'
  const regional = REGIONAL_FONT_FAMILIES.find(entry => entry.matches(writingLanguage))
  if (!regional) return [base]
  return [base, mode === 'serif' ? regional.serif : regional.sans]
}

/**
 * Triggers and briefly waits for the unicode-range webfont subsets needed to
 * render `text`, avoiding a per-character FOUT flash when switching entry dates.
 * Always resolves within `timeoutMs` so slow or offline loads never block.
 */
export async function preloadEntryFonts(
  text: string,
  writingLanguage: string,
  timeoutMs = DEFAULT_PRELOAD_TIMEOUT_MS,
): Promise<void> {
  if (!text) return
  if (typeof document === 'undefined' || typeof document.fonts?.load !== 'function') return

  const families = getEntryFontFamilies(writingLanguage)
  if (families.length === 0) return

  const loads = Promise.allSettled(
    families.map(family => document.fonts.load(`400 16px "${family}"`, text)),
  ).then(() => undefined)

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
