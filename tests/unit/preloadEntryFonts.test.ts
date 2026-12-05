// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { getEntryFontFamilies, preloadEntryFonts } from '../../src/fonts/preloadEntryFonts'
import { ENTRY_FONT_REGIONS, getActiveEntryFontStylesheets, getEntryFontRegion } from '../../src/fonts/entryFontRegions'
import { ensureEntryFontStylesheet, resetEntryFontStylesheetsForTest } from '../../src/fonts/entryFontStylesheets'

const entryFontLinks = () => Array.from(document.querySelectorAll<HTMLLinkElement>('link[data-entry-fonts]'))

describe('getEntryFontRegion', () => {
  it('normalizes writing languages to one regional font set', () => {
    expect(getEntryFontRegion('ja')?.id).toBe('ja')
    expect(getEntryFontRegion('ja-JP')?.id).toBe('ja')
    expect(getEntryFontRegion('ko-KR')?.id).toBe('ko')
    expect(getEntryFontRegion('zh-Hans')?.id).toBe('zh-Hans')
    expect(getEntryFontRegion('zh-Hant')?.id).toBe('zh-Hant-TW')
    expect(getEntryFontRegion('zh-Hant-TW')?.id).toBe('zh-Hant-TW')
    expect(getEntryFontRegion('zh-Hant-HK')?.id).toBe('zh-Hant-HK')
    expect(getEntryFontRegion('en')).toBeUndefined()
  })
})

describe('getActiveEntryFontStylesheets', () => {
  it('loads Japanese fonts for Japanese UI even when entry fonts are disabled', () => {
    expect(getActiveEntryFontStylesheets('ja', 'en', false)).toEqual([ENTRY_FONT_REGIONS.ja.stylesheet])
    expect(getActiveEntryFontStylesheets('en', 'ja', false)).toEqual([])
  })

  it('loads regional fonts when entry fonts are enabled without duplicating Japanese', () => {
    expect(getActiveEntryFontStylesheets('ja', 'ja-JP', true)).toEqual([ENTRY_FONT_REGIONS.ja.stylesheet])
    expect(getActiveEntryFontStylesheets('ja', 'ko', true)).toEqual([
      ENTRY_FONT_REGIONS.ja.stylesheet,
      ENTRY_FONT_REGIONS.ko.stylesheet,
    ])
  })
})

describe('ensureEntryFontStylesheet', () => {
  beforeEach(() => {
    resetEntryFontStylesheetsForTest()
    entryFontLinks().forEach(link => link.remove())
  })

  it('injects the stylesheet once and resolves when it loads', async () => {
    let resolved = false
    const first = ensureEntryFontStylesheet(ENTRY_FONT_REGIONS.ko.stylesheet).then(() => { resolved = true })
    const second = ensureEntryFontStylesheet(ENTRY_FONT_REGIONS.ko.stylesheet)

    expect(entryFontLinks()).toHaveLength(1)
    await Promise.resolve()
    expect(resolved).toBe(false)

    entryFontLinks()[0].dispatchEvent(new Event('load'))
    await Promise.all([first, second])
    expect(resolved).toBe(true)
  })

  it('removes a failed stylesheet so a later call can retry', async () => {
    const failed = ensureEntryFontStylesheet(ENTRY_FONT_REGIONS.ko.stylesheet)
    entryFontLinks()[0].dispatchEvent(new Event('error'))
    await expect(failed).resolves.toBeUndefined()
    expect(entryFontLinks()).toHaveLength(0)

    void ensureEntryFontStylesheet(ENTRY_FONT_REGIONS.ko.stylesheet)
    expect(entryFontLinks()).toHaveLength(1)
  })
})

describe('getEntryFontFamilies', () => {
  it('returns base and regional fonts for Japanese in sans and serif modes', () => {
    expect(getEntryFontFamilies('ja', 'sans')).toEqual(['Inter Variable', 'LINE Seed JP'])
    expect(getEntryFontFamilies('ja-JP', 'serif')).toEqual(['Source Serif 4 Variable', 'Noto Serif JP Variable'])
  })

  it('returns regional fonts for Korean and Chinese variants', () => {
    expect(getEntryFontFamilies('ko', 'sans')).toEqual(['Inter Variable', 'Noto Sans KR Variable'])
    expect(getEntryFontFamilies('zh-Hans', 'serif')).toEqual(['Source Serif 4 Variable', 'Noto Serif SC Variable'])
    expect(getEntryFontFamilies('zh-Hant-HK', 'sans')).toEqual(['Inter Variable', 'Noto Sans HK Variable'])
    expect(getEntryFontFamilies('zh-Hant-TW', 'serif')).toEqual(['Source Serif 4 Variable', 'Noto Serif TC Variable'])
  })

  it('returns only base font for non-CJK languages and empty for system mode', () => {
    expect(getEntryFontFamilies('en', 'sans')).toEqual(['Inter Variable'])
    expect(getEntryFontFamilies('ja', 'system')).toEqual([])
  })
})

describe('preloadEntryFonts', () => {
  const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts')

  beforeEach(() => {
    document.documentElement.removeAttribute('data-font')
    resetEntryFontStylesheetsForTest()
    entryFontLinks().forEach(link => link.remove())
  })

  afterEach(() => {
    vi.useRealTimers()
    if (originalFonts) {
      Object.defineProperty(document, 'fonts', originalFonts)
    } else {
      delete (document as unknown as { fonts?: FontFaceSet }).fonts
    }
  })

  it('loads fonts for entry text in the active font mode', async () => {
    const load = vi.fn().mockResolvedValue([])
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } })
    document.documentElement.setAttribute('data-font', 'sans')

    const promise = preloadEntryFonts('今日は漢字のテスト', 'ja', 0)
    await Promise.resolve()
    // The regional @font-face rules are not available until the lazily
    // injected stylesheet has loaded.
    expect(load).not.toHaveBeenCalled()
    expect(entryFontLinks().map(link => link.href)).toEqual([new URL(ENTRY_FONT_REGIONS.ja.stylesheet, document.baseURI).href])

    entryFontLinks()[0].dispatchEvent(new Event('load'))
    await promise

    expect(load).toHaveBeenCalledTimes(2)
    expect(load).toHaveBeenNthCalledWith(1, '400 16px "Inter Variable"', '今日は漢字のテスト')
    expect(load).toHaveBeenNthCalledWith(2, '400 16px "LINE Seed JP"', '今日は漢字のテスト')
  })

  it('skips loading when text is empty or font mode is system', async () => {
    const load = vi.fn().mockResolvedValue([])
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } })

    await preloadEntryFonts('', 'ja')
    document.documentElement.setAttribute('data-font', 'system')
    await preloadEntryFonts('漢字', 'ja')

    expect(load).not.toHaveBeenCalled()
  })

  it('resolves after timeout if font loading stalls', async () => {
    vi.useFakeTimers()
    const load = vi.fn(() => new Promise<FontFace[]>(() => {}))
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } })

    let settled = false
    const promise = preloadEntryFonts('薔薇', 'ja', 150).then(() => {
      settled = true
    })

    await vi.advanceTimersByTimeAsync(149)
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await promise
    expect(settled).toBe(true)
  })

  it('resolves cleanly when document.fonts.load rejects', async () => {
    const load = vi.fn().mockRejectedValue(new Error('network error'))
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } })

    const promise = preloadEntryFonts('漢字', 'ja', 0)
    entryFontLinks()[0].dispatchEvent(new Event('load'))
    await expect(promise).resolves.toBeUndefined()
    expect(load).toHaveBeenCalledTimes(2)
  })
})
