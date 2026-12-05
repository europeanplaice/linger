import { useState, useRef, useEffect, useLayoutEffect } from 'react'
import { useI18n } from '../i18n'
import type { DiaryEntry, DiaryExportResult } from '../types'
import { exportPortableHtml } from '../utils/portableExport'

interface ExportButtonProps {
  dates: string[]
  onExport: (dates: string[], onProgress: (done: number, total: number) => void) => Promise<DiaryExportResult>
}

interface ExportReview extends DiaryExportResult {
  fatalError?: string
}

export function ExportButton({ dates, onExport }: ExportButtonProps) {
  const { t, language } = useI18n()
  const [exporting, setExporting] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [review, setReview] = useState<ExportReview | null>(null)
  const [successCount, setSuccessCount] = useState<number | null>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const mountedRef = useRef(false)

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (confirmOpen) {
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) {
      dialog.close()
    }
  }, [confirmOpen])

  async function saveZip(entries: DiaryEntry[], partial: boolean) {
    const { default: JSZip } = await import('jszip')
    const zip = new JSZip()
    for (const { date, content } of entries) zip.file(`diary-${date}.txt`, content)
    zip.file('index.html', exportPortableHtml(entries, {
      language,
      title: t.export.portableDocumentTitle,
      subtitle: t.export.portableViewerSubtitle,
      searchPlaceholder: t.export.portableSearchPlaceholder,
    }))

    const blob = await zip.generateAsync({ type: 'blob' })
    if (!mountedRef.current) return
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `linger_diary_export_${new Date().toISOString().slice(0, 10)}${partial ? '_partial' : ''}.zip`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    setSuccessCount(entries.length)
    setReview(null)
    setConfirmOpen(false)
  }

  async function runExport(targetDates: string[], previous?: ExportReview) {
    if (exporting || targetDates.length === 0) return
    setExporting(true)
    setProgress({ done: 0, total: targetDates.length })
    try {
      const current = await onExport(targetDates, (done, total) => {
        if (mountedRef.current) setProgress({ done, total })
      })
      if (!mountedRef.current) return
      // A retry requests only unresolved dates, so the two sets are disjoint.
      const entries = [...(previous?.entries ?? []), ...current.entries].sort((a, b) => a.date.localeCompare(b.date))
      if (current.missing.length || current.failed.length) {
        setReview({ ...current, entries })
      } else {
        await saveZip(entries, false)
      }
    } catch (e) {
      if (!mountedRef.current) return
      const message = e instanceof Error ? e.message : String(e)
      setReview(previous ? { ...previous, fatalError: message } : { entries: [], missing: [], failed: [], fatalError: message })
    } finally {
      if (mountedRef.current) {
        setExporting(false)
        setProgress(null)
      }
    }
  }

  async function savePartial() {
    if (!review || exporting) return
    setExporting(true)
    try {
      await saveZip(review.entries, true)
    } catch (error) {
      if (mountedRef.current) setReview({ ...review, fatalError: error instanceof Error ? error.message : String(error) })
    } finally {
      if (mountedRef.current) setExporting(false)
    }
  }

  const handleExportClick = () => {
    if (dates.length === 0) return
    setReview(null)
    setSuccessCount(null)
    setConfirmOpen(true)
  }

  const close = () => {
    if (!exporting) {
      setConfirmOpen(false)
      setReview(null)
    }
  }

  const zipName = `linger_diary_export_${new Date().toISOString().slice(0, 10)}.zip`
  const sampleDates = [...dates].sort().slice(-3)
  const unresolvedCount = (review?.missing.length ?? 0) + (review?.failed.length ?? 0)

  return (
    <div className="settings-export">
      <button
        className="btn-export-modern"
        onClick={handleExportClick}
        disabled={exporting || dates.length === 0}
        title={t.export.title}
      >
        {exporting && progress ? (
          <span className="btn-export-progress">{t.export.progress(progress.done, progress.total)}</span>
        ) : (
          <>
            <svg className="btn-export-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            <span>{t.export.exportAll}</span>
          </>
        )}
      </button>
      {successCount !== null && <p className="export-success-status" role="status">{t.export.successSummary(successCount)}</p>}

      <dialog
        ref={dialogRef}
        className="export-confirm-dialog"
        aria-labelledby="export-confirm-title"
        onCancel={(e) => { e.preventDefault(); close() }}
        onClick={(e) => { if (e.target === dialogRef.current) close() }}
      >
        <h4 id="export-confirm-title" className="export-confirm-title">{review ? t.export.resultTitle : t.export.confirmTitle}</h4>
        {!review ? (
          <>
            <p className="export-confirm-desc">{t.export.confirmDesc(dates.length)}</p>
            <p className="export-format-note">{t.export.formatNote}</p>
            <pre className="export-format-tree" aria-hidden="true">
              <span className="export-format-zip">{zipName}</span>
              <span className="export-format-file">├ index.html</span>
              {sampleDates.map((date, i) => (
                <span key={date} className="export-format-file">
                  {i === sampleDates.length - 1 ? '└' : '├'} diary-{date}.txt
                </span>
              ))}
            </pre>
          </>
        ) : (
          <div className="export-result" aria-live="polite">
            {unresolvedCount > 0 && <p className="export-confirm-desc">{t.export.resultCounts(review.entries.length, review.missing.length, review.failed.length)}</p>}
            {review.missing.length > 0 && <p className="export-result-dates"><strong>{t.export.missingDates}</strong> {review.missing.join(', ')}</p>}
            {review.failed.length > 0 && (
              <div className="export-result-errors">
                <strong>{t.export.failedDates}</strong>
                <ul>{review.failed.map(({ date, error }) => <li key={date}>{date}: {error}</li>)}</ul>
              </div>
            )}
            {review.fatalError && <p className="export-result-error">{t.export.error}: {review.fatalError}</p>}
          </div>
        )}
        {exporting && progress && <p className="export-progress-status" role="status">{t.export.progress(progress.done, progress.total)}</p>}
        <div className="export-confirm-actions">
          <button className="export-confirm-cancel" onClick={close} disabled={exporting}>{review ? t.export.close : t.common.cancel}</button>
          {!review && <button className="export-confirm-start" onClick={() => void runExport(dates)} disabled={exporting}>{t.export.start}</button>}
          {review && unresolvedCount > 0 && <>
            <button className="export-confirm-start" onClick={() => void runExport([...review.missing, ...review.failed.map(item => item.date)], review)} disabled={exporting}>{t.export.retryFailed}</button>
            <button className="export-confirm-start" onClick={savePartial} disabled={exporting || review.entries.length === 0}>{t.export.savePartial}</button>
          </>}
        </div>
      </dialog>
    </div>
  )
}
