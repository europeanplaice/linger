import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SidebarShell } from '../../src/components/SidebarShell'

function mockMobileLayout(matchesMobile: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: matchesMobile,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
}

function renderShell(open: boolean) {
  return render(
    <SidebarShell open={open} onClose={() => {}} closeLabel="Close menu">
      <button type="button">Calendar day</button>
    </SidebarShell>,
  )
}

beforeEach(() => {
  mockMobileLayout(true)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('SidebarShell', () => {
  it('makes the closed mobile sidebar inert so its controls leave the tab order and accessibility tree', () => {
    const { container } = renderShell(false)
    // aria-hidden correctly removes it from role queries, so select the aside directly.
    const sidebar = container.querySelector('aside.sidebar')!
    expect(sidebar.hasAttribute('inert') || (sidebar as HTMLElement & { inert?: boolean }).inert === true).toBe(true)
    expect(sidebar.getAttribute('aria-hidden')).toBe('true')
  })

  it('does not inert the open mobile sidebar', () => {
    renderShell(true)
    const sidebar = screen.getByRole('complementary')
    expect(sidebar.hasAttribute('inert')).toBe(false)
    expect(sidebar.getAttribute('aria-hidden')).not.toBe('true')
  })

  it('never inerts the desktop sidebar, where it is always visible even when `open` is false', () => {
    mockMobileLayout(false)
    renderShell(false)
    const sidebar = screen.getByRole('complementary')
    expect(sidebar.hasAttribute('inert')).toBe(false)
    expect(sidebar.getAttribute('aria-hidden')).not.toBe('true')
    expect(screen.getByRole('button', { name: 'Calendar day' })).toBeTruthy()
  })

  it('keeps the overlay out of the tab order while closed and focusable while open', () => {
    const { rerender } = renderShell(false)
    const overlay = screen.getByRole('button', { name: 'Close menu' })
    expect(overlay.getAttribute('tabindex')).toBe('-1')

    rerender(
      <SidebarShell open onClose={() => {}} closeLabel="Close menu">
        <button type="button">Calendar day</button>
      </SidebarShell>,
    )
    const openOverlay = screen.getByRole('button', { name: 'Close menu' })
    expect(openOverlay.getAttribute('tabindex')).toBe('0')
  })
})
