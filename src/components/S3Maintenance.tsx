import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import type { S3Settings } from '../types'
import {
  checkS3Backup, loadS3History, previewS3Version, repairS3Backup, replaceS3Conflict, restoreS3Preview,
  type BackupCheck, type BackupDay, type BackupPreview,
} from '../api/s3Settings'
import { s3Failure } from '../api/s3Errors'
import { useLatestRef } from '../hooks/useEvent'

type History = Awaited<ReturnType<typeof loadS3History>>
type Props = {
  target: Omit<S3Settings, 'enabled'>
  disabled: boolean
  setBusy: (busy: boolean) => void
  canRestore: (date: string) => Promise<boolean>
  onRestored?: () => void
  onRepair: () => void
}
const secondary = 'settings-action-btn settings-action-btn--secondary'

export function S3Maintenance({ target, disabled, setBusy, canRestore, onRestored, onRepair }: Props) {
  const { t, locale } = useI18n()
  const s = t.settings
  const [report, setReport] = useState<BackupCheck>()
  const [confirmDate, setConfirmDate] = useState<string>()
  const [history, setHistory] = useState<History>()
  const [selected, setSelected] = useState<string[]>([])
  const [preview, setPreview] = useState<BackupPreview>()
  const [day, setDay] = useState<BackupDay>()
  const [index, setIndex] = useState(0)
  const [message, setMessage] = useState('')
  const [errors, setErrors] = useState<string[]>([])
  const [audit, setAudit] = useState(false)
  const [progress, setProgress] = useState('')
  const operation = useRef<AbortController | null>(null)
  const allowed = useLatestRef(canRestore)
  const repairs = report ? report.missing.length + report.stale.length : 0

  useEffect(() => () => {
    operation.current?.abort()
  }, [])

  async function run(task: (signal: AbortSignal) => Promise<void>, checking = false) {
    if (disabled || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setBusy(true)
    setAudit(checking)
    setErrors([])
    setMessage('')
    setProgress(s.s3Checking)
    try {
      await task(controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) setErrors([s.s3Issues[s3Failure(error)]])
    } finally {
      operation.current = null
      setProgress('')
      setBusy(false)
    }
  }

  function browse(versions: boolean) {
    void run(async signal => {
      setHistory(undefined)
      setPreview(undefined)
      setDay(undefined)
      setSelected([])
      setHistory(await loadS3History(target, versions, signal))
    })
  }

  function restore(days: BackupDay[], confirmed?: BackupPreview) {
    if (!history) return
    void run(async signal => {
      const restored = new Set<string>()
      const failures: string[] = []
      for (const item of days) {
        if (signal.aborted) break
        const { date } = item
        setProgress(`${s.s3Restoring} ${date}`)
        try {
          if (item.existing && !confirmed) continue
          const data = confirmed ?? await previewS3Version(history.scope, item, item.versions[0])
          signal.throwIfAborted()
          if (!await allowed.current(date)) {
            failures.push(`${date} · ${s.s3Draft}`)
            continue
          }
          const warning = await restoreS3Preview(data, signal)
          restored.add(date)
          if (warning) failures.push(`${date} · ${s.s3MirrorPending} ${s.s3Issues[warning]}`)
        } catch (error) {
          const code = s3Failure(error)
          failures.push(`${date} · ${s.s3Issues[code]}`)
          if (code === 'auth' || code === 'denied') break
        }
      }
      setErrors(failures)
      if (restored.size) {
        setReport(undefined)
        setConfirmDate(undefined)
        setDay(undefined)
        setPreview(undefined)
        setHistory({ ...history, days: history.days.filter(item => !restored.has(item.date)) })
        setSelected(previous => previous.filter(date => !restored.has(date)))
        setMessage(s.s3RestoredCount(restored.size))
        onRestored?.()
      }
    })
  }

  const feedback = <>
    <div role="status">{progress || message}</div>
    {errors.length > 0 && <div role="alert" className="s3-replace-warning">{errors.map(error => <p key={error}>{error}</p>)}</div>}
  </>

  return <>
    <div className="settings-s3-group-title">{s.s3Audit}</div>
    <div className="s3-maintenance">
      <p>{s.s3CheckHelp}</p>
      <button type="button" className={secondary} disabled={disabled} onClick={() => void run(async signal => {
        setReport(undefined)
        setConfirmDate(undefined)
        setReport(await checkS3Backup(target, signal, (done, total) => setProgress(`${s.s3Checking} ${done} / ${total}`)))
      }, true)}>{s.s3Check}</button>
      {audit && feedback}
      {report && <>
        <p>{s.s3Checked} · {new Date(report.checkedAt).toLocaleString(locale)}</p>
        <dl>
          {(['total', 'synced', 'missing', 'stale', 'conflicts', 'onlyS3'] as const).map(key => {
            const value = report[key]
            const dates = Array.isArray(value) ? value : null
            const hasReasons = key === 'conflicts' && report.conflictReasons && dates && dates.length > 0
              && dates.some(date => report.conflictReasons?.[date])
            return <div key={key}>
              <dt>{s.s3Counts[key]}</dt>
              <dd>{dates ? dates.length : value}</dd>
              {hasReasons ? <dd className="s3-date-list">
                <ul className="s3-conflict-list">
                  {dates.map(date => {
                    const reason = report.conflictReasons?.[date]
                    const snapshot = report.conflictSnapshots?.[date]
                    const isConfirming = confirmDate === date
                    const hint = reason === 'duplicate_drive' || reason === 'invalid_drive_meta'
                      ? s.s3ConflictHints[reason]
                      : undefined
                    return <li key={date}>
                      <div className="s3-conflict-row">
                        <strong>{date}</strong>
                        {reason && <> — {s.s3ConflictReasons[reason]}</>}
                      </div>
                      {hint && <p className="s3-conflict-hint">{hint}</p>}
                      {snapshot && !isConfirming && <div className="s3-tools">
                        <button type="button" className={secondary} disabled={disabled}
                          onClick={() => setConfirmDate(date)}>{s.s3ReplaceS3}</button>
                      </div>}
                      {snapshot && isConfirming && <div className="s3-conflict-confirm" role="alert">
                        <p className="s3-replace-warning">
                          {snapshot.reason === 's3_newer' ? s.s3ReplaceS3NewerWarn : s.s3ReplaceS3Warn}
                        </p>
                        <div className="s3-tools">
                          <button type="button" className="settings-action-btn" disabled={disabled}
                            onClick={() => void run(async signal => {
                              await replaceS3Conflict(report, date, signal)
                              setConfirmDate(undefined)
                              const next = await checkS3Backup(target, signal, (done, total) => setProgress(`${s.s3Checking} ${done} / ${total}`))
                              setReport(next)
                              setMessage(s.s3ConflictReplaced(date))
                            }, true)}>{s.s3ReplaceS3Confirm}</button>
                          <button type="button" className={secondary} disabled={disabled}
                            onClick={() => setConfirmDate(undefined)}>{t.common.cancel}</button>
                        </div>
                      </div>}
                    </li>
                  })}
                </ul>
              </dd> : dates && dates.length > 0 && <dd className="s3-date-list">{dates.join(' · ')}</dd>}
            </div>
          })}
        </dl>
        {report.conflicts.length > 0 && <p>{s.s3Review}</p>}
        {repairs > 0 && <button type="button" className="settings-action-btn" disabled={disabled}
          onClick={() => void run(async () => {
            await repairS3Backup(report)
            setReport(undefined)
            setConfirmDate(undefined)
            onRepair()
          }, true)}>{s.s3Repair(repairs)}</button>}
      </>}
    </div>
    <div className="settings-s3-group-title">{s.s3GroupRestore}</div>
    <div className="s3-maintenance">
      <p>{s.s3RestoreHelp}</p>
      <div className="s3-tools">
        <button type="button" className={secondary} disabled={disabled} onClick={() => browse(false)}>{s.s3Latest}</button>
        <button type="button" className={secondary} disabled={disabled} onClick={() => browse(true)}>{s.s3History}</button>
      </div>
      {history && (history.days.length === 0 ? <p>{s.s3HistoryEmpty}</p> : <>
        {history.days.some(item => !item.existing) && <p>{s.s3BulkHelp}</p>}
        <div className="s3-day-list">
          {history.days.map(item => <div key={item.date} className="settings-s3-restore-row">
            {!item.existing && <input type="checkbox" aria-label={`${s.s3Select} ${item.date}`} disabled={disabled}
              checked={selected.includes(item.date)} onChange={event => {
                setSelected(event.target.checked ? [...selected, item.date] : selected.filter(d => d !== item.date))
              }} />}
            <button type="button" aria-pressed={day === item} disabled={disabled} onClick={() => {
              setPreview(undefined)
              setDay(item)
              setIndex(0)
              setMessage('')
              setErrors([])
            }}>{item.date} {item.deleted && <small>{s.s3Deleted}</small>} {item.versions.length > 0 && <span>× {item.versions.length}</span>}</button>
          </div>)}
        </div>
        {selected.length > 0 && <button type="button" className={secondary} disabled={disabled}
          onClick={() => restore(history.days.filter(item => selected.includes(item.date) && !item.existing))}>{s.s3Bulk(selected.length)}</button>}
        {day && <>
          <strong>{day.date}</strong>
          {day.versions.length > 0 && <select aria-label={day.date} value={index} disabled={disabled} onChange={event => {
            setIndex(Number(event.target.value))
            setPreview(undefined)
          }}>
            {day.versions.map((version, i) => <option key={version.versionId} value={i}>
              {new Date(version.modified).toLocaleString(locale)} · #{day.versions.length - i}
            </option>)}
          </select>}
          <button type="button" className={secondary} disabled={disabled} onClick={() => void run(async () => {
            setPreview(undefined)
            setPreview(await previewS3Version(history.scope, day, day.versions[index]))
          })}>{s.s3Preview}</button>
          {preview && <>
            <pre dir="auto">{preview.content}</pre>
            {preview.base && <p className="s3-replace-warning">{s.s3ReplaceWarning}</p>}
            <div className="s3-tools">
              <button type="button" className="settings-action-btn" disabled={disabled}
                onClick={() => restore([day], preview)}>{preview.base ? s.s3Replace : s.s3Restore}</button>
              <button type="button" className={secondary} disabled={disabled} onClick={() => setPreview(undefined)}>{t.common.cancel}</button>
            </div>
          </>}
        </>}
      </>)}
      {!audit && feedback}
    </div>
  </>
}
