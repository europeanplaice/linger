import { useCallback, useEffect, useRef, useState } from 'react'
import { KeyRound, Plus } from 'lucide-react'
import { deletePasskey, listPasskeys, renamePasskey, revokeOtherSessions } from '../api/passkeys'
import { retirePreviousAccounts } from '../api/auth'
import type { PasskeyCredentialSummary } from '../api/passkeys'
import { useI18n } from '../i18n'
import { authFeedback } from '../lib/authFeedback'
import type { PasskeyPhase } from '../lib/authFeedback'
import { forgetDeviceSession, readDeviceSession } from '../lib/tabSession'
import type { DeviceSessionStatus } from '../lib/tabSession'
import { handoffEnabled, setHandoffEnabled, subscribeVaultHandoff } from '../lib/vaultHandoff'
import { formatDeviceUnlockRemaining } from './RememberDeviceChoice'
import { RememberDevicePrompt } from './RememberDevicePrompt'

export function PasskeySettings({ userId, busy, error, onAdd, phase, refreshSignal = 0, connectedSessionsCount = null }: { userId: string | null; busy: boolean; error: string | null; onAdd: () => Promise<void>; phase?: PasskeyPhase | null; refreshSignal?: number; connectedSessionsCount?: number | null }) {
  const { t, locale } = useI18n()
  const [credentials, setCredentials] = useState<PasskeyCredentialSummary[]>([])
  const [currentCredentialId, setCurrentCredentialId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [selected, setSelected] = useState<PasskeyCredentialSummary | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deviceSession, setDeviceSession] = useState<DeviceSessionStatus | null>(null)
  const [shareTabs, setShareTabs] = useState(handoffEnabled)
  const [shareTabsError, setShareTabsError] = useState(false)
  const [forgetError, setForgetError] = useState(false)
  const [choosingSignIn, setChoosingSignIn] = useState(false)
  const [forgetting, setForgetting] = useState(false)
  const [renaming, setRenaming] = useState<PasskeyCredentialSummary | null>(null)
  const [name, setName] = useState('')
  const [savingName, setSavingName] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false)
  const [recovering, setRecovering] = useState(false)
  const [recoveryResult, setRecoveryResult] = useState<number | null>(null)
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const [revokingOthers, setRevokingOthers] = useState(false)
  const [revokeOthersError, setRevokeOthersError] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const renameDialog = useRef<HTMLDialogElement>(null)
  const signInChoiceButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!userId) return
    let cancelled = false
    const syncHandoff = () => setShareTabs(handoffEnabled())
    window.addEventListener('storage', syncHandoff)
    let request = 0
    const sync = () => {
      const latest = ++request
      void readDeviceSession(userId).then(session => {
        if (!cancelled && request === latest) setDeviceSession(session)
      })
    }
    sync()
    const timer = deviceSession ? setTimeout(sync, Math.max(0, deviceSession.expiresAt - Date.now())) : undefined
    window.addEventListener('focus', sync)
    const unsubscribe = subscribeVaultHandoff({ onDeviceSessionChanged: sync })
    return () => {
      cancelled = true
      clearTimeout(timer)
      window.removeEventListener('focus', sync)
      window.removeEventListener('storage', syncHandoff)
      unsubscribe()
    }
  }, [userId, deviceSession?.expiresAt])

  const forget = async () => {
    if (!userId || !deviceSession || forgetting) return
    setForgetting(true)
    setStatus(null)
    setForgetError(false)
    try {
      const result = await forgetDeviceSession(userId, deviceSession.id)
      setDeviceSession(await readDeviceSession(userId))
      if (result === 'revoked') setStatus(t.login.passkeyForgotDevice)
    } catch {
      setForgetError(true)
    } finally {
      setForgetting(false)
    }
  }

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!userId) {
      setCredentials([])
      setCurrentCredentialId(null)
      return
    }
    setLoading(true)
    setListError(null)
    try {
      const result = await listPasskeys(userId, signal)
      if (signal?.aborted) return
      setCredentials(result.credentials)
      setCurrentCredentialId(result.currentCredentialId)
    } catch (cause) {
      if (!signal?.aborted) setListError(authFeedback(cause, t.login))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [userId, t.login])

  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [refresh, refreshSignal])

  const lockOtherDevices = async () => {
    if (!userId || revokingOthers) return
    setRevokingOthers(true)
    setStatus(null)
    setRevokeOthersError(false)
    try {
      const result = await revokeOtherSessions(userId)
      setStatus(t.login.passkeyRevokedOthers(result.revoked))
    } catch {
      setRevokeOthersError(true)
    } finally {
      setRevokingOthers(false)
    }
  }

  useEffect(() => {
    if (selected) dialog.current?.showModal()
  }, [selected])

  useEffect(() => {
    if (renaming) renameDialog.current?.showModal()
  }, [renaming])

  const saveName = async () => {
    if (!userId || !renaming || !name.trim() || savingName) return
    setSavingName(true)
    setRenameError(null)
    setStatus(null)
    try {
      await renamePasskey(userId, renaming.credentialId, name.trim())
      renameDialog.current?.close()
      setRenaming(null)
      setStatus(t.login.passkeyRenamed)
      await refresh()
    } catch (cause) { setRenameError(authFeedback(cause, t.login)) }
    finally { setSavingName(false) }
  }

  const add = async () => {
    setStatus(null)
    await onAdd()
    await refresh()
  }

  const retirePrevious = async () => {
    if (!userId || !recoveryConfirmed || recovering) return
    setRecovering(true)
    setRecoveryResult(null)
    setRecoveryError(null)
    try {
      setRecoveryResult(await retirePreviousAccounts())
      setRecoveryConfirmed(false)
    } catch (cause) {
      setRecoveryError(authFeedback(cause, t.login))
    } finally { setRecovering(false) }
  }

  const confirmDelete = async () => {
    if (!userId || !selected) return
    setDeleting(true)
    setStatus(null)
    setListError(null)
    setDeleteError(null)
    try {
      await deletePasskey(userId, selected.credentialId)
      setStatus(t.login.passkeyDeleted)
      setSelected(null)
      dialog.current?.close()
      await refresh()
    } catch (cause) {
      setDeleteError(authFeedback(cause, t.login))
    } finally {
      setDeleting(false)
    }
  }

  const formatDate = (value: number) => {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date)
  }

  return <section className="settings-section passkey-settings" aria-labelledby="passkey-settings-title">
    <h4 className="settings-section-title" id="passkey-settings-title">{t.login.passkeyTitle}</h4>
    <div className="passkey-settings-body">
    <div className="passkey-list-heading">
      <h5>{t.login.passkeySavedTitle}</h5>
      <button className="settings-copy-btn settings-copy-btn--primary passkey-add-btn" type="button" disabled={busy || !userId} onClick={() => { void add() }}>
        <Plus size={15} aria-hidden="true" />{busy ? (phase === 'create' ? t.login.passkeyCreating : phase === 'verify' ? t.login.passkeyVerifying : t.login.passkeyWorking) : t.login.passkeyAdd}
      </button>
    </div>
    {loading && <p role="status">{t.login.passkeyLoading}</p>}
    {listError && <p className="notice notice-error" role="alert">{listError}</p>}
    {!loading && !listError && credentials.length === 0 && <p>{t.login.passkeyEmpty}</p>}
    {!loading && !listError && credentials.length === 1 && <p>{t.login.passkeyBackupHint}</p>}
    {credentials.length > 0 && <ul className="passkey-credential-list" aria-label={t.login.passkeySavedTitle}>
      {credentials.map(credential => {
        const isCurrent = credential.credentialId === currentCredentialId
        const canDelete = !isCurrent && credentials.length > 1
        return <li key={credential.credentialId}>
          <span className="passkey-credential-icon"><KeyRound size={17} aria-hidden="true" /></span>
          <span className="passkey-credential-info">
            <span className="passkey-credential-name">{credential.name || `${t.login.passkeyShortId} ${credential.credentialId.slice(0, 8)}…`}</span>
            <span className="passkey-credential-date">{t.login.passkeyCreated}: {formatDate(credential.createdAt)}</span>
            <span className="passkey-credential-date">{credential.lastUsedAt ? `${t.login.passkeyLastUsed}: ${formatDate(credential.lastUsedAt)}` : t.login.passkeyNeverUsed}</span>
            {isCurrent && <span className="passkey-current">{t.login.passkeyCurrent}</span>}
          </span>
          <div className="passkey-credential-actions">
            <button className="passkey-remove-btn" type="button" disabled={busy || deleting || savingName} onClick={() => { setName(credential.name ?? ''); setRenameError(null); setRenaming(credential) }}>{t.login.passkeyRename}</button>
            {canDelete && <button className="passkey-remove-btn" type="button" disabled={busy || deleting || savingName} onClick={() => { setDeleteError(null); setSelected(credential) }}>{t.login.passkeyRemove}</button>}
          </div>
        </li>
      })}
    </ul>}
    <label className="settings-folder-confirm">
      <input type="checkbox" checked={shareTabs} onChange={event => {
        try {
          setHandoffEnabled(event.target.checked)
          setShareTabs(event.target.checked)
          setShareTabsError(false)
        } catch {
          setShareTabsError(true)
        }
      }} />
      {t.login.passkeyShareTabs}
    </label>
    {shareTabsError && <p className="notice notice-error" role="alert">{t.login.passkeyShareTabsError}</p>}
    {deviceSession && !deviceSession.revocationPending && (() => {
      const remaining = formatDeviceUnlockRemaining(deviceSession.expiresAt, t.login)
      return <p>{t.login.passkeyRememberUntil}: {new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(deviceSession.expiresAt)}{remaining ? ` · ${remaining}` : ''}</p>
    })()}
    <div className="passkey-device-actions">
      {deviceSession && <button className="passkey-device-btn" type="button" disabled={busy || forgetting || choosingSignIn} onClick={() => { void forget() }}>
        {deviceSession.revocationPending ? t.login.passkeyForgetRetry : t.login.passkeyForgetDevice}
      </button>}
      <button ref={signInChoiceButton} className="passkey-device-btn" type="button" disabled={busy || !userId || forgetting} aria-expanded={choosingSignIn} onClick={() => setChoosingSignIn(value => !value)}>{t.login.passkeyRememberPrompt}</button>
    </div>
    {(forgetError || deviceSession?.revocationPending) && <p className={`notice ${forgetError ? 'notice-error' : 'notice-warning'}`} role="alert">{forgetError ? t.login.passkeyForgetError : t.login.passkeyForgetPending}</p>}
    {choosingSignIn && <RememberDevicePrompt initialDays={deviceSession && !deviceSession.revocationPending ? (deviceSession.days ?? 7) : undefined} onSaved={() => {
      setForgetError(false)
      setStatus(t.login.passkeyRememberSaved)
    }} onClose={() => {
      setChoosingSignIn(false)
      if (userId) void readDeviceSession(userId).then(setDeviceSession)
      signInChoiceButton.current?.focus()
    }} />}
    {error && <p role={error === 'cancelled' ? 'status' : 'alert'}>{authFeedback(error, t.login)}</p>}
    {status && <p role="status">{status}</p>}
    {userId && <div className="passkey-sessions-control">
      {connectedSessionsCount !== null && <p role="status">{t.login.passkeyConnectedSessions(connectedSessionsCount)}</p>}
      <button className="passkey-device-btn" type="button" disabled={busy || revokingOthers} onClick={() => { void lockOtherDevices() }}>
        {revokingOthers ? t.login.passkeyRevokingOthers : t.login.passkeyRevokeOthers}
      </button>
      {revokeOthersError && <p className="notice notice-error" role="alert">{t.login.passkeyRevokeOthersError}</p>}
    </div>}
    {userId && <details className="passkey-recovery-settings" onToggle={event => { if (!event.currentTarget.open) setRecoveryConfirmed(false) }}>
      <summary>{t.login.passkeyRecoveryRetire}</summary>
      <p>{t.login.passkeyRecoveryRetireHelp}</p>
      <label className="settings-folder-confirm">
        <input type="checkbox" checked={recoveryConfirmed} disabled={recovering} onChange={event => setRecoveryConfirmed(event.target.checked)} />
        {t.login.passkeyRecoveryRetireConfirm}
      </label>
      <button className="settings-copy-btn settings-copy-btn--danger" type="button" disabled={busy || recovering || !recoveryConfirmed} onClick={() => { void retirePrevious() }}>
        {recovering ? t.login.passkeyRecoveryRetiring : t.login.passkeyRecoveryRetireAction}
      </button>
      {recoveryError && <p className="notice notice-error" role="alert">{recoveryError}</p>}
      {recoveryResult !== null && <p role="status">{recoveryResult > 0 ? t.login.passkeyRecoveryRetired : t.login.passkeyRecoveryNoMatches}</p>}
    </details>}
    </div>
    <dialog className="passkey-delete-dialog" ref={dialog} aria-labelledby="passkey-delete-title" onClose={() => setSelected(null)}>
      <h4 id="passkey-delete-title">{t.login.passkeyDeleteTitle}</h4>
      {selected && <p>{selected.name || `${t.login.passkeyShortId} ${selected.credentialId.slice(0, 8)}…`}</p>}
      <p>{t.login.passkeyDeleteWarning}</p>
      {deleteError && <p className="notice notice-error" role="alert">{deleteError}</p>}
      <div className="passkey-gate-actions">
        <button className="settings-copy-btn" type="button" autoFocus disabled={deleting} onClick={() => { dialog.current?.close(); setSelected(null) }}>{t.common.close}</button>
        <button className="settings-copy-btn settings-copy-btn--danger" type="button" disabled={deleting} onClick={() => { void confirmDelete() }}>{deleting ? t.login.passkeyWorking : t.login.passkeyDeleteConfirm}</button>
      </div>
    </dialog>
    <dialog className="passkey-delete-dialog" ref={renameDialog} aria-labelledby="passkey-rename-title" onClose={() => setRenaming(null)} onCancel={event => { if (savingName) event.preventDefault() }}>
      <form onSubmit={event => { event.preventDefault(); void saveName() }}>
        <h4 id="passkey-rename-title">{t.login.passkeyRename}</h4>
        <label className="passkey-name-label" htmlFor="passkey-name">{t.login.passkeyName}</label>
        <input id="passkey-name" name="passkey-name" autoComplete="off" maxLength={80} required disabled={savingName} value={name} aria-describedby="passkey-name-help" onChange={event => setName(event.target.value)} />
        <p id="passkey-name-help">{t.login.passkeyNameHelp}</p>
        {renameError && <p className="notice notice-error" role="alert">{renameError}</p>}
        <div className="passkey-gate-actions">
          <button className="settings-copy-btn" type="button" disabled={savingName} onClick={() => renameDialog.current?.close()}>{t.common.cancel}</button>
          <button className="settings-copy-btn settings-copy-btn--primary" type="submit" disabled={savingName || !name.trim()}>{savingName ? t.common.savingEllipsis : t.common.save}</button>
        </div>
      </form>
    </dialog>
  </section>
}
