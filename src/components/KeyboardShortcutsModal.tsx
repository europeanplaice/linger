import { useEffect, useRef } from 'react'
import { motion } from 'motion/react'
import { useI18n } from '../i18n'

function detectMac(): boolean {
  if (typeof navigator === 'undefined') return false
  const uaDataPlatform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
  if (uaDataPlatform) return /mac/i.test(uaDataPlatform)
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
}

interface KeyboardShortcutsModalProps {
  onClose: () => void
}

export function KeyboardShortcutsModal({ onClose }: KeyboardShortcutsModalProps) {
  const { t } = useI18n()
  const isMac = detectMac()
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current!
    dialog.showModal()
    return () => { if (dialog.open) dialog.close() }
  }, [])

  const handleBackdropClick = (e: React.MouseEvent<HTMLDialogElement>) => {
    if (e.target === dialogRef.current) onClose()
  }

  const shortcuts = [
    {
      desc: t.settings.saveEntry,
      keys: isMac ? <><kbd>⌘</kbd><kbd>S</kbd></> : <><kbd>Ctrl</kbd><span>+</span><kbd>S</kbd></>,
    },
    { desc: t.settings.previousNextDay, keys: <><kbd>{isMac ? '⌥' : 'Alt'}</kbd><span>+</span><kbd>←</kbd><span>/</span><kbd>→</kbd></> },
    { desc: t.settings.previousNextEntry, keys: <><kbd>{isMac ? '⌥' : 'Alt'}</kbd><span>+</span><kbd>{isMac ? '⇧' : 'Shift'}</kbd><span>+</span><kbd>←</kbd><span>/</span><kbd>→</kbd></> },
    { desc: t.settings.goToToday, keys: <><kbd>{isMac ? '⌥' : 'Alt'}</kbd><span>+</span><kbd>↑</kbd></> },
    { desc: t.settings.toggleDarkTheme, keys: <><kbd>{isMac ? '⌃' : 'Ctrl'}</kbd><span>+</span><kbd>{isMac ? '⇧' : 'Shift'}</kbd><span>+</span><kbd>D</kbd></> },
    { desc: t.settings.toggleSerifFont, keys: <><kbd>{isMac ? '⌃' : 'Ctrl'}</kbd><span>+</span><kbd>{isMac ? '⇧' : 'Shift'}</kbd><span>+</span><kbd>F</kbd></> },
    {
      desc: t.settings.focusSearch,
      keys: isMac ? <><kbd>⌘</kbd><kbd>K</kbd></> : <><kbd>Ctrl</kbd><span>+</span><kbd>K</kbd></>,
    },
  ]

  return (
    <motion.dialog
      ref={dialogRef}
      className="shortcuts-dialog"
      aria-labelledby="shortcuts-title"
      onCancel={(e) => { e.preventDefault(); onClose() }}
      onClick={handleBackdropClick}
      initial={{ opacity: 0, y: 14, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 8, scale: 0.97 }}
      transition={{ type: 'spring', stiffness: 420, damping: 32 }}
    >
      <div className="shortcuts-header">
        <h3 id="shortcuts-title">{t.settings.keyboardShortcuts}</h3>
        <button className="shortcuts-close" onClick={onClose} aria-label={t.common.close}>×</button>
      </div>
      <div className="shortcuts-body">
        {shortcuts.map(({ desc, keys }, i) => (
          <div className="shortcuts-row" key={i}>
            <span className="shortcuts-desc">{desc}</span>
            <span className="shortcuts-keys">{keys}</span>
          </div>
        ))}
      </div>
    </motion.dialog>
  )
}
