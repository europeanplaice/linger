import { useEffect } from 'react'
import type { RefObject } from 'react'

const FOOTER_INSET_VAR = '--editor-footer-inset'

// Keeps the mobile Today button above the editor footer as its height changes.
export function useFooterInset(elementRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = elementRef.current
    if (!el) return

    const update = () => {
      document.documentElement.style.setProperty(FOOTER_INSET_VAR, `${Math.round(el.getBoundingClientRect().height)}px`)
    }

    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)

    return () => {
      ro.disconnect()
      document.documentElement.style.removeProperty(FOOTER_INSET_VAR)
    }
  }, [elementRef])
}
