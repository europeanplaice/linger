import { useEffect, useRef, useState } from 'react'
import { verificationOrigin } from '../utils/verificationOrigin'
import { useI18n } from '../i18n'
import { useLatestRef } from '../hooks/useEvent'

const DEFAULT_TURNSTILE_SITE_KEY = '0x4AAAAAAGBh2FPKQPWYBSp1'
const TURNSTILE_SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim() || DEFAULT_TURNSTILE_SITE_KEY

export function Turnstile({ action, onToken, onFailure, resetKey, language, paused = false }: { action: 'login' | 'register'; onToken: (token: string) => void; onFailure?: () => void; resetKey: number; language: string; paused?: boolean }) {
  const { t } = useI18n()
  const element = useRef<HTMLDivElement>(null)
  const callback = useLatestRef(onToken)
  const failure = useLatestRef(onFailure)
  const pausedRef = useLatestRef(paused)
  const renewTimerRef = useRef<number | null>(null)
  const [renew, setRenew] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (paused && renewTimerRef.current !== null) {
      window.clearTimeout(renewTimerRef.current)
      renewTimerRef.current = null
    }
  }, [paused])
  useEffect(() => {
    const container = element.current
    if (!container) return
    const request = crypto.randomUUID()
    const frame = document.createElement('iframe')
    frame.title = 'Cloudflare Turnstile'
    const origin = verificationOrigin(import.meta.env.VITE_TURNSTILE_FRAME_ORIGIN) ?? location.origin
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin')
    frame.referrerPolicy = 'no-referrer'
    frame.src = origin + '/verify-human#' + new URLSearchParams({ request, action, language, sitekey: TURNSTILE_SITE_KEY })
    const fail = () => {
      callback.current('')
      failure.current?.()
      setFailed(true)
    }
    const timer = window.setTimeout(fail, 20_000)
    const receive = (message: MessageEvent) => {
      if (!frame.contentWindow || message.source !== frame.contentWindow || message.origin !== origin) return
      const data = message.data
      if (!data || data.request !== request) return
      if (data.event === 'ready') window.clearTimeout(timer)
      if (data.event === 'error') {
        window.clearTimeout(timer)
        fail()
      }
      if (data.event === 'expired') callback.current('')
      if (data.event === 'token' && typeof data.token === 'string' && data.token.length > 0 && data.token.length <= 2048) {
        window.clearTimeout(timer)
        // Dispose of all vendor code before the passkey can unlock the vault.
        frame.remove()
        window.removeEventListener('message', receive)
        // Refresh before the five-minute token lifetime if sign-in is idle.
        if (!pausedRef.current) {
          renewTimerRef.current = window.setTimeout(() => {
            renewTimerRef.current = null
            setRenew(n => n + 1)
          }, 240_000)
        }
        setFailed(false)
        callback.current(data.token)
      }
    }
    window.addEventListener('message', receive)
    container.appendChild(frame)
    return () => {
      window.clearTimeout(timer)
      if (renewTimerRef.current !== null) {
        window.clearTimeout(renewTimerRef.current)
        renewTimerRef.current = null
      }
      window.removeEventListener('message', receive)
      frame.remove()
      callback.current('')
    }
  }, [action, language, resetKey, renew, callback, failure, pausedRef])
  return <><div ref={element} />{failed && <p className="notice notice-error" role="alert">{t.login.turnstileLoadError}</p>}</>
}
