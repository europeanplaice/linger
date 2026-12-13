import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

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
    const update = () => {
      // Focusing a textarea can move the caret a few pixels. Keep the top shadow
      // hidden until the user has moved farther into the document.
      setScrollAtTop(el.scrollTop < 16)
      setScrollAtBottom(el.scrollTop + el.clientHeight >= el.scrollHeight - 2)
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    const ro = new ResizeObserver(update)
    ro.observe(el)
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
