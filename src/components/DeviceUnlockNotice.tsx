import { useCallback, useEffect, useState } from 'react'
import { useI18n } from '../i18n'
import { readDeviceSession } from '../lib/tabSession'
import type { DeviceSessionStatus } from '../lib/tabSession'
import { subscribeVaultHandoff } from '../lib/vaultHandoff'
import { RememberDevicePrompt } from './RememberDevicePrompt'

const HOUR_MS = 60 * 60 * 1000
const DISMISSED_KEY = 'linger_device_unlock_notice_dismissed'

// A 1-day window would otherwise warn the moment it is enabled, so the lead
// time scales with the window the user chose.
function warnThreshold(status: DeviceSessionStatus): number {
  return status.days === 1 ? 4 * HOUR_MS : 24 * HOUR_MS
}

function remainingLabel(status: DeviceSessionStatus, t: ReturnType<typeof useI18n>['t']): string {
  const hours = Math.max(1, Math.round((status.expiresAt - Date.now()) / HOUR_MS))
  return hours < 24 ? t.login.passkeyRememberRemainingHours(hours) : t.login.passkeyRememberRemainingDays(Math.round(hours / 24))
}

function readDismissed(): number | null {
  try {
    const value = Number(sessionStorage.getItem(DISMISSED_KEY))
    return Number.isSafeInteger(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

function writeDismissed(value: number | null) {
  try {
    if (value === null) sessionStorage.removeItem(DISMISSED_KEY)
    else sessionStorage.setItem(DISMISSED_KEY, String(value))
  } catch {
    // Dismissal is best-effort; the notice simply reappears.
  }
}

export function DeviceUnlockNotice({ userId }: { userId: string | null }) {
  const { t } = useI18n()
  const [status, setStatus] = useState<DeviceSessionStatus | null>(null)
  const [dismissed, setDismissed] = useState(readDismissed)
  const [renewing, setRenewing] = useState(false)

  const sync = useCallback(() => {
    if (!userId) {
      setStatus(null)
      return
    }
    void readDeviceSession(userId).then(session => setStatus(session))
  }, [userId])

  useEffect(() => {
    sync()
    window.addEventListener('focus', sync)
    const unsubscribe = subscribeVaultHandoff({ onDeviceSessionChanged: sync })
    return () => {
      window.removeEventListener('focus', sync)
      unsubscribe()
    }
  }, [sync])

  if (!status || status.revocationPending || dismissed === status.expiresAt) return null
  if (status.expiresAt - Date.now() > warnThreshold(status)) return null

  return <aside className="device-unlock-notice" role="status">
    <p>{t.login.passkeyRememberEnding(remainingLabel(status, t))}</p>
    {!renewing && <div className="device-unlock-notice-actions">
      <button className="settings-copy-btn" type="button" onClick={() => setRenewing(true)}>{t.login.passkeyRememberRenew}</button>
      <button className="btn-use-another-account" type="button" onClick={() => {
        writeDismissed(status.expiresAt)
        setDismissed(status.expiresAt)
      }}>{t.common.close}</button>
    </div>}
    {renewing && <RememberDevicePrompt retryDays={status.days ?? 7} onSaved={() => {
      writeDismissed(null)
      setDismissed(null)
      sync()
    }} onClose={() => {
      setRenewing(false)
      sync()
    }} />}
  </aside>
}
