import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CalendarView } from '../../src/components/CalendarView'
import { I18nProvider } from '../../src/i18n'

afterEach(cleanup)

describe('CalendarView civil dates', () => {
  it('places January 1 of year 0001 in the Monday column', () => {
    render(
      <I18nProvider initialLanguage="en">
        <CalendarView dates={new Set(['0001-01-01'])} selectedDate="0001-01-01" onSelect={vi.fn()} />
      </I18nProvider>,
    )

    const firstDay = screen.getByRole('button', { name: '0001-01-01' })
    const grid = firstDay.parentElement!
    expect(grid.children[0].textContent).toBe('Su')
    expect(grid.children[7].classList.contains('cal-day-empty')).toBe(true)
    expect(grid.children[8]).toBe(firstDay)
    expect((screen.getByRole('button', { name: 'Previous month' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
