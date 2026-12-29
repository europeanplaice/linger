import { cleanup, renderHook } from '@testing-library/react'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useKeyboardInset } from '../../src/hooks/useKeyboardInset'
import { pbtParams } from './_helpers/pbt'

interface ViewportSample {
  innerHeight: number
  height: number
  offsetTop: number
  scale: number
}

function createFakeVisualViewport(initial: Omit<ViewportSample, 'innerHeight'>) {
  const listeners = new Map<string, Set<EventListener>>()
  const state = { ...initial }
  const viewport = {
    get height() { return state.height },
    get offsetTop() { return state.offsetTop },
    get scale() { return state.scale },
    addEventListener(type: string, cb: EventListener) {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(cb)
    },
    removeEventListener(type: string, cb: EventListener) {
      listeners.get(type)?.delete(cb)
    },
    set(next: Omit<ViewportSample, 'innerHeight'>) {
      Object.assign(state, next)
    },
    emit(type: 'resize' | 'scroll') {
      const event = new Event(type)
      listeners.get(type)?.forEach(cb => cb(event))
    },
    listenerCount() {
      let count = 0
      listeners.forEach(set => { count += set.size })
      return count
    },
  }
  return viewport
}

const sampleArb: fc.Arbitrary<ViewportSample> = fc.record({
  innerHeight: fc.integer({ min: 200, max: 1400 }),
  height: fc.double({ min: 100, max: 1400, noNaN: true, noDefaultInfinity: true }),
  offsetTop: fc.double({ min: -80, max: 600, noNaN: true, noDefaultInfinity: true }),
  scale: fc.double({ min: 0.5, max: 3, noNaN: true, noDefaultInfinity: true }),
})

const eventArb = fc.record({
  kind: fc.constantFrom<'resize' | 'scroll'>('resize', 'scroll'),
  sample: sampleArb,
})

describe('useKeyboardInset property-based tests', () => {
  const originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport')
  const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
  const originalRaf = window.requestAnimationFrame
  const originalCaf = window.cancelAnimationFrame

  afterEach(() => {
    cleanup()
    if (originalVisualViewport) Object.defineProperty(window, 'visualViewport', originalVisualViewport)
    else delete (window as { visualViewport?: VisualViewport }).visualViewport
    if (originalInnerHeight) Object.defineProperty(window, 'innerHeight', originalInnerHeight)
    window.requestAnimationFrame = originalRaf
    window.cancelAnimationFrame = originalCaf
    const root = document.documentElement
    root.removeAttribute('data-vv-pinned')
    root.style.removeProperty('--mobile-keyboard-inset-bottom')
    root.style.removeProperty('--mobile-visual-viewport-height')
    root.style.removeProperty('--mobile-visual-viewport-offset-top')
  })

  it('maintains CSS variable and data-vv-pinned invariants across arbitrary viewport updates', () => {
    const queue = new Map<number, FrameRequestCallback>()
    let nextId = 1
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextId++
      queue.set(id, cb)
      return id
    }
    window.cancelAnimationFrame = (id: number) => {
      queue.delete(id)
    }

    const flushRaf = () => {
      const pending = [...queue.values()]
      queue.clear()
      for (const cb of pending) cb(0)
    }

    fc.assert(
      fc.property(
        sampleArb,
        fc.array(eventArb, { minLength: 1, maxLength: 15 }),
        (initial, events) => {
          queue.clear()
          const fakeVv = createFakeVisualViewport(initial)
          Object.defineProperty(window, 'visualViewport', { configurable: true, value: fakeVv })
          Object.defineProperty(window, 'innerHeight', { configurable: true, value: initial.innerHeight })

          const { unmount } = renderHook(() => useKeyboardInset())
          flushRaf()

          const assertMatches = (s: ViewportSample) => {
            const root = document.documentElement
            const expectedOffset = Math.max(0, s.offsetTop)
            const expectedInset = Math.round(Math.max(0, s.innerHeight - s.height - expectedOffset))
            expect(root.style.getPropertyValue('--mobile-keyboard-inset-bottom')).toBe(`${expectedInset}px`)
            expect(expectedInset).toBeGreaterThanOrEqual(0)

            const shouldPin = !(s.scale > 1.01) && Math.round(expectedOffset) > 0
            if (shouldPin) {
              expect(root.hasAttribute('data-vv-pinned')).toBe(true)
              expect(root.style.getPropertyValue('--mobile-visual-viewport-height')).toBe(`${Math.round(s.height)}px`)
              expect(root.style.getPropertyValue('--mobile-visual-viewport-offset-top')).toBe(`${Math.round(expectedOffset)}px`)
            } else {
              expect(root.hasAttribute('data-vv-pinned')).toBe(false)
              expect(root.style.getPropertyValue('--mobile-visual-viewport-height')).toBe('')
              expect(root.style.getPropertyValue('--mobile-visual-viewport-offset-top')).toBe('')
            }
          }

          assertMatches(initial)

          for (const ev of events) {
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: ev.sample.innerHeight })
            fakeVv.set(ev.sample)
            fakeVv.emit(ev.kind)
            // Coalesce back-to-back updates to at most one queued frame.
            expect(queue.size).toBeLessThanOrEqual(1)
            flushRaf()
            assertMatches(ev.sample)
          }

          // Queue one final update and unmount before it runs — cleanup must cancel it and clear all state.
          fakeVv.emit('resize')
          expect(queue.size).toBe(1)
          unmount()
          expect(queue.size).toBe(0)
          expect(fakeVv.listenerCount()).toBe(0)
          const root = document.documentElement
          expect(root.hasAttribute('data-vv-pinned')).toBe(false)
          expect(root.style.getPropertyValue('--mobile-keyboard-inset-bottom')).toBe('')
          expect(root.style.getPropertyValue('--mobile-visual-viewport-height')).toBe('')
          expect(root.style.getPropertyValue('--mobile-visual-viewport-offset-top')).toBe('')
        },
      ),
      pbtParams(100),
    )
  })

  it('safely no-ops when window.visualViewport is unavailable', () => {
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined })
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
    const { unmount } = renderHook(() => useKeyboardInset())
    expect(rafSpy).not.toHaveBeenCalled()
    expect(document.documentElement.hasAttribute('data-vv-pinned')).toBe(false)
    unmount()
    rafSpy.mockRestore()
  })
})
