import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useScrollEdges } from '../../src/hooks/useScrollEdges'

describe('useScrollEdges', () => {
  let observeSpy: ReturnType<typeof vi.fn>
  let disconnectSpy: ReturnType<typeof vi.fn>
  let constructorCount: number
  const OriginalResizeObserver = globalThis.ResizeObserver

  beforeEach(() => {
    constructorCount = 0
    observeSpy = vi.fn()
    disconnectSpy = vi.fn()
    globalThis.ResizeObserver = class {
      constructor() {
        constructorCount++
      }
      observe = observeSpy
      unobserve = vi.fn()
      disconnect = disconnectSpy
    } as unknown as typeof ResizeObserver
  })

  afterEach(() => {
    globalThis.ResizeObserver = OriginalResizeObserver
  })

  it('re-evaluates scroll edges on text changes without recreating ResizeObserver', () => {
    const el = document.createElement('div')
    let scrollHeight = 200
    Object.defineProperty(el, 'scrollTop', { value: 0, configurable: true })
    Object.defineProperty(el, 'clientHeight', { value: 200, configurable: true })
    Object.defineProperty(el, 'scrollHeight', { get: () => scrollHeight, configurable: true })
    const ref = { current: el }

    const { result, rerender, unmount } = renderHook(
      ({ loading, text }) => useScrollEdges(ref, { loading, text }),
      { initialProps: { loading: false, text: 'hello' } },
    )

    expect(constructorCount).toBe(1)
    expect(result.current.scrollAtTop).toBe(true)
    expect(result.current.scrollAtBottom).toBe(true)

    scrollHeight = 500
    rerender({ loading: false, text: 'hello\nworld' })
    rerender({ loading: false, text: 'hello\nworld\nmore' })

    expect(constructorCount).toBe(1)
    expect(disconnectSpy).toHaveBeenCalledTimes(0)
    expect(result.current.scrollAtBottom).toBe(false)

    unmount()
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
  })
})
