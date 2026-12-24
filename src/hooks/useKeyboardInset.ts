import { useEffect } from 'react'

const KEYBOARD_INSET_VAR = '--mobile-keyboard-inset-bottom'
const VISUAL_VIEWPORT_HEIGHT_VAR = '--mobile-visual-viewport-height'
const VISUAL_VIEWPORT_OFFSET_TOP_VAR = '--mobile-visual-viewport-offset-top'
const VISUAL_VIEWPORT_PINNED_ATTR = 'data-vv-pinned'
const PINCH_ZOOM_THRESHOLD = 1.01

// Tracks the on-screen keyboard height and visual viewport scroll offset via
// visualViewport and publishes them as CSS custom properties on <html>, so the
// editor layout can lift above the mobile keyboard and keep the date header
// visible when the browser pans the visual viewport (e.g. iOS Safari / PWA).
// No-op on platforms without visualViewport.
export function useKeyboardInset() {
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return

    const root = document.documentElement
    let frameId: number | null = null

    const clearPinned = () => {
      root.removeAttribute(VISUAL_VIEWPORT_PINNED_ATTR)
      root.style.removeProperty(VISUAL_VIEWPORT_HEIGHT_VAR)
      root.style.removeProperty(VISUAL_VIEWPORT_OFFSET_TOP_VAR)
    }

    const update = () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId)
      frameId = window.requestAnimationFrame(() => {
        frameId = null
        const offsetTop = Math.max(0, viewport.offsetTop)
        const inset = Math.max(0, window.innerHeight - viewport.height - offsetTop)
        root.style.setProperty(KEYBOARD_INSET_VAR, `${Math.round(inset)}px`)

        const isPinchZoomed =
          typeof viewport.scale === 'number' && viewport.scale > PINCH_ZOOM_THRESHOLD
        const roundedOffsetTop = Math.round(offsetTop)
        if (!isPinchZoomed && roundedOffsetTop > 0) {
          root.style.setProperty(VISUAL_VIEWPORT_HEIGHT_VAR, `${Math.round(viewport.height)}px`)
          root.style.setProperty(VISUAL_VIEWPORT_OFFSET_TOP_VAR, `${roundedOffsetTop}px`)
          root.setAttribute(VISUAL_VIEWPORT_PINNED_ATTR, '')
        } else {
          clearPinned()
        }
      })
    }

    update()
    viewport.addEventListener('resize', update)
    viewport.addEventListener('scroll', update)

    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId)
      viewport.removeEventListener('resize', update)
      viewport.removeEventListener('scroll', update)
      root.style.removeProperty(KEYBOARD_INSET_VAR)
      clearPinned()
    }
  }, [])
}
