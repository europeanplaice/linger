// A deployment can dedicate a separate HTTPS origin to the widget. Use only
// canonical origins when composing CSP or selecting the Siteverify hostname.
export function verificationOrigin(value?: string): string | undefined {
  if (!value) return undefined
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.origin !== value || !/^[a-z0-9.-]+$/.test(url.hostname)) {
    throw new Error('Expected an HTTPS origin for Turnstile')
  }
  return url.origin
}
