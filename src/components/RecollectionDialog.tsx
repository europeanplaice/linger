import { Suspense, useLayoutEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { motion } from 'motion/react'
import { useI18n } from '../i18n'

export function RecollectionDialog({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)

  useLayoutEffect(() => {
    const dialog = dialogRef.current!
    dialog.showModal()
    return () => { if (dialog.open) dialog.close() }
  }, [])

  return (
    <motion.dialog
      ref={dialogRef}
      className="recollection-dialog"
      aria-labelledby="recollection-title"
      onCancel={e => { e.preventDefault(); onClose() }}
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
      initial={{ opacity: 0, y: 18 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 10 }}
      transition={{ type: 'spring', stiffness: 360, damping: 34 }}
    >
      <div className="recollection-header">
        <h2 className="recollection-title" id="recollection-title">{t.recollection.title}</h2>
        <button type="button" className="recollection-close" onClick={onClose} aria-label={t.recollection.close}>
          <X size={18} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>
      <Suspense fallback={<p className="recollection-empty" role="status">{t.app.loading}</p>}>
        {children}
      </Suspense>
    </motion.dialog>
  )
}
