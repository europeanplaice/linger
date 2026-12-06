import { useId, useState } from 'react'
import { useI18n } from '../i18n'
import type { RememberDays } from '../lib/tabSession'

const DURATION_OPTIONS: readonly (1 | 7)[] = [1, 7]
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const DEFAULT_DAYS: 1 | 7 = 7

export function formatDeviceUnlockRemaining(
  expiresAt: number,
  labels: {
    passkeyRememberRemainingHours: (hours: number) => string
    passkeyRememberRemainingDays: (days: number) => string
  },
  now = Date.now(),
): string | null {
  const remainingMs = expiresAt - now
  if (remainingMs <= 0) return null
  const hours = Math.max(1, Math.round(remainingMs / HOUR_MS))
  return hours < 24
    ? labels.passkeyRememberRemainingHours(hours)
    : labels.passkeyRememberRemainingDays(Math.round(hours / 24))
}

export function RememberDeviceChoice({ value, onChange, disabled = false }: { value: RememberDays; onChange: (days: RememberDays) => void; disabled?: boolean }) {
  const { t, locale } = useI18n()
  // A single timestamp keeps the computed deadline stable across re-renders.
  const [now, setNow] = useState(() => Date.now())
  const formatExpiry = (days: 1 | 7) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(now + days * DAY_MS)
  const durationId = useId()
  const helpId = useId()
  const radioName = useId()
  const enabled = value !== 0

  return (
    <div className="passkey-device-choice">
      <label className="passkey-remember">
        <input
          type="checkbox"
          checked={enabled}
          disabled={disabled}
          aria-describedby={enabled ? helpId : undefined}
          onChange={event => {
            if (event.target.checked) setNow(Date.now())
            onChange(event.target.checked ? DEFAULT_DAYS : 0)
          }}
        />
        <span>{t.login.passkeyRememberChoice}</span>
      </label>
      {enabled && (
        <div className="passkey-remember-details">
          <div className="passkey-duration-row">
            <span className="passkey-duration-label" id={durationId}>{t.login.passkeyRememberDuration}</span>
            <div className="passkey-duration-group" role="radiogroup" aria-labelledby={durationId}>
              {DURATION_OPTIONS.map(days => {
                const selected = value === days
                return (
                  <label key={days} className={`passkey-duration-option${selected ? ' is-selected' : ''}`}>
                    <input
                      type="radio"
                      name={radioName}
                      value={days}
                      checked={selected}
                      disabled={disabled}
                      onChange={() => onChange(days)}
                    />
                    <span>{days === 7 ? t.login.passkeyRememberSevenDays : t.login.passkeyRememberOneDay}</span>
                  </label>
                )
              })}
            </div>
          </div>
          <p className="passkey-remember-note" id={helpId}>{t.login.passkeyRememberShortNote}</p>
          <p className="passkey-remember-note passkey-remember-until">{t.login.passkeyRememberExpires(formatExpiry(value))}</p>
          <p className="passkey-remember-note">{t.login.passkeyRememberNoRenew}</p>
        </div>
      )}
    </div>
  )
}
