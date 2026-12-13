// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider, preloadLanguage, useI18n } from '../../src/i18n'
import { useWritingLanguage } from '../../src/hooks/useWritingLanguage'
import { deferred } from '../helpers/deferred'

function I18nProbe() {
  const { language, setLanguage } = useI18n()
  return (
    <div>
      <span data-testid="ui-lang">{language}</span>
      <button type="button" onClick={() => setLanguage('ja')}>to-ja</button>
      <button type="button" onClick={() => setLanguage('en')}>to-en</button>
    </div>
  )
}

function WritingProbe({ prepareFonts }: { prepareFonts?: (lang: string) => Promise<void> | undefined }) {
  const { language, preference, setLanguage } = useWritingLanguage(prepareFonts)
  return (
    <div>
      <span data-testid="writing-lang">{language}</span>
      <span data-testid="writing-pref">{preference}</span>
      <button type="button" onClick={() => setLanguage('ko')}>to-ko</button>
      <button type="button" onClick={() => setLanguage('en')}>to-en</button>
    </div>
  )
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe('I18nProvider UI font preparation', () => {
  it('waits for prepareUiFonts before switching language and cancels stale switches', async () => {
    const jaFonts = deferred<void>()
    const prepareUiFonts = vi.fn((lang: string) => (lang === 'ja' ? jaFonts.promise : undefined))

    render(
      <I18nProvider initialLanguage="en" prepareUiFonts={prepareUiFonts}>
        <I18nProbe />
      </I18nProvider>,
    )

    expect(screen.getByTestId('ui-lang').textContent).toBe('en')

    await act(async () => {
      screen.getByRole('button', { name: 'to-ja' }).click()
    })
    expect(prepareUiFonts).toHaveBeenCalledWith('ja')
    expect(screen.getByTestId('ui-lang').textContent).toBe('en')

    await act(async () => {
      screen.getByRole('button', { name: 'to-en' }).click()
    })
    expect(screen.getByTestId('ui-lang').textContent).toBe('en')

    await act(async () => {
      jaFonts.resolve()
      await jaFonts.promise
    })
    expect(screen.getByTestId('ui-lang').textContent).toBe('en')
  })

  it('switches immediately when prepareUiFonts returns undefined', async () => {
    await preloadLanguage('ja')
    const prepareUiFonts = vi.fn(() => undefined)
    render(
      <I18nProvider initialLanguage="en" prepareUiFonts={prepareUiFonts}>
        <I18nProbe />
      </I18nProvider>,
    )

    await act(async () => {
      screen.getByRole('button', { name: 'to-ja' }).click()
    })
    expect(screen.getByTestId('ui-lang').textContent).toBe('ja')
  })
})

describe('useWritingLanguage font preparation', () => {
  it('updates preference immediately while holding language until prepareFonts resolves', async () => {
    const koFonts = deferred<void>()
    const prepareFonts = vi.fn((lang: string) => (lang === 'ko' ? koFonts.promise : undefined))

    render(<WritingProbe prepareFonts={prepareFonts} />)
    const initialLang = screen.getByTestId('writing-lang').textContent
    expect(initialLang).toBeTruthy()
    expect(screen.getByTestId('writing-pref').textContent).toBe('auto')

    await act(async () => {
      screen.getByRole('button', { name: 'to-ko' }).click()
    })
    expect(prepareFonts).toHaveBeenCalledWith('ko')
    expect(screen.getByTestId('writing-pref').textContent).toBe('ko')
    expect(screen.getByTestId('writing-lang').textContent).toBe(initialLang)

    await act(async () => {
      koFonts.resolve()
      await koFonts.promise
    })
    expect(screen.getByTestId('writing-lang').textContent).toBe('ko')
  })

  it('ignores stale pending font loads on rapid switches and switches synchronously when ready', async () => {
    const koFonts = deferred<void>()
    const prepareFonts = vi.fn((lang: string) => (lang === 'ko' ? koFonts.promise : undefined))

    render(<WritingProbe prepareFonts={prepareFonts} />)
    const initialLang = screen.getByTestId('writing-lang').textContent

    await act(async () => {
      screen.getByRole('button', { name: 'to-ko' }).click()
    })
    expect(screen.getByTestId('writing-lang').textContent).toBe(initialLang)

    await act(async () => {
      screen.getByRole('button', { name: 'to-en' }).click()
    })
    expect(screen.getByTestId('writing-pref').textContent).toBe('en')
    expect(screen.getByTestId('writing-lang').textContent).toBe('en')

    await act(async () => {
      koFonts.resolve()
      await koFonts.promise
    })
    expect(screen.getByTestId('writing-lang').textContent).toBe('en')
  })
})
