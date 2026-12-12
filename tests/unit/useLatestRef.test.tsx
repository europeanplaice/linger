import { readFileSync } from 'node:fs'
import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useEvent, useLatestRef } from '../../src/hooks/useEvent'

function readSource(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8')
}

describe('useLatestRef / useEvent', () => {
  it('exposes the initial value and tracks updates after commit', () => {
    const { result, rerender } = renderHook(({ value }) => useLatestRef(value), {
      initialProps: { value: 'first' },
    })
    expect(result.current.current).toBe('first')

    rerender({ value: 'second' })
    expect(result.current.current).toBe('second')
  })

  it('keeps a stable callback identity that always invokes the latest handler', () => {
    const calls: string[] = []
    const { result, rerender } = renderHook(
      ({ label }: { label: string }) => useEvent((value: string) => { calls.push(`${label}:${value}`) }),
      { initialProps: { label: 'one' } },
    )
    const stable = result.current

    rerender({ label: 'two' })
    expect(result.current).toBe(stable)

    result.current('hello')
    expect(calls).toEqual(['two:hello'])
  })

  it('does not write refs during render in the shared hook or known call sites', () => {
    // Regression guard: writing `ref.current` in the component/hook body runs
    // during render, which React may discard (concurrent rendering) leaving a
    // stale value behind. Updates must happen in an effect instead.
    const expectations: Array<[string, RegExp]> = [
      ['../../src/hooks/useEvent.ts', /^ {2}ref\.current = value$/m],
      ['../../src/hooks/useMobileSidebar.ts', /^ {2}currentDateRef\.current = currentDate$/m],
      ['../../src/components/AuthenticatedApp.tsx', /^ {2}sendSocketRef\.current = socket\.send$/m],
      ['../../src/components/AuthenticatedApp.tsx', /^ {2}selectDateRef\.current = selectDate$/m],
      ['../../src/components/CalendarView.tsx', /^ {2}todayRef\.current = todayStr$/m],
      ['../../src/components/CalendarView.tsx', /^ {2}yearMonthRef\.current = \{ year, month \}$/m],
      ['../../src/components/CalendarView.tsx', /^ {2}onMonthChangeRef\.current = onMonthChange$/m],
      ['../../src/components/DemoApp.tsx', /^ {2}entriesRef\.current = entriesMap$/m],
      ['../../src/components/DemoApp.tsx', /^ {2}selectedDateRef\.current = selectedDate$/m],
      ['../../src/components/Turnstile.tsx', /^ {2}callback\.current = onToken$/m],
      ['../../src/components/Turnstile.tsx', /^ {2}failure\.current = onFailure$/m],
    ]

    for (const [path, pattern] of expectations) {
      expect(readSource(path), path).not.toMatch(pattern)
    }
  })
})
