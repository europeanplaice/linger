import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { readDeviceSession } from '../lib/tabSession'
import type { DeviceSessionStatus } from '../lib/tabSession'
import { subscribeVaultHandoff } from '../lib/vaultHandoff'
import { formatDeviceUnlockRemaining } from './RememberDeviceChoice'
import { RememberDevicePrompt } from './RememberDevicePrompt'

const HOUR_MS = 60 * 60 * 1000
const REFRESH_INTERVAL_MS = 15 * 60 * 1000
const DISMISSED_KEY = 'linger_device_unlock_notice_dismissed'

// A 1-day window would otherwise warn the moment it is enabled, so the lead
// time scales with the window the user chose.
function warnThreshold(status: DeviceSessionStatus): number {
  return status.days === 1 ? 4 * HOUR_MS : 24 * HOUR_MS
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
  const [scopedStatus, setScopedStatus] = useState<{ userId: string; session: DeviceSessionStatus | null } | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [dismissed, setDismissed] = useState(readDismissed)
  const [renewing, setRenewing] = useState(false)
  const requestRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const sync = useCallback(() => {
    const requestId = ++requestRef.current
    if (!userId) return
    void readDeviceSession(userId).then(session => {
      if (!mountedRef.current || requestRef.current !== requestId) return
      setNow(Date.now())
      setScopedStatus({ userId, session })
    })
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

  const status = userId && scopedStatus?.userId === userId ? scopedStatus.session : null
  const activeStatus = status && !status.revocationPending && dismissed !== status.expiresAt ? status : null

  useEffect(() => {
    if (!activeStatus) return
    const remaining = activeStatus.expiresAt - now
    if (remaining <= 0) {
      const timer = setTimeout(sync, 0)
      return () => clearTimeout(timer)
    }
    const threshold = warnThreshold(activeStatus)
    const delay = remaining > threshold ? remaining - threshold : Math.min(remaining, REFRESH_INTERVAL_MS)
    const timer = setTimeout(() => {
      setNow(Date.now())
      sync()
    }, delay)
    return () => clearTimeout(timer)
  }, [activeStatus, now, sync])

  if (!userId) return null

  if (renewing) {
    return <RememberDevicePrompt initialDays={activeStatus?.days ?? 7} onSaved={() => {
      writeDismissed(null)
      setDismissed(null)
      sync()
    }} onClose={() => {
      setRenewing(false)
      sync()
    }} />
  }

  if (!activeStatus) return null
  const remainingMs = activeStatus.expiresAt - now
  if (remainingMs <= 0 || remainingMs > warnThreshold(activeStatus)) return null
  const remaining = formatDeviceUnlockRemaining(activeStatus.expiresAt, t.login, now)
  if (!remaining) return null

  return <aside className="device-unlock-notice">
    <p role="status">{t.login.passkeyRememberEnding(remaining)}</p>
    <div className="device-unlock-notice-actions">
      <button className="settings-copy-btn settings-copy-btn--primary" type="button" onClick={() => setRenewing(true)}>{t.login.passkeyRememberRenew}</button>
      <button className="btn-use-another-account" type="button" onClick={() => {
        writeDismissed(activeStatus.expiresAt)
        setDismissed(activeStatus.expiresAt)
      }}>{t.common.close}</button>
    </div>
  </aside>
}
