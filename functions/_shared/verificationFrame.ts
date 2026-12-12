// Turnstile's nested frame requires a real origin for its messaging checks.
// Only public widget options arrive in the fragment. The app verifies the
// token with Siteverify and never loads the vendor script itself.
export function verificationFrame(parentOrigin?: string): Response {
  const nonce = crypto.randomUUID().replaceAll('-', '')
  const host = 'https://challenges.cloudflare.com'
  const policy = [
    "default-src 'none'", 'sandbox allow-scripts allow-same-origin', `frame-ancestors ${parentOrigin ?? "'self'"}`,
    "base-uri 'none'", "form-action 'none'",
    `script-src 'nonce-${nonce}' ${host}`, `frame-src ${host}`, `connect-src ${host}`,
    `style-src 'nonce-${nonce}'`,
  ].join('; ')
  return new Response(`<!doctype html>
<html><head><meta charset="utf-8"><title>Turnstile</title>
<style nonce="${nonce}">body { margin: 0; overflow: hidden; }</style></head>
<body><div id="widget"></div>
<script nonce="${nonce}">
if (parent !== window) {
  const params = new URLSearchParams(location.hash.slice(1))
  const request = params.get('request')
  const send = (event, token) => parent.postMessage({ request, event, token }, ${parentOrigin ? JSON.stringify(parentOrigin) : 'location.origin'})
  const render = () => {
    try {
      window.turnstile.render(document.getElementById('widget'), {
        sitekey: params.get('sitekey'),
        action: params.get('action'),
        language: params.get('language'),
        callback: token => send('token', token),
        'expired-callback': () => send('expired'),
        'error-callback': () => send('error')
      })
      send('ready')
    } catch { send('error') }
  }
  if (window.turnstile) render()
  else {
    const script = document.createElement('script')
    script.src = '${host}/turnstile/v0/api.js?render=explicit'
    script.onload = render
    script.onerror = () => send('error')
    document.head.appendChild(script)
  }
}
</script></body></html>`, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': policy,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      ...(!parentOrigin && { 'X-Frame-Options': 'SAMEORIGIN' }),
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), publickey-credentials-get=(), publickey-credentials-create=()',
    },
  })
}
