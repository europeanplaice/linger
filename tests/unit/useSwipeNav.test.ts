import * as fc from 'fast-check'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { Mock } from 'vitest'
import { renderHook } from '@testing-library/react'
import { rubberBandOffset, useSwipeNav } from '../../src/hooks/useSwipeNav'
import type { SwipeDragEnd, SwipeDragState } from '../../src/hooks/useSwipeNav'
import { pbtParams } from './_helpers/pbt'

interface FakeTouchInit {
  type: string
  x: number
  y: number
  timeStamp?: number
  touchCount?: number
  target?: EventTarget
  cancelable?: boolean
}

// jsdom cannot construct real TouchEvents, so fabricate plain events carrying
// the touches/changedTouches shape the hook reads.
function dispatchTouch(el: EventTarget, { type, x, y, timeStamp, touchCount = 1, target, cancelable = true }: FakeTouchInit) {
  const e = new Event(type, { bubbles: true, cancelable }) as Event & {
    touches: { clientX: number; clientY: number }[]
    changedTouches: { clientX: number; clientY: number }[]
  }
  const point = { clientX: x, clientY: y }
  e.touches = type === 'touchend' || type === 'touchcancel'
    ? []
    : Array.from({ length: touchCount }, () => point)
  e.changedTouches = [point]
  if (timeStamp !== undefined) {
    Object.defineProperty(e, 'timeStamp', { value: timeStamp })
  }
  ;(target ?? el).dispatchEvent(e)
  return e
}

function swipe(el: EventTarget, fromX: number, toX: number, y = 200, opts: { durationMs?: number; toY?: number; target?: EventTarget } = {}) {
  const { durationMs = 200, toY = y, target } = opts
  dispatchTouch(el, { type: 'touchstart', x: fromX, y, timeStamp: 1000, target })
  dispatchTouch(el, { type: 'touchmove', x: (fromX + toX) / 2, y: (y + toY) / 2, timeStamp: 1000 + durationMs / 2, target })
  dispatchTouch(el, { type: 'touchend', x: toX, y: toY, timeStamp: 1000 + durationMs, target })
}

describe('useSwipeNav', () => {
  let el: HTMLDivElement
  let onSwipeLeft: Mock<() => void>
  let onSwipeRight: Mock<() => void>
  let onDragMove: Mock<(state: SwipeDragState) => void>
  let onDragEnd: Mock<(result: SwipeDragEnd) => void>
  const originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport')

  beforeEach(() => {
    el = document.createElement('div')
    document.body.replaceChildren(el)
    onSwipeLeft = vi.fn<() => void>()
    onSwipeRight = vi.fn<() => void>()
    onDragMove = vi.fn<(state: SwipeDragState) => void>()
    onDragEnd = vi.fn<(result: SwipeDragEnd) => void>()
  })

  afterEach(() => {
    window.getSelection()?.removeAllRanges()
    if (originalVisualViewport) {
      Object.defineProperty(window, 'visualViewport', originalVisualViewport)
    } else {
      delete (window as { visualViewport?: VisualViewport }).visualViewport
    }
  })

  function render(opts: { disabled?: boolean; allowEdgeSwipe?: boolean; preventNativeScrollOnSwipe?: boolean; withDrag?: boolean; onDeepSwipeLeft?: () => void; onDeepSwipeRight?: () => void } = {}) {
    const ref = { current: el }
    return renderHook(
      ({ disabled }: { disabled?: boolean }) =>
        useSwipeNav(
          ref,
          {
            onSwipeLeft,
            onSwipeRight,
            onDeepSwipeLeft: opts.onDeepSwipeLeft,
            onDeepSwipeRight: opts.onDeepSwipeRight,
            disabled,
            allowEdgeSwipe: opts.allowEdgeSwipe,
            preventNativeScrollOnSwipe: opts.preventNativeScrollOnSwipe,
            ...(opts.withDrag ? { onDragMove, onDragEnd } : {}),
          },
        ),
      { initialProps: { disabled: opts.disabled } },
    )
  }

  it('fires onSwipeLeft for a long leftward swipe', () => {
    render()
    swipe(el, 300, 200)
    expect(onSwipeLeft).toHaveBeenCalledTimes(1)
    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it('claims an editor touch when it locks horizontally and leaves a vertical drag native', () => {
    render({ preventNativeScrollOnSwipe: true })
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    const vertical = dispatchTouch(el, { type: 'touchmove', x: 295, y: 150, timeStamp: 1050 })
    dispatchTouch(el, { type: 'touchend', x: 295, y: 100, timeStamp: 1100 })

    expect(vertical.defaultPrevented).toBe(false)
    expect(onSwipeLeft).not.toHaveBeenCalled()

    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1200 })
    const horizontal = dispatchTouch(el, { type: 'touchmove', x: 260, y: 185, timeStamp: 1250 })
    dispatchTouch(el, { type: 'touchend', x: 200, y: 175, timeStamp: 1300 })

    expect(horizontal.defaultPrevented).toBe(true)
    expect(onSwipeLeft).toHaveBeenCalledTimes(1)
  })

  it('does not commit a day swipe once the browser has claimed the touch', () => {
    render({ preventNativeScrollOnSwipe: true, withDrag: true })
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 265, y: 185, timeStamp: 1040, cancelable: false })
    dispatchTouch(el, { type: 'touchmove', x: 225, y: 180, timeStamp: 1080, cancelable: false })
    dispatchTouch(el, { type: 'touchend', x: 180, y: 175, timeStamp: 1120, cancelable: false })

    expect(onDragMove).not.toHaveBeenCalled()
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it.each(['left', 'right'] as const)('ignores residual scroll before the first %s move', direction => {
    render({ preventNativeScrollOnSwipe: true, withDrag: true })
    const target = el.appendChild(document.createElement('textarea'))
    const sign = direction === 'left' ? -1 : 1
    target.scrollTop = 80
    dispatchTouch(target, { type: 'touchstart', x: 200, y: 200, timeStamp: 0 })
    // The previous vertical fling settles after touchstart but before the first move.
    target.scrollTop = 105
    target.dispatchEvent(new Event('scroll'))
    const move = dispatchTouch(target, { type: 'touchmove', x: 200 + sign * 35, y: 194, timeStamp: 40 })
    expect(move.defaultPrevented).toBe(true)
    expect(onDragMove).toHaveBeenCalledTimes(1)
    dispatchTouch(target, { type: 'touchend', x: 200 + sign * 100, y: 185, timeStamp: 160 })
    expect(onDragEnd).toHaveBeenCalledWith({ committed: true, direction })
    expect(onSwipeLeft).toHaveBeenCalledTimes(direction === 'left' ? 1 : 0)
    expect(onSwipeRight).toHaveBeenCalledTimes(direction === 'right' ? 1 : 0)
  })

  it('measures wobble from the settled scroll position when the first move is ambiguous', () => {
    render({ preventNativeScrollOnSwipe: true, withDrag: true })
    const target = el.appendChild(document.createElement('textarea'))
    target.scrollTop = 80
    dispatchTouch(target, { type: 'touchstart', x: 250, y: 250, timeStamp: 0 })
    target.scrollTop = 105
    const first = dispatchTouch(target, { type: 'touchmove', x: 240, y: 237, timeStamp: 20 })
    expect(first.defaultPrevented).toBe(false)
    target.scrollTop = 108
    target.dispatchEvent(new Event('scroll'))
    target.scrollTop = 105
    dispatchTouch(target, { type: 'touchmove', x: 215, y: 245, timeStamp: 60, cancelable: false })
    expect(onDragMove).toHaveBeenCalledTimes(1)
    dispatchTouch(target, { type: 'touchend', x: 150, y: 250, timeStamp: 160, cancelable: false })
    expect(onSwipeLeft).toHaveBeenCalledTimes(1)
    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it.each([
    [0, 0, 1], [7, 0, 1], [7, 7, 0], [45, 0, 0],
  ])('checks nested scroll excursion %i and final offset %i before navigation', (peak, end, count) => {
    render({ preventNativeScrollOnSwipe: true, withDrag: true })
    const target = el.appendChild(document.createElement('textarea'))
    dispatchTouch(target, { type: 'touchstart', x: 250, y: 250, timeStamp: 0 })
    dispatchTouch(target, { type: 'touchmove', x: 240, y: 230, timeStamp: 20 })
    target.scrollTop = peak
    target.dispatchEvent(new Event('scroll'))
    target.scrollTop = end
    dispatchTouch(target, { type: 'touchmove', x: 215, y: 245, timeStamp: 60, cancelable: false })
    dispatchTouch(target, { type: 'touchend', x: 150, y: 250, timeStamp: 160, cancelable: false })
    expect(onSwipeLeft).toHaveBeenCalledTimes(count)
    if (count) expect(onDragMove).toHaveBeenCalled()
  })

  it('fires onSwipeRight for a long rightward swipe', () => {
    render()
    swipe(el, 200, 300)
    expect(onSwipeRight).toHaveBeenCalledTimes(1)
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('fires for a short but fast flick', () => {
    render()
    swipe(el, 300, 250, 200, { durationMs: 60 })
    expect(onSwipeLeft).toHaveBeenCalledTimes(1)
  })

  it('ignores a short slow drag', () => {
    render()
    swipe(el, 300, 250, 200, { durationMs: 600 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('ignores a gesture that locks to the vertical axis', () => {
    render()
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 100, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 305, y: 160, timeStamp: 1100 })
    dispatchTouch(el, { type: 'touchend', x: 200, y: 300, timeStamp: 1200 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it('recovers from a small diagonal start when movement becomes horizontal', async () => {
    render({ preventNativeScrollOnSwipe: true, withDrag: true })
    await fc.assert(fc.property(
      fc.constantFrom(-1, 1), fc.integer({ min: 8, max: 14 }),
      fc.integer({ min: -10, max: 10 }), fc.integer({ min: 80, max: 150 }),
      (sign, x, y, distance) => {
        vi.clearAllMocks()
        dispatchTouch(el, { type: 'touchstart', x: 200, y: 100, timeStamp: 0 })
        dispatchTouch(el, { type: 'touchmove', x: 200 + sign * x, y: 100 + y, timeStamp: 20 })
        const move = dispatchTouch(el, { type: 'touchmove', x: 200 + sign * 50, y: 100, timeStamp: 90 })
        expect(move.defaultPrevented).toBe(true)
        expect(onDragMove).toHaveBeenCalled()
        dispatchTouch(el, { type: 'touchend', x: 200 + sign * distance, y: 100, timeStamp: 180 })
        expect(onSwipeLeft).toHaveBeenCalledTimes(sign < 0 ? 1 : 0)
        expect(onSwipeRight).toHaveBeenCalledTimes(sign > 0 ? 1 : 0)
      },
    ), { numRuns: 500 })
  })

  it('accepts a quick horizontal release without a decisive move unless scrolling took over', () => {
    render({ preventNativeScrollOnSwipe: true })
    for (const cancelable of [false, true]) {
      dispatchTouch(el, { type: 'touchstart', x: 200, y: 100, timeStamp: 0 })
      dispatchTouch(el, { type: 'touchmove', x: 195, y: 100, timeStamp: 20, cancelable })
      dispatchTouch(el, { type: 'touchend', x: 120, y: 100, timeStamp: 80 })
      expect(onSwipeLeft).toHaveBeenCalledTimes(cancelable ? 1 : 0)
    }
  })

  it.each([60, 70, 90, 99, 100, 101, 130])('routes a 100px diagonal with %ipx vertical travel', dy => {
    render({ preventNativeScrollOnSwipe: true })
    dispatchTouch(el, { type: 'touchstart', x: 200, y: 200, timeStamp: 0 })
    const move = dispatchTouch(el, { type: 'touchmove', x: 180, y: 200 - dy / 5, timeStamp: 40 })
    expect(move.defaultPrevented).toBe(dy < 100)
    dispatchTouch(el, { type: 'touchend', x: 100, y: 200 - dy, timeStamp: 200 })
    expect(onSwipeLeft).toHaveBeenCalledTimes(dy < 100 ? 1 : 0)
    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it('leaves a vertical-dominant diagonal to native scrolling even after a turn', () => {
    render()
    dispatchTouch(el, { type: 'touchstart', x: 200, y: 100, timeStamp: 0 })
    dispatchTouch(el, { type: 'touchmove', x: 178, y: 125, timeStamp: 30 })
    dispatchTouch(el, { type: 'touchend', x: 100, y: 110, timeStamp: 90 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('ignores a slow release after an ambiguous start', () => {
    render()
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 100, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 288, y: 111, timeStamp: 1060 })
    dispatchTouch(el, { type: 'touchend', x: 200, y: 115, timeStamp: 1200 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it('ignores a mostly-diagonal release even after a horizontal lock', () => {
    render()
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 100, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 280, y: 105, timeStamp: 1050 })
    dispatchTouch(el, { type: 'touchend', x: 200, y: 200, timeStamp: 1200 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('ignores a long-press hold before horizontal movement (caret loupe drag)', () => {
    render()
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 298, y: 200, timeStamp: 1250 })
    dispatchTouch(el, { type: 'touchmove', x: 240, y: 200, timeStamp: 1400 })
    dispatchTouch(el, { type: 'touchend', x: 180, y: 200, timeStamp: 1500 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('ignores touches starting at the screen edge by default', () => {
    render()
    swipe(el, 10, 150)
    swipe(el, window.innerWidth - 10, window.innerWidth - 150)
    expect(onSwipeLeft).not.toHaveBeenCalled()
    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it('handles touches starting at the screen edge when allowEdgeSwipe is true', () => {
    render({ allowEdgeSwipe: true })
    swipe(el, 10, 150)
    expect(onSwipeRight).toHaveBeenCalledTimes(1)
    swipe(el, window.innerWidth - 10, window.innerWidth - 150)
    expect(onSwipeLeft).toHaveBeenCalledTimes(1)
  })

  it('ignores swipes while the viewport is pinch-zoomed', () => {
    Object.defineProperty(window, 'visualViewport', {
      value: { scale: 1.5 },
      configurable: true,
    })
    render()
    swipe(el, 300, 200)
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('ignores multi-touch gestures', () => {
    render()
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000, touchCount: 2 })
    dispatchTouch(el, { type: 'touchmove', x: 250, y: 200, timeStamp: 1100, touchCount: 2 })
    dispatchTouch(el, { type: 'touchend', x: 200, y: 200, timeStamp: 1200 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('cancels when a second finger joins mid-gesture', () => {
    render({ withDrag: true })
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 250, y: 200, timeStamp: 1050 })
    dispatchTouch(el, { type: 'touchmove', x: 240, y: 200, timeStamp: 1070, touchCount: 2 })
    dispatchTouch(el, { type: 'touchend', x: 200, y: 200, timeStamp: 1200 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
    expect(onDragEnd).toHaveBeenCalledWith({ committed: false, direction: 'left' })
  })

  it('ignores swipes while the target textarea has a selection', () => {
    const textarea = document.createElement('textarea')
    textarea.value = 'hello world'
    el.appendChild(textarea)
    textarea.setSelectionRange(0, 5)
    render()
    swipe(el, 300, 200, 200, { target: textarea })
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('ignores swipes when non-textarea DOM text is selected', () => {
    const span = document.createElement('span')
    span.textContent = 'selected notice'
    el.appendChild(span)
    const range = document.createRange()
    range.selectNodeContents(span)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    render()
    swipe(el, 300, 200)
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('ignores a swipe whose long-press created a selection mid-gesture', () => {
    const textarea = document.createElement('textarea')
    textarea.value = 'hello world'
    el.appendChild(textarea)
    textarea.setSelectionRange(2, 2)
    render()
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000, target: textarea })
    dispatchTouch(el, { type: 'touchmove', x: 250, y: 200, timeStamp: 1100, target: textarea })
    textarea.setSelectionRange(0, 5)
    dispatchTouch(el, { type: 'touchend', x: 200, y: 200, timeStamp: 1200, target: textarea })
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('cancels when the user pulls back before releasing and clears reached feedback', () => {
    render({ withDrag: true })
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 200, y: 200, timeStamp: 1100 })
    expect(onDragMove).toHaveBeenLastCalledWith(expect.objectContaining({ dx: -100, reached: true }))
    dispatchTouch(el, { type: 'touchmove', x: 220, y: 200, timeStamp: 1150 })
    expect(onDragMove).toHaveBeenLastCalledWith(expect.objectContaining({ dx: -80, reached: false }))
    dispatchTouch(el, { type: 'touchend', x: 220, y: 200, timeStamp: 1200 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
    expect(onDragEnd).toHaveBeenCalledWith({ committed: false, direction: 'left' })
  })

  it('cancels an active drag when a second finger touches down', () => {
    render({ withDrag: true })
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 240, y: 200, timeStamp: 1050 })
    expect(onDragMove).toHaveBeenCalledTimes(1)

    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1080, touchCount: 2 })
    expect(onDragEnd).toHaveBeenCalledWith({ committed: false, direction: 'left' })

    dispatchTouch(el, { type: 'touchend', x: 200, y: 200, timeStamp: 1150 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('fires on a fast flick even after a brief initial pause', () => {
    render()
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 285, y: 200, timeStamp: 1150 })
    dispatchTouch(el, { type: 'touchmove', x: 282, y: 200, timeStamp: 1400 })
    dispatchTouch(el, { type: 'touchend', x: 240, y: 200, timeStamp: 1460 })
    expect(onSwipeLeft).toHaveBeenCalledTimes(1)
  })

  it('respects disabled at start and cancels an active drag if disabled mid-gesture', () => {
    const { rerender } = render({ disabled: true, withDrag: true })
    swipe(el, 300, 200)
    expect(onSwipeLeft).not.toHaveBeenCalled()
    expect(onDragMove).not.toHaveBeenCalled()

    rerender({ disabled: false })
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 250, y: 200, timeStamp: 1050 })
    expect(onDragMove).toHaveBeenCalledTimes(1)

    rerender({ disabled: true })
    dispatchTouch(el, { type: 'touchmove', x: 220, y: 200, timeStamp: 1100 })
    dispatchTouch(el, { type: 'touchend', x: 200, y: 200, timeStamp: 1150 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
    expect(onDragEnd).toHaveBeenCalledWith({ committed: false, direction: 'left' })
  })

  it('scales the distance threshold with container width', () => {
    Object.defineProperty(el, 'clientWidth', { value: 240, configurable: true })
    render()
    // 240 * 0.2 = 48px threshold, so a 52px slow drag should commit.
    swipe(el, 300, 248, 200, { durationMs: 600 })
    expect(onSwipeLeft).toHaveBeenCalledTimes(1)
  })

  it('reports drag progress and end callbacks for commit, short release, and touchcancel', () => {
    render({ withDrag: true })

    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 265, y: 200, timeStamp: 1050 })
    expect(onDragMove).toHaveBeenLastCalledWith({
      dx: -35,
      threshold: 70,
      progress: 0.5,
      reached: false,
      deepReached: false,
      direction: 'left',
    })
    dispatchTouch(el, { type: 'touchmove', x: 220, y: 200, timeStamp: 1100 })
    expect(onDragMove).toHaveBeenLastCalledWith({
      dx: -80,
      threshold: 70,
      progress: 1,
      reached: true,
      deepReached: false,
      direction: 'left',
    })
    dispatchTouch(el, { type: 'touchend', x: 210, y: 200, timeStamp: 1200 })
    expect(onDragEnd).toHaveBeenLastCalledWith({ committed: true, direction: 'left' })

    // Short slow release
    swipe(el, 200, 230, 200, { durationMs: 500 })
    expect(onDragEnd).toHaveBeenLastCalledWith({ committed: false, direction: 'right' })

    // touchcancel mid-drag
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 250, y: 200, timeStamp: 1050 })
    dispatchTouch(el, { type: 'touchcancel', x: 250, y: 200, timeStamp: 1060 })
    expect(onDragEnd).toHaveBeenLastCalledWith({ committed: false, direction: 'left' })
  })

  it('does nothing after touchcancel', () => {
    render()
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 250, y: 200, timeStamp: 1050 })
    dispatchTouch(el, { type: 'touchcancel', x: 250, y: 200, timeStamp: 1060 })
    dispatchTouch(el, { type: 'touchend', x: 200, y: 200, timeStamp: 1200 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('treats a tap (no movement) as nothing', () => {
    render()
    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchend', x: 300, y: 200, timeStamp: 1100 })
    expect(onSwipeLeft).not.toHaveBeenCalled()
    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it('triggers deep swipe when pulled past the deep threshold', () => {
    const onDeepSwipeLeft = vi.fn<() => void>()
    const onDeepSwipeRight = vi.fn<() => void>()
    render({ withDrag: true, onDeepSwipeLeft, onDeepSwipeRight })

    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 150, y: 200, timeStamp: 1150 })
    expect(onDragMove).toHaveBeenLastCalledWith({
      dx: -150,
      threshold: 70,
      progress: 1,
      reached: true,
      deepReached: true,
      direction: 'left',
    })
    dispatchTouch(el, { type: 'touchend', x: 150, y: 200, timeStamp: 1300 })
    expect(onDeepSwipeLeft).toHaveBeenCalledTimes(1)
    expect(onSwipeLeft).not.toHaveBeenCalled()

    swipe(el, 100, 260, 200, { durationMs: 300 })
    expect(onDeepSwipeRight).toHaveBeenCalledTimes(1)
    expect(onSwipeRight).not.toHaveBeenCalled()
  })

  it('keeps deepReached false and fires normal swipe when deep handlers are omitted', () => {
    render({ withDrag: true })

    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 140, y: 200, timeStamp: 1200 })
    expect(onDragMove).toHaveBeenLastCalledWith({
      dx: -160,
      threshold: 70,
      progress: 1,
      reached: true,
      deepReached: false,
      direction: 'left',
    })
    dispatchTouch(el, { type: 'touchend', x: 140, y: 200, timeStamp: 1300 })
    expect(onSwipeLeft).toHaveBeenCalledTimes(1)
  })

  it('falls back to normal swipe on fast flicks even past the deep distance', () => {
    const onDeepSwipeLeft = vi.fn<() => void>()
    render({ withDrag: true, onDeepSwipeLeft })

    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 140, y: 200, timeStamp: 1060 })
    expect(onDragMove).toHaveBeenLastCalledWith({
      dx: -160,
      threshold: 70,
      progress: 1,
      reached: true,
      deepReached: false,
      direction: 'left',
    })
    dispatchTouch(el, { type: 'touchend', x: 140, y: 200, timeStamp: 1080 })
    expect(onDeepSwipeLeft).not.toHaveBeenCalled()
    expect(onSwipeLeft).toHaveBeenCalledTimes(1)
  })

  it('enforces minimum deep swipe distance on narrow containers', () => {
    Object.defineProperty(el, 'clientWidth', { value: 240, configurable: true })
    const onDeepSwipeLeft = vi.fn<() => void>()
    render({ withDrag: true, onDeepSwipeLeft })

    // clientWidth 240 -> threshold 48, 48 * 1.9 = 91px, still below 135px minimum
    swipe(el, 300, 200, 200, { durationMs: 300 })
    expect(onDeepSwipeLeft).not.toHaveBeenCalled()
    expect(onSwipeLeft).toHaveBeenCalledTimes(1)
  })

  it('clears deepReached and cancels navigation when pulled back', () => {
    const onDeepSwipeLeft = vi.fn<() => void>()
    render({ withDrag: true, onDeepSwipeLeft })

    dispatchTouch(el, { type: 'touchstart', x: 300, y: 200, timeStamp: 1000 })
    dispatchTouch(el, { type: 'touchmove', x: 140, y: 200, timeStamp: 1200 })
    expect(onDragMove).toHaveBeenLastCalledWith(expect.objectContaining({
      reached: true,
      deepReached: true,
    }))
    dispatchTouch(el, { type: 'touchmove', x: 165, y: 200, timeStamp: 1260 })
    expect(onDragMove).toHaveBeenLastCalledWith(expect.objectContaining({
      reached: false,
      deepReached: false,
    }))
    dispatchTouch(el, { type: 'touchend', x: 165, y: 200, timeStamp: 1320 })
    expect(onDeepSwipeLeft).not.toHaveBeenCalled()
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('removes listeners on unmount', () => {
    const { unmount } = render()
    unmount()
    swipe(el, 300, 200)
    expect(onSwipeLeft).not.toHaveBeenCalled()
  })

  it('rubberBandOffset is odd, monotone non-decreasing, zero at origin, and bounded', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -5000, max: 5000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -5000, max: 5000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 1, max: 200, noNaN: true, noDefaultInfinity: true }),
        (a, b, maxOffset) => {
          expect(rubberBandOffset(0, maxOffset)).toBe(0)
          expect(rubberBandOffset(-a, maxOffset)).toBeCloseTo(-rubberBandOffset(a, maxOffset), 10)
          expect(Math.abs(rubberBandOffset(a, maxOffset))).toBeLessThanOrEqual(maxOffset)
          const [lo, hi] = a <= b ? [a, b] : [b, a]
          expect(rubberBandOffset(lo, maxOffset)).toBeLessThanOrEqual(rubberBandOffset(hi, maxOffset))
        },
      ),
      pbtParams(100),
    )
  })

  it('pairs every started drag notification with exactly one onDragEnd across arbitrary touch sequences', () => {
    type TouchStep = {
      type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel'
      x: number
      y: number
      dt: number
      touchCount: 1 | 2
    }
    const stepArb: fc.Arbitrary<TouchStep> = fc.record({
      type: fc.constantFrom<'touchstart' | 'touchmove' | 'touchend' | 'touchcancel'>(
        'touchstart', 'touchmove', 'touchend', 'touchcancel',
      ),
      x: fc.integer({ min: 30, max: 350 }),
      y: fc.integer({ min: 50, max: 400 }),
      dt: fc.integer({ min: 1, max: 180 }),
      touchCount: fc.constantFrom<1 | 2>(1, 1, 1, 2),
    })

    fc.assert(
      fc.property(
        fc.array(stepArb, { minLength: 1, maxLength: 24 }),
        (steps) => {
          let openDrag = false
          let unpairedEnds = 0
          let dragMoveCalls = 0
          let dragEndCalls = 0
          const { unmount } = renderHook(() => {
            useSwipeNav({ current: el }, {
              onSwipeLeft,
              onSwipeRight,
              allowEdgeSwipe: true,
              onDragMove: () => {
                openDrag = true
                dragMoveCalls += 1
              },
              onDragEnd: () => {
                if (!openDrag) unpairedEnds += 1
                openDrag = false
                dragEndCalls += 1
              },
            })
          })

          let ts = 1000
          for (const step of steps) {
            ts += step.dt
            dispatchTouch(el, {
              type: step.type,
              x: step.x,
              y: step.y,
              timeStamp: ts,
              touchCount: step.touchCount,
            })
          }
          unmount()

          expect(unpairedEnds).toBe(0)
          expect(openDrag).toBe(false)
          if (dragMoveCalls === 0) expect(dragEndCalls).toBe(0)
          else expect(dragEndCalls).toBeGreaterThanOrEqual(1)
        },
      ),
      pbtParams(100),
    )
  })
})
