import { useEffect, useState, type ReactNode } from 'react'

const MOBILE_MEDIA_QUERY = '(max-width: 640px)'

function useMobileLayout(): boolean {
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(MOBILE_MEDIA_QUERY).matches,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(MOBILE_MEDIA_QUERY)
    const onChange = () => setIsMobile(query.matches)
    onChange()
    query.addEventListener?.('change', onChange)
    return () => query.removeEventListener?.('change', onChange)
  }, [])
  return isMobile
}

interface SidebarShellProps {
  open: boolean
  onClose: () => void
  closeLabel: string
  children: ReactNode
}

/**
 * Overlay + drawer `<aside>` shared by the authenticated and demo shells.
 *
 * On mobile the closed sidebar is translated off-canvas, so it must also
 * leave the tab order and accessibility tree (`inert` + `aria-hidden`) —
 * otherwise keyboard/screen-reader users tab through ~45 invisible controls.
 * On desktop the sidebar is always visible regardless of `open`, so it must
 * never be inert there.
 */
export function SidebarShell({ open, onClose, closeLabel, children }: SidebarShellProps) {
  const isMobile = useMobileLayout()
  const inert = !open && isMobile
  return (
    <>
      <div
        className={`sidebar-overlay ${open ? 'open' : ''}`}
        onClick={onClose}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClose() } }}
        role="button"
        tabIndex={open ? 0 : -1}
        aria-label={closeLabel}
      />
      <aside
        className={`sidebar ${open ? 'open' : ''}`}
        inert={inert ? true : undefined}
        aria-hidden={inert || undefined}
      >
        {children}
      </aside>
    </>
  )
}
