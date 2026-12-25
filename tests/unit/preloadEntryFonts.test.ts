// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { getEntryFontFamilies, preloadEntryFonts } from '../../src/fonts/preloadEntryFonts'
import {
  ENTRY_FONT_REGIONS,
  getActiveEntryFontStylesheets,
  getEntryFontRegion,
  prepareUiFontStylesheets,
  prepareWritingFontStylesheets,
} from '../../src/fonts/entryFontRegions'
import {
  areEntryFontStylesheetsLoaded,
  ensureEntryFontStylesheet,
  ensureEntryFontStylesheets,
  isEntryFontStylesheetLoaded,
  resetEntryFontStylesheetsForTest,
} from '../../src/fonts/entryFontStylesheets'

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
  it('loads UI regional fonts even when entry fonts are disabled', () => {
    expect(getActiveEntryFontStylesheets('ja', 'en', false)).toEqual([ENTRY_FONT_REGIONS.ja.stylesheet])
    expect(getActiveEntryFontStylesheets('ko', 'en', false)).toEqual([ENTRY_FONT_REGIONS.ko.stylesheet])
    expect(getActiveEntryFontStylesheets('zh-Hans', 'en', false)).toEqual([ENTRY_FONT_REGIONS['zh-Hans'].stylesheet])
    expect(getActiveEntryFontStylesheets('en', 'ja', false)).toEqual([])
  })

  it('loads regional fonts when entry fonts are enabled without duplicating UI region', () => {
    expect(getActiveEntryFontStylesheets('ja', 'ja-JP', true)).toEqual([ENTRY_FONT_REGIONS.ja.stylesheet])
    expect(getActiveEntryFontStylesheets('ja', 'ko', true)).toEqual([
      ENTRY_FONT_REGIONS.ja.stylesheet,
      ENTRY_FONT_REGIONS.ko.stylesheet,
    ])
    expect(getActiveEntryFontStylesheets('ko', 'ko-KR', true)).toEqual([ENTRY_FONT_REGIONS.ko.stylesheet])
    expect(getActiveEntryFontStylesheets('ko', 'ja', true)).toEqual([
      ENTRY_FONT_REGIONS.ko.stylesheet,
      ENTRY_FONT_REGIONS.ja.stylesheet,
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

  it('tracks loaded state across load events, errors, and existing sheets', async () => {
    expect(isEntryFontStylesheetLoaded(ENTRY_FONT_REGIONS.ko.stylesheet)).toBe(false)
    expect(areEntryFontStylesheetsLoaded([ENTRY_FONT_REGIONS.ko.stylesheet])).toBe(false)

    const failed = ensureEntryFontStylesheet(ENTRY_FONT_REGIONS.ko.stylesheet)
    entryFontLinks()[0].dispatchEvent(new Event('error'))
    await failed
    expect(isEntryFontStylesheetLoaded(ENTRY_FONT_REGIONS.ko.stylesheet)).toBe(false)

    const ok = ensureEntryFontStylesheet(ENTRY_FONT_REGIONS.ko.stylesheet)
    entryFontLinks()[0].dispatchEvent(new Event('load'))
    await ok
    expect(isEntryFontStylesheetLoaded(ENTRY_FONT_REGIONS.ko.stylesheet)).toBe(true)
    expect(areEntryFontStylesheetsLoaded([ENTRY_FONT_REGIONS.ko.stylesheet])).toBe(true)

    resetEntryFontStylesheetsForTest()
    expect(isEntryFontStylesheetLoaded(ENTRY_FONT_REGIONS.ko.stylesheet)).toBe(false)

    Object.defineProperty(entryFontLinks()[0], 'sheet', { configurable: true, value: {} })
    expect(isEntryFontStylesheetLoaded(ENTRY_FONT_REGIONS.ko.stylesheet)).toBe(true)
  })
})

describe('ensureEntryFontStylesheets and prepare helpers', () => {
  beforeEach(() => {
    document.documentElement.removeAttribute('data-font')
    resetEntryFontStylesheetsForTest()
    entryFontLinks().forEach(link => link.remove())
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('resolves immediately for empty lists and waits for all stylesheets or timeout', async () => {
    await expect(ensureEntryFontStylesheets([])).resolves.toBeUndefined()

    vi.useFakeTimers()
    let settled = false
    const pending = ensureEntryFontStylesheets(
      ['/assets/fonts/test-ja.css', '/assets/fonts/test-ko.css'],
      200,
    ).then(() => { settled = true })

    expect(entryFontLinks()).toHaveLength(2)
    entryFontLinks()[0].dispatchEvent(new Event('load'))
    await vi.advanceTimersByTimeAsync(199)
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(settled).toBe(true)

    resetEntryFontStylesheetsForTest()
    entryFontLinks().forEach(link => link.remove())

    let allLoaded = false
    const waitBoth = ensureEntryFontStylesheets(
      ['/assets/fonts/test-ja-2.css', '/assets/fonts/test-ko-2.css'],
      200,
    ).then(() => { allLoaded = true })
    entryFontLinks()[0].dispatchEvent(new Event('load'))
    entryFontLinks()[1].dispatchEvent(new Event('load'))
    await waitBoth
    expect(allLoaded).toBe(true)
  })

  it('prepareUiFontStylesheets waits for unloaded regional UI fonts generically', async () => {
    expect(prepareUiFontStylesheets('en')).toBeUndefined()

    const pending = prepareUiFontStylesheets('ja')
    expect(pending).toBeInstanceOf(Promise)
    entryFontLinks()[0].dispatchEvent(new Event('load'))
    await pending

    expect(prepareUiFontStylesheets('ja')).toBeUndefined()

    resetEntryFontStylesheetsForTest()
    entryFontLinks().forEach(link => link.remove())

    const pendingKo = prepareUiFontStylesheets('ko')
    expect(pendingKo).toBeInstanceOf(Promise)
    entryFontLinks()[0].dispatchEvent(new Event('load'))
    await pendingKo

    expect(prepareUiFontStylesheets('ko')).toBeUndefined()
  })

  it('prepareWritingFontStylesheets respects system mode unless ignored', async () => {
    expect(prepareWritingFontStylesheets('en')).toBeUndefined()

    document.documentElement.setAttribute('data-font', 'system')
    expect(prepareWritingFontStylesheets('ko')).toBeUndefined()

    const pending = prepareWritingFontStylesheets('ko', { ignoreSystemMode: true })
    expect(pending).toBeInstanceOf(Promise)
    entryFontLinks()[0].dispatchEvent(new Event('load'))
    await pending

    expect(prepareWritingFontStylesheets('ko', { ignoreSystemMode: true })).toBeUndefined()
  })
})

describe('getEntryFontFamilies', () => {
  it('returns base and regional fonts for Japanese in sans and serif modes', () => {
    expect(getEntryFontFamilies('ja', 'sans')).toEqual(['Inter Variable', 'Noto Sans JP Variable'])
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
    expect(load).toHaveBeenNthCalledWith(2, '400 16px "Noto Sans JP Variable"', '今日は漢字のテスト')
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

  it('uses native glyphs until delayed Japanese subsets finish', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const load = vi.fn().mockReturnValue(new Promise<void>(resolve => { finish = resolve }))
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } })
    const ready = vi.fn()
    const promise = preloadEntryFonts('お楽しみ会 幼稚園', 'ja', 150, ready)
    entryFontLinks()[0].dispatchEvent(new Event('load'))
    await vi.advanceTimersByTimeAsync(150)
    await promise
    expect(ready.mock.calls).toEqual([[false]])
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(ready.mock.calls).toEqual([[false], [true]])
  })

  it('resolves cleanly when document.fonts.load rejects', async () => {
    const load = vi.fn().mockRejectedValue(new Error('network error'))
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } })

    const ready = vi.fn()
    const promise = preloadEntryFonts('漢字', 'ja', 0, ready)
    entryFontLinks()[0].dispatchEvent(new Event('load'))
    await expect(promise).resolves.toBeUndefined()
    expect(ready).toHaveBeenCalledWith(false)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('reports regional font unavailable immediately when the stylesheet fails to load', async () => {
    let finishBase!: () => void
    const load = vi.fn().mockReturnValue(new Promise<FontFace[]>(resolve => {
      finishBase = () => resolve([])
    }))
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } })

    const ready = vi.fn()
    const promise = preloadEntryFonts('漢字', 'ja', 0, ready)
    entryFontLinks()[0].dispatchEvent(new Event('error'))
    await Promise.resolve()
    await Promise.resolve()
    expect(ready).toHaveBeenCalledWith(false)
    expect(load).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledWith('400 16px "Inter Variable"', '漢字')

    finishBase()
    await expect(promise).resolves.toBeUndefined()
    expect(ready).toHaveBeenCalledTimes(1)
  })
})
