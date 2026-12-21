import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

// Measure only near the end. scrollHeight is clamped to clientHeight for
// short entries, so probe with the larger padding when the text just fits.
function updateActionClearance(el: HTMLElement, mobile: boolean) {
  const attr = 'data-action-clearance'
  const expanded = el.hasAttribute(attr)
  const remaining = el.scrollHeight - el.clientHeight - el.scrollTop
  // Ignore the extra 36px when deciding whether to remove it again.
  const nearEnd = remaining <= (expanded ? 38 : 2)
  if (!mobile || !nearEnd) {
    if (expanded) el.removeAttribute(attr)
    return
  }
  if (!expanded) el.setAttribute(attr, '')
  if (el.scrollHeight <= el.clientHeight) {
    el.removeAttribute(attr)
  } else if (!expanded) {
    el.scrollTop = el.scrollHeight
  }
}

// Tracks whether a scrollable element is pinned to its top/bottom edge so the
// caller can show scroll shadows. Edge state is re-evaluated whenever content
// changes without tearing down the scroll listener or ResizeObserver on every
// keystroke; callers also call `attachScrollListeners` again once an enter
// animation finishes and the real element is in place.
export function useScrollEdges<T extends HTMLElement>(
  elementRef: RefObject<T | null>,
  { loading, text }: { loading: boolean; text: string },
) {
  const [scrollAtTop, setScrollAtTop] = useState(true)
  const [scrollAtBottom, setScrollAtBottom] = useState(true)
  const cleanupRef = useRef<(() => void) | undefined>(undefined)
  const attachedElRef = useRef<T | null>(null)
  const updateRef = useRef<(() => void) | undefined>(undefined)

  const attachScrollListeners = useCallback(() => {
    cleanupRef.current?.()
    cleanupRef.current = undefined
    const el = elementRef.current
    if (!el) return
    const mobile = window.matchMedia?.('(max-width: 640px)')
    const update = () => {
      updateActionClearance(el, mobile?.matches ?? false)
      // Focusing a textarea can move the caret a few pixels. Keep the top shadow
      // hidden until the user has moved farther into the document.
      setScrollAtTop(el.scrollTop < 16)
      setScrollAtBottom(el.scrollTop + el.clientHeight >= el.scrollHeight - 2)
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    const ro = new ResizeObserver(update)
    // Padding changes must not retrigger the size observer.
    ro.observe(el, { box: 'border-box' })
    attachedElRef.current = el
    updateRef.current = update
    cleanupRef.current = () => {
      el.removeEventListener('scroll', update)
      ro.disconnect()
      if (attachedElRef.current === el) attachedElRef.current = null
      if (updateRef.current === update) updateRef.current = undefined
    }
  }, [elementRef])

  useEffect(() => {
    if (loading) {
      setScrollAtTop(true)
      setScrollAtBottom(true)
      cleanupRef.current?.()
      cleanupRef.current = undefined
      return
    }
    attachScrollListeners()
    return () => { cleanupRef.current?.(); cleanupRef.current = undefined }
  }, [loading, attachScrollListeners])

  useEffect(() => {
    if (loading) return
    const el = elementRef.current
    if (!el) return
    if (attachedElRef.current === el && updateRef.current) {
      updateRef.current()
    } else {
      attachScrollListeners()
    }
  }, [loading, text, elementRef, attachScrollListeners])

  return { scrollAtTop, scrollAtBottom, attachScrollListeners }
}
