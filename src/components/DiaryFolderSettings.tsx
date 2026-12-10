import { useEffect, useId, useRef, useState } from 'react'
import { listDiaryFolders, inspectDiaryFolder, selectDiaryFolder, DiaryFolderError, type DiaryFolderCandidate, type DiaryFolderInspection } from '../api/diaryFolders'
import { TokenExpiredError } from '../api/driveEntries'
import { useI18n } from '../i18n'
import { accountRequest } from '../lib/accountSession'

interface DiaryFolderSettingsProps {
  disabled?: boolean
  beforeSelect?: () => boolean | Promise<boolean>
  onSelected?: () => void | Promise<void>
}

export function DiaryFolderSettings({ disabled = false, beforeSelect, onSelected }: DiaryFolderSettingsProps) {
  const { t, locale } = useI18n()
  const copy = t.diaryFolder
  const selectId = useId()
  const [folders, setFolders] = useState<DiaryFolderCandidate[]>([])
  const [selectedFolderId, setSelectedFolderId] = useState('')
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null)
  const [inspection, setInspection] = useState<DiaryFolderInspection | null>(null)
  const [checking, setChecking] = useState(false)
  const [allowEmpty, setAllowEmpty] = useState(false)
  const [allowSharing, setAllowSharing] = useState(false)
  const [inspectionRevision, setInspectionRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const mounted = useRef(false)
  const refreshAbort = useRef<AbortController | null>(null)
  const selectAbort = useRef<AbortController | null>(null)

  const errorMessage = (error: unknown, fallback: string) => {
    if (error instanceof TokenExpiredError) return copy.expired
    if (!(error instanceof DiaryFolderError)) return fallback
    switch (error.code) {
      case 'busy': return copy.busy
      case 'read_only': return copy.readOnly
      case 'permission_denied': return copy.permission
      case 'unavailable': return copy.unavailable
      case 'rate_limited': return copy.rateLimited
      case 'empty_folder': return copy.emptyChanged
      case 'sharing_confirmation': return copy.sharingChanged
      default: return fallback
    }
  }

  const refresh = async () => {
    refreshAbort.current?.abort()
    const controller = new AbortController()
    refreshAbort.current = controller
    setLoading(true)
    setSelectedFolderId('')
    setInspection(null)
    setError(null)
    setStatus(null)
    try {
      const result = await listDiaryFolders(controller.signal)
      if (!mounted.current || controller.signal.aborted) return
      setFolders(result.folders)
      setCurrentFolderId(result.selectedFolderId)
      setSelectedFolderId(result.selectedFolderId && result.folders.some(folder => folder.id === result.selectedFolderId)
        ? result.selectedFolderId
        : '')
    } catch (error) {
      if (mounted.current && !controller.signal.aborted) setError(errorMessage(error, copy.loadError))
    } finally {
      if (mounted.current && !controller.signal.aborted) setLoading(false)
    }
  }

  useEffect(() => {
    mounted.current = true
    void refresh()
    return () => {
      mounted.current = false
      refreshAbort.current?.abort()
      selectAbort.current?.abort()
    }
  }, []) // initial fetch only

  useEffect(() => {
    const controller = new AbortController()
    setInspection(null)
    setAllowEmpty(false)
    setAllowSharing(false)
    setChecking(Boolean(selectedFolderId))
    if (selectedFolderId) {
      void inspectDiaryFolder(selectedFolderId, controller.signal).then(result => {
        if (!controller.signal.aborted) setInspection(result)
      }).catch(error => {
        if (!controller.signal.aborted) setError(errorMessage(error, copy.inspectError))
      }).finally(() => {
        if (!controller.signal.aborted) setChecking(false)
      })
    }
    return () => controller.abort()
  }, [selectedFolderId, inspectionRevision])

  const candidate = inspection?.id === selectedFolderId ? inspection : null
  const sharing = candidate?.sharing ?? 'unknown'
  const sharingNeedsConfirmation = sharing !== 'private'
  const canSelect = !disabled && !saving && !loading && !checking && candidate?.canAddChildren
    && (candidate.entryCount > 0 || allowEmpty) && (!sharingNeedsConfirmation || allowSharing)
    && selectedFolderId !== currentFolderId

  const chooseFolder = async () => {
    if (!selectedFolderId || !canSelect) return
    const account = accountRequest()
    selectAbort.current?.abort()
    const controller = new AbortController()
    selectAbort.current = controller
    setError(null)
    setStatus(null)
    setSaving(true)
    try {
      if (beforeSelect && !(await beforeSelect())) {
        if (mounted.current) setError(copy.blocked)
        return
      }
      if (!mounted.current || controller.signal.aborted) return
      // Keep the same account across the safety check and selection request.
      account.assertCurrent()
      const result = await selectDiaryFolder(selectedFolderId, controller.signal, allowEmpty, sharing !== 'private' ? sharing : undefined)
      if (!mounted.current || controller.signal.aborted) return
      setCurrentFolderId(result.selectedFolderId)
      setStatus(copy.success)
      await onSelected?.()
    } catch (error) {
      if (mounted.current && !controller.signal.aborted) {
        setError(errorMessage(error, copy.selectError))
        if (error instanceof DiaryFolderError && error.code === 'sharing_confirmation') setInspectionRevision(revision => revision + 1)
      }
    } finally {
      if (mounted.current && !controller.signal.aborted) setSaving(false)
    }
  }

  return <section className="settings-section" aria-labelledby="diary-folder-settings-title">
    <h4 className="settings-section-title" id="diary-folder-settings-title">{copy.title}</h4>
    <p className="settings-section-description" id={`${selectId}-impact`}>{copy.description}</p>
    {folders.length > 0 && <div className="settings-item settings-folder-choice">
      <div className="settings-item-copytext">
        <label className="settings-item-description" htmlFor={selectId}>{copy.label}</label>
        <select
          id={selectId}
          className="settings-text-input"
          aria-describedby={`${selectId}-impact ${selectId}-details`}
          value={selectedFolderId}
          disabled={disabled || loading || saving}
          onChange={event => { setSelectedFolderId(event.target.value); setStatus(null); setError(null) }}
        >
          <option value="" disabled>{copy.choose}</option>
          {folders.map(folder => <option key={folder.id} value={folder.id}>
            {folder.name} (…{folder.id.slice(-8)}){folder.id === currentFolderId ? ` · ${copy.current}` : ''}
          </option>)}
        </select>
      </div>

    </div>}
    <div id={`${selectId}-details`} aria-busy={checking}>
      {checking && <p className="settings-section-description">{copy.inspect}</p>}
      {selectedFolderId && <p className="settings-section-description">
        <a href={`https://drive.google.com/drive/folders/${encodeURIComponent(selectedFolderId)}`} target="_blank" rel="noopener noreferrer">{copy.open}</a>
      </p>}
      {candidate && <>
        <p className="settings-section-description">{copy.count}: {candidate.entryCount}
          {candidate.firstEntryDate && candidate.lastEntryDate && <><br />{copy.range}: {candidate.firstEntryDate} – {candidate.lastEntryDate}</>}
          {candidate.modifiedTime && !Number.isNaN(Date.parse(candidate.modifiedTime)) && <><br />{copy.modified}: {new Date(candidate.modifiedTime).toLocaleString(locale)}</>}
        </p>
        <p className="settings-section-description">{candidate.canAddChildren ? copy.writable : copy.readOnly}</p>
        {sharingNeedsConfirmation && <>
          <p className="settings-section-description" role="status">{sharing === 'shared' ? copy.shared : copy.sharingUnknown}</p>
          {candidate.canAddChildren && selectedFolderId !== currentFolderId && <label className="settings-folder-confirm">
            <input type="checkbox" checked={allowSharing} disabled={disabled || saving} onChange={event => setAllowSharing(event.target.checked)} />
            <span>{copy.allowSharing}</span>
          </label>}
        </>}
        {candidate.entryCount === 0 && <>
          <p className="settings-section-description">{copy.noEntries}</p>
          {candidate.canAddChildren && selectedFolderId !== currentFolderId && <label className="settings-folder-confirm">
            <input type="checkbox" checked={allowEmpty} disabled={disabled || saving} onChange={event => setAllowEmpty(event.target.checked)} />
            <span>{copy.allowEmpty}</span>
          </label>}
        </>}
      </>}
    </div>
    {loading && <p className="settings-section-description" role="status">{copy.loading}</p>}
    {!loading && folders.length === 0 && <p className="settings-section-description">{copy.empty}</p>}
    <div className="passkey-gate-actions">
      {folders.length > 0 && <button className="settings-copy-btn settings-copy-btn--primary" type="button" disabled={!canSelect} onClick={() => void chooseFolder()}>
        {saving ? copy.selecting : copy.select}
      </button>}
      <button className="settings-copy-btn" type="button" disabled={disabled || loading || saving} onClick={() => void refresh()}>{copy.refresh}</button>
    </div>
    {error && <p className="settings-folder-error notice notice-error" role="alert">{error}</p>}
    {status && <p className="settings-section-description" role="status">{status}</p>}
  </section>
}
