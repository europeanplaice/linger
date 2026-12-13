import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { Turnstile } from '../../src/components/Turnstile'
import { I18nProvider } from '../../src/i18n'

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllEnvs() })

it('checks the frame origin, window and request, disposes on success and renews idle tokens', () => {
  vi.useFakeTimers()
  const origin = 'https://verify.example.org'
  vi.stubEnv('VITE_TURNSTILE_FRAME_ORIGIN', origin)
  const onToken = vi.fn()
  const { container } = render(<I18nProvider initialLanguage="en">
    <Turnstile action="login" language="en" resetKey={0} onToken={onToken} />
  </I18nProvider>)
  const frame = container.querySelector('iframe')!
  expect(frame.src).toMatch(/^https:\/\/verify\.example\.org\/verify-human#/)
  const request = new URLSearchParams(new URL(frame.src).hash.slice(1)).get('request')
  const reply = (id = request, host = origin, source = frame.contentWindow, token = 'valid') =>
    window.dispatchEvent(new MessageEvent('message', { source, origin: host, data: { request: id, event: 'token', token } }))
  reply('other')
  reply(request, 'https://other.example.org')
  reply(request, origin, window)
  reply(request, origin, frame.contentWindow, 'x'.repeat(2049))
  expect(onToken).not.toHaveBeenCalled()
  act(() => { reply() })
  expect(onToken).toHaveBeenCalledWith('valid')
  expect(container.querySelector('iframe')).toBeNull()
  act(() => { vi.advanceTimersByTime(240_000) })
  expect(onToken).toHaveBeenLastCalledWith('')
  expect(container.querySelector('iframe')?.src).not.toBe(frame.src)
})

it('cancels idle token renewal when paused during passkey authentication', () => {
  vi.useFakeTimers()
  const origin = 'https://verify.example.org'
  vi.stubEnv('VITE_TURNSTILE_FRAME_ORIGIN', origin)
  const onToken = vi.fn()
  const { container, rerender } = render(<I18nProvider initialLanguage="en">
    <Turnstile action="login" language="en" resetKey={0} onToken={onToken} paused={false} />
  </I18nProvider>)
  const frame = container.querySelector('iframe')!
  const request = new URLSearchParams(new URL(frame.src).hash.slice(1)).get('request')
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow, origin, data: { request, event: 'token', token: 'valid' },
    }))
  })
  expect(onToken).toHaveBeenCalledWith('valid')
  expect(container.querySelector('iframe')).toBeNull()

  rerender(<I18nProvider initialLanguage="en">
    <Turnstile action="login" language="en" resetKey={0} onToken={onToken} paused={true} />
  </I18nProvider>)
  act(() => { vi.advanceTimersByTime(240_000) })
  expect(container.querySelector('iframe')).toBeNull()
  expect(onToken).toHaveBeenCalledTimes(1)
})
