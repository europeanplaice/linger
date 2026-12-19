import { useCallback, useEffect, useRef } from 'react'
import { motion } from 'motion/react'
import type { ConflictBackup } from '../lib/conflictBackup'
import type { LoadedDiaryEntry } from '../types'
import { useRevisions } from '../hooks/useRevisions'
import { formatRevisionTime } from '../utils/date'
import { useI18n } from '../i18n'

interface Props {
  date: string
  fileId: string
  backup?: ConflictBackup | null
  onCompareBackup?: (content: string) => void
  onForgetBackup?: () => void
  baseVersion: string | null
  text: string
  savedText: string
  isDirty: boolean
  autoSave: boolean
  showUnsavedInAutoSave?: boolean
  readOnly?: boolean
  onSave: Parameters<typeof useRevisions>[0]['onSave']
  onRestored: (result: LoadedDiaryEntry) => void
  onClose: () => void
  onExpired: () => void
}

export function HistoryModal({ date, fileId, backup, onCompareBackup, onForgetBackup, baseVersion, text, savedText, isDirty, autoSave, showUnsavedInAutoSave, readOnly = false, onSave, onRestored, onClose, onExpired }: Props) {
  const { t, locale, writing } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const {
    revisions, showUnsavedEntry, listLoading, listError,
    selectedId, previewContent, previewLoading, previewError,
    diffSegments, restoring, restoreError,
    selectRevision, restore,
  } = useRevisions({
    fileId,
    date,
    baseVersion,
    text,
    savedText,
    isDirty,
    autoSave,
    showUnsavedInAutoSave,
    onSave,
    onRestored,
    onExpired,
    messages: {
      failedToLoadHistory: t.history.failedToLoadHistory,
      failedToLoadVersion: t.history.failedToLoadVersion,
      restoreConflict: t.history.restoreConflict,
      restoreFailed: t.history.restoreFailed,
    },
  })

  const isCurrentRevision = revisions.length > 0 && selectedId === revisions[0].id
  const isUnsavedRevision = selectedId === '__unsaved__'

  useEffect(() => {
    const dialog = dialogRef.current!
    dialog.showModal()
    return () => { if (dialog.open) dialog.close() }
  }, [])

  const handleCancel = useCallback((e: React.SyntheticEvent) => {
    e.preventDefault()
    onClose()
  }, [onClose])

  const handleBackdropClick = useCallback((e: React.MouseEvent<HTMLDialogElement>) => {
    if (e.target === dialogRef.current) onClose()
  }, [onClose])

  return (
    <motion.dialog
      ref={dialogRef}
      className="history-dialog"
      aria-labelledby="history-title"
      onCancel={handleCancel}
      onClick={handleBackdropClick}
      initial={{ opacity: 0, y: 14, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 8, scale: 0.97 }}
      transition={{ type: 'spring', stiffness: 420, damping: 32 }}
    >
      <div className="history-modal-header">
        <h3 id="history-title">{t.history.title}</h3>
        <button className="history-modal-close" onClick={onClose} aria-label={t.common.close}>×</button>
      </div>
      {backup && (
        <details className="conflict-comparison conflict-backup">
          <summary>{t.entry.backup} · {new Date(backup.savedAt).toLocaleString(locale)}</summary>
          <div className="conflict-comparison-grid">
            {[backup.local, backup.remote].map((content, index) => content !== null && (
              <div key={index}>
                <strong>{index ? t.entry.backupRemote : t.entry.yourVersion}</strong>
                <pre dir="auto">{content || t.entry.emptyVersion}</pre>
                <button type="button" className="notice-action"
                  disabled={readOnly || restoring || text === content || !onCompareBackup}
                  onClick={() => onCompareBackup?.(content)}>{t.entry.restoreCopy}</button>
              </div>
            ))}
          </div>
          <button type="button" className="notice-action" disabled={restoring || !onForgetBackup}
            onClick={onForgetBackup}>{t.entry.forgetBackup}</button>
        </details>
      )}
      {fileId && <div className="history-modal-body">
        <div className="history-revision-list">
          {listLoading && Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="history-skeleton-row" aria-hidden="true" />
          ))}
          {!listLoading && listError && (
            <div className="history-list-error">{listError}</div>
          )}
          <ul>
            {showUnsavedEntry && (
              <li>
                <button
                  type="button"
                  className={`history-revision-item${selectedId === '__unsaved__' ? ' selected' : ''}`}
                  onClick={() => selectRevision('__unsaved__')}
                  aria-current={selectedId === '__unsaved__' ? 'true' : undefined}
                >
                  <span className="history-revision-time">{t.history.unsaved}</span>
                  <span className="history-revision-badge unsaved-badge">{t.history.unsaved}</span>
                </button>
              </li>
            )}
            {!listLoading && !listError && revisions.map((rev, i) => (
              <li key={rev.id}>
                <button
                  type="button"
                  className={`history-revision-item${selectedId === rev.id ? ' selected' : ''}`}
                  onClick={() => selectRevision(rev.id)}
                  aria-current={selectedId === rev.id ? 'true' : undefined}
                >
                  <span className="history-revision-time">{formatRevisionTime(rev.modifiedTime, locale, t.dates)}</span>
                  {i === 0 && !showUnsavedEntry && <span className="history-revision-badge">{t.history.current}</span>}
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="history-preview-pane">
          {previewLoading && (
            <div className="history-preview-skeleton" aria-hidden="true">
              {[80, 65, 90, 40, 75, 55].map((width, i) => (
                <div key={i} className="history-preview-skeleton-row" style={{ width: `${width}%` }} />
              ))}
            </div>
          )}
          {!previewLoading && previewError && (
            <div className="history-preview-error" role="alert">{previewError}</div>
          )}
          {!previewLoading && !previewError && (
            <pre key={selectedId} className="history-preview-diff entry-typography" lang={writing.language} dir="auto">
              {diffSegments ? diffSegments.map((segment, index) => {
                const content = segment.value.split('\n').flatMap((line, lineIndex) =>
                  lineIndex === 0 ? [line] : [<br key={`br-${lineIndex}`} />, line],
                )
                if (segment.kind === 'plain') return <span key={index}>{content}</span>
                return <span key={index} className={segment.kind === 'add' ? 'diff-add-word' : 'diff-remove-word'}>{content}</span>
              }) : previewContent}
            </pre>
          )}
          <div className="history-modal-footer">
            {restoreError && <span className="history-restore-error">{restoreError}</span>}
            <button
              className="btn-restore"
              onClick={readOnly ? undefined : restore}
              disabled={readOnly || listLoading || previewLoading || isCurrentRevision || isUnsavedRevision || restoring || !previewContent || !!previewError}
            >
              {restoring ? t.history.restoring : t.history.restoreThisVersion}
            </button>
          </div>
        </div>
      </div>}
    </motion.dialog>
  )
}
