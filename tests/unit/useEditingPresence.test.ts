import { renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useEditingPresence } from '../../src/hooks/useEditingPresence'

it('bridges autosaves, clears on navigation, and cancels a stale timer on disconnect', () => {
  vi.useFakeTimers()
  const send = vi.fn()
  const props = { connected: true, dirty: true, date: '2026-06-20' }
  const view = renderHook(({ connected, dirty, date }) => useEditingPresence(connected, send, dirty, date),
    { initialProps: props })
  try {
    expect(send).toHaveBeenLastCalledWith({ type: 'EDITING_STATE', date: props.date })
    view.rerender({ ...props, dirty: false })
    vi.advanceTimersByTime(7000)
    expect(send).toHaveBeenCalledTimes(1)
    view.rerender(props)
    vi.advanceTimersByTime(2000)
    expect(send).toHaveBeenCalledTimes(2)
    view.rerender({ ...props, date: '2026-06-21', dirty: false })
    expect(send).toHaveBeenLastCalledWith({ type: 'EDITING_STATE', date: null })
    view.rerender(props)
    view.rerender({ ...props, dirty: false })
    vi.advanceTimersByTime(8000)
    expect(send).toHaveBeenLastCalledWith({ type: 'EDITING_STATE', date: null })
    view.rerender(props)
    view.rerender({ ...props, dirty: false })
    view.rerender({ ...props, connected: false, dirty: false })
    vi.advanceTimersByTime(9000)
    expect(send).toHaveBeenLastCalledWith({ type: 'EDITING_STATE', date: props.date })
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})
