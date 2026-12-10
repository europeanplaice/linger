import { useId, useState } from 'react'
import { useI18n } from '../i18n'
import { authFeedbackCode } from '../lib/authFeedback'
import { verifyDeviceUnlock } from '../api/passkeys'
import { enableTabSession } from '../lib/tabSession'
import type { RememberDays } from '../lib/tabSession'
import { RememberDeviceChoice } from './RememberDeviceChoice'

export function RememberDevicePrompt({ onClose, retryDays, initialDays, onSaved }: { onClose: () => void; retryDays?: 1 | 7; initialDays?: 1 | 7; onSaved?: () => void }) {
  const { t } = useI18n()
  const [days, setDays] = useState<RememberDays>(retryDays ?? initialDays ?? 0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<'save' | 'cancelled' | null>(retryDays ? 'save' : null)
  const titleId = useId()
  const save = async () => {
    if (saving || !days) return
    setSaving(true)
    setSaveError(null)
    try {
      await enableTabSession(days, verifyDeviceUnlock)
      onSaved?.()
      onClose()
    } catch (cause) {
      setSaveError(authFeedbackCode(cause) === 'cancelled' ? 'cancelled' : 'save')
    } finally {
      setSaving(false)
    }
  }
  return <aside className="passkey-remember-prompt" aria-labelledby={titleId}>
    <h2 id={titleId}>{t.login.passkeyRememberPrompt}</h2>
    <RememberDeviceChoice value={days} onChange={setDays} disabled={saving} />
    {saveError && <p className={`notice ${saveError === 'cancelled' ? 'notice-warning' : 'notice-error'}`} role="alert">{saveError === 'cancelled' ? t.login.passkeyRememberCancelled : t.login.passkeyRememberSaveError}</p>}
    <div className="passkey-gate-actions">
      <button className="settings-copy-btn settings-copy-btn--primary" type="button" disabled={saving || !days} onClick={() => { void save() }}>
        {saving ? t.common.savingEllipsis : t.login.passkeyRememberConfirm}
      </button>
      <button className="btn-use-another-account" type="button" disabled={saving} onClick={onClose}>{t.common.close}</button>
    </div>
  </aside>
}
