import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'

// Wait for a clear direction before claiming a touch.
const DIRECTION_LOCK_PX = 10
// Require a clearer lead during initial jitter, then use the dominant axis.
const DIAGONAL_LIMIT_PX = 20
const EARLY_LOCK_RATIO = 1.3
const SWIPE_DEFAULT_DISTANCE_PX = 70
const SWIPE_MIN_DISTANCE_PX = 48
const SWIPE_MAX_DISTANCE_PX = 72
const SWIPE_WIDTH_RATIO = 0.2
// A faster flick may travel less distance and still count as a swipe.
const FLICK_DISTANCE_PX = 40
const FLICK_VELOCITY_PX_MS = 0.5
const VELOCITY_WINDOW_MS = 120
// Touches starting at the screen edge are likely the browser's own
// back/forward navigation gesture — leave those alone.
const EDGE_GUARD_PX = 24
// Stationary holds before moving indicate an OS long-press (e.g. caret loupe).
const LONG_PRESS_MS = 350
// Pulling back from the furthest drag point cancels an accidental swipe.
const REVERSE_CANCEL_PX = 16
const PINCH_ZOOM_THRESHOLD = 1.05
const DEEP_SWIPE_MULTIPLIER = 1.9
const DEEP_SWIPE_MIN_DISTANCE_PX = 135
const DEEP_SWIPE_MIN_DURATION_MS = 150

export function rubberBandOffset(dx: number, maxOffset = 44): number {
  return Math.sign(dx) * maxOffset * (1 - Math.exp(-Math.abs(dx) / 110))
}

export interface SwipeDragState {
  dx: number
  threshold: number
  progress: number
  reached: boolean
  deepReached: boolean
  direction: 'left' | 'right'
}

export interface SwipeDragEnd {
  committed: boolean
  direction: 'left' | 'right' | null
}

export interface SwipeNavHandlers {
  onSwipeLeft: () => void
  onSwipeRight: () => void
  onDeepSwipeLeft?: () => void
  onDeepSwipeRight?: () => void
  disabled?: boolean
  allowEdgeSwipe?: boolean
  preventNativeScrollOnSwipe?: boolean
  onDragMove?: (state: SwipeDragState) => void
  onDragEnd?: (result: SwipeDragEnd) => void
}

function swipeDistanceThreshold(el: HTMLElement): number {
  if (el.clientWidth <= 0) return SWIPE_DEFAULT_DISTANCE_PX
  return Math.min(
    SWIPE_MAX_DISTANCE_PX,
    Math.max(SWIPE_MIN_DISTANCE_PX, Math.round(el.clientWidth * SWIPE_WIDTH_RATIO)),
  )
}

function deepSwipeDistanceThreshold(threshold: number): number {
  return Math.max(DEEP_SWIPE_MIN_DISTANCE_PX, Math.round(threshold * DEEP_SWIPE_MULTIPLIER))
}

function isPinchZoomed(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.visualViewport?.scale === 'number' &&
    window.visualViewport.scale > PINCH_ZOOM_THRESHOLD
  )
}

function hasTextSelection(target: EventTarget | null): boolean {
  if (
    (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) &&
    target.selectionStart !== target.selectionEnd
  ) {
    return true
  }
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
  return Boolean(sel && !sel.isCollapsed)
}

// Detect deliberate horizontal touch swipes on an element with
// `touch-action: pan-y`. Leave vertical scrolling and long-press selection
// to the browser.
export function useSwipeNav(ref: RefObject<HTMLElement | null>, handlers: SwipeNavHandlers) {
  const handlersRef = useRef(handlers)
  const preventNativeScrollOnSwipe = handlers.preventNativeScrollOnSwipe ?? false
  useEffect(() => { handlersRef.current = handlers }, [handlers])

  useEffect(() => {
    const el = ref.current
    if (!el) return

    let active = false
    let scrollPositions: Array<[Element, number]> = []
    // A small initial wobble can scroll a few pixels and immediately return.
    // Require the original position at release, even for that transient motion.
    const scrolled = (atRelease = false) => scrollPositions.some(([node, top]) =>
      Math.abs(node.scrollTop - top) >= (!atRelease ? DIRECTION_LOCK_PX : 0.01),
    )
    let axis: 'x' | 'y' | null = null
    let startX = 0
    let startY = 0
    let startTime = 0
    let minDx = 0
    let maxDx = 0
    let dragNotified = false
    let lastDirection: 'left' | 'right' | null = null
    let samples: Array<{ x: number; t: number }> = []

    const finishDrag = (committed: boolean, direction: 'left' | 'right' | null) => {
      if (!dragNotified) return
      dragNotified = false
      handlersRef.current.onDragEnd?.({ committed, direction })
    }

    const cancelDrag = () => {
      active = false
      finishDrag(false, lastDirection)
    }

    const onTouchStart = (e: TouchEvent) => {
      cancelDrag()
      lastDirection = null
      if (handlersRef.current.disabled) return
      if (e.touches.length !== 1) return
      if (isPinchZoomed()) return
      const t = e.touches[0]
      if (!handlersRef.current.allowEdgeSwipe && (t.clientX < EDGE_GUARD_PX || t.clientX > window.innerWidth - EDGE_GUARD_PX)) return
      // A touch starting while text is selected is most likely a selection
      // handle being dragged — large horizontal movement, but not a swipe.
      if (hasTextSelection(e.target)) return
      scrollPositions = []
      active = true
      axis = null
      startX = t.clientX
      startY = t.clientY
      startTime = e.timeStamp
      minDx = 0
      maxDx = 0
      samples = [{ x: t.clientX, t: e.timeStamp }]
    }

    const onTouchMove = (e: TouchEvent) => {
      if (!active) return
      if (handlersRef.current.disabled || e.touches.length !== 1 || hasTextSelection(e.target)) {
        cancelDrag()
        return
      }
      // Chromium can stop sending cancelable moves after an undecided start
      // even if no scroll occurred. Never recover an already claimed first move.
      if (scrolled() || (preventNativeScrollOnSwipe && !e.cancelable && scrollPositions.length === 0)) {
        cancelDrag()
        return
      }
      const t = e.touches[0]
      samples.push({ x: t.clientX, t: e.timeStamp })
      while (samples.length > 2 && e.timeStamp - samples[1].t > VELOCITY_WINDOW_MS) {
        samples.shift()
      }

      const rawDx = t.clientX - startX
      const rawDy = t.clientY - startY
      const absDx = Math.abs(rawDx)
      const absDy = Math.abs(rawDy)

      if (axis === null) {
        const distance = Math.max(absDx, absDy)
        if (distance >= DIRECTION_LOCK_PX) {
          if (e.timeStamp - startTime >= LONG_PRESS_MS) {
            active = false
            return
          }
          if (distance >= DIAGONAL_LIMIT_PX && absDx > absDy) axis = 'x'
          else if (absDx > absDy * EARLY_LOCK_RATIO) axis = 'x'
          else if (preventNativeScrollOnSwipe ? distance > DIAGONAL_LIMIT_PX :
            distance >= DIAGONAL_LIMIT_PX || absDy > absDx * EARLY_LOCK_RATIO) axis = 'y'
        }
        // Inertia can settle between touchstart and the first move. Only
        // track native scrolling when we defer a decision on that move.
        if (axis === null && preventNativeScrollOnSwipe && scrollPositions.length === 0) {
          for (let node: Element | null = e.target instanceof Element ? e.target : el; node; node = node.parentElement) {
            scrollPositions.push([node, node.scrollTop])
          }
        }
      }
      if (axis !== 'x') return

      if (preventNativeScrollOnSwipe && e.cancelable) e.preventDefault()

      minDx = Math.min(minDx, rawDx)
      maxDx = Math.max(maxDx, rawDx)
      const threshold = swipeDistanceThreshold(el)
      const direction: 'left' | 'right' = rawDx < 0 ? 'left' : rawDx > 0 ? 'right' : (lastDirection ?? 'left')
      lastDirection = direction
      const pullback = rawDx < 0 ? rawDx - minDx : rawDx > 0 ? maxDx - rawDx : 0
      const canDeep = direction === 'left'
        ? Boolean(handlersRef.current.onDeepSwipeLeft)
        : Boolean(handlersRef.current.onDeepSwipeRight)
      const reached = absDx > absDy && absDx >= threshold && pullback < REVERSE_CANCEL_PX
      const elapsed = e.timeStamp - startTime
      const deepThreshold = deepSwipeDistanceThreshold(threshold)
      const deepReached = canDeep && reached && absDx >= deepThreshold && elapsed >= DEEP_SWIPE_MIN_DURATION_MS
      dragNotified = true
      handlersRef.current.onDragMove?.({
        dx: rawDx,
        threshold,
        progress: Math.min(1, absDx / threshold),
        reached,
        deepReached,
        direction,
      })
    }

    const onTouchEnd = (e: TouchEvent) => {
      if (!active) return
      active = false
      if (axis === 'y') return
      // A quick flick can end before a decisive touchmove arrives.
      if (axis === null && (!e.cancelable || e.timeStamp - startTime > VELOCITY_WINDOW_MS)) return
      // Long-press during the gesture may have selected text (and dragging
      // extended the selection) — that movement is not a swipe either.
      if (scrolled(true) || handlersRef.current.disabled || hasTextSelection(e.target)) {
        finishDrag(false, lastDirection)
        return
      }
      const t = e.changedTouches[0]
      if (!t) {
        finishDrag(false, lastDirection)
        return
      }
      const dx = t.clientX - startX
      const dy = t.clientY - startY
      const absDx = Math.abs(dx)
      if (absDx <= Math.abs(dy)) {
        finishDrag(false, lastDirection)
        return
      }

      const direction: 'left' | 'right' = dx < 0 ? 'left' : 'right'
      const pullback = dx < 0 ? dx - minDx : maxDx - dx
      if (pullback >= REVERSE_CANCEL_PX) {
        finishDrag(false, direction)
        return
      }

      const threshold = swipeDistanceThreshold(el)
      const refSample = samples.find(s => e.timeStamp - s.t <= VELOCITY_WINDOW_MS) ?? samples[samples.length - 1]
      const recentDx = t.clientX - refSample.x
      const recentDt = Math.max(1, e.timeStamp - refSample.t)
      const sameDir = (dx < 0 && recentDx < 0) || (dx > 0 && recentDx > 0)
      const recentSpeed = sameDir ? Math.abs(recentDx) / recentDt : 0
      const overallSpeed = absDx / Math.max(1, e.timeStamp - startTime)
      const isFlick = absDx >= FLICK_DISTANCE_PX && (recentSpeed >= FLICK_VELOCITY_PX_MS || overallSpeed >= FLICK_VELOCITY_PX_MS)
      const isSwipe = (axis === 'x' && absDx >= threshold) || isFlick
      if (!isSwipe) {
        finishDrag(false, direction)
        return
      }

      const deepHandler = dx < 0 ? handlersRef.current.onDeepSwipeLeft : handlersRef.current.onDeepSwipeRight
      const elapsed = e.timeStamp - startTime
      const deepThreshold = deepSwipeDistanceThreshold(threshold)
      const isDeepSwipe = Boolean(deepHandler) && absDx >= deepThreshold && elapsed >= DEEP_SWIPE_MIN_DURATION_MS
      finishDrag(true, direction)
      if (isDeepSwipe && deepHandler) {
        deepHandler()
      } else if (dx < 0) {
        handlersRef.current.onSwipeLeft()
      } else {
        handlersRef.current.onSwipeRight()
      }
    }

    const onTouchCancel = () => { cancelDrag() }

    const onScroll = () => {
      if (active && scrolled()) cancelDrag()
    }
    if (preventNativeScrollOnSwipe) document.addEventListener('scroll', onScroll, true)
    const opts: AddEventListenerOptions = { passive: true }
    el.addEventListener('touchstart', onTouchStart, opts)
    el.addEventListener('touchmove', onTouchMove, { passive: !preventNativeScrollOnSwipe })
    el.addEventListener('touchend', onTouchEnd, opts)
    el.addEventListener('touchcancel', onTouchCancel, opts)
    return () => {
      cancelDrag()
      document.removeEventListener('scroll', onScroll, true)
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('touchend', onTouchEnd)
      el.removeEventListener('touchcancel', onTouchCancel)
    }
  }, [ref, preventNativeScrollOnSwipe])
}
