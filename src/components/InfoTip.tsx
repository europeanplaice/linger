import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Info } from 'lucide-react'
import { useI18n } from '../i18n'

export function InfoTip({ text }: { text: string }) {
  const { t } = useI18n()
  const popId = useId()
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)

  const close = useCallback(() => {
    popRef.current?.hidePopover()
    setOpen(false)
    btnRef.current?.focus()
  }, [])

  const toggle = useCallback(() => {
    if (open) { close(); return }
    const btn = btnRef.current!
    const pop = popRef.current!
    const rect = btn.getBoundingClientRect()
    pop.style.top = `${rect.bottom + 6}px`
    pop.style.left = `${Math.max(8, Math.min(rect.left - 8, window.innerWidth - 240))}px`
    if ('showPopover' in HTMLElement.prototype) pop.showPopover()
    setOpen(true)
  }, [open, close])

  useEffect(() => {
    if (!open) return
    const handle = (e: MouseEvent | TouchEvent) => {
      const target = (e.target ?? (e as TouchEvent).touches?.[0]?.target) as Node | null
      if (!btnRef.current?.contains(target) && !popRef.current?.contains(target)) close()
    }
    document.addEventListener('mousedown', handle)
    document.addEventListener('touchstart', handle)
    return () => {
      document.removeEventListener('mousedown', handle)
      document.removeEventListener('touchstart', handle)
    }
  }, [open, close])

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`infotip-btn${open ? ' open' : ''}`}
        aria-label={t.settings.infoTipLabel}
        aria-expanded={open}
        aria-describedby={open ? popId : undefined}
        onClick={toggle}
        onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); close() } }}
      ><Info size={13} strokeWidth={2} aria-hidden="true" /></button>
      <div
        ref={popRef}
        id={popId}
        popover="manual"
        className="infotip-popover"
        onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); close() } }}
      >{text}</div>
    </>
  )
}
