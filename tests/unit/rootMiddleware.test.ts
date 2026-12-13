import { onRequest as onVerifyHumanOther, onRequestGet } from '../../functions/verify-human'
import { describe, expect, it } from 'vitest'
import { onRequest } from '../../functions/_middleware'

const CSP =
  "default-src 'self'; script-src 'self' https://accounts.google.com 'sha256-abc'; style-src 'self' 'unsafe-inline'"

function makeContext(response: Response) {
  return {
    request: new Request('http://localhost/'),
    next: () => Promise.resolve(response),
  }
}

function scriptSrc(csp: string | null): string {
  const m = csp?.match(/script-src ([^;]*)/)
  return m ? m[1] : ''
}

function nonceOf(csp: string | null): string | null {
  const m = csp?.match(/'nonce-([^']+)'/)
  return m ? m[1] : null
}

function htmlResponse(extraInit?: ResponseInit) {
  return new Response('<html>hi</html>', {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CSP },
    ...extraInit,
  })
}

describe('root CSP nonce middleware', () => {
  it('appends a nonce to script-src on HTML responses', async () => {
    const res = await onRequest(makeContext(htmlResponse()) as never)
    const csp = res.headers.get('Content-Security-Policy')

    expect(nonceOf(csp)).toBeTruthy()
    // existing sources and hashes are preserved
    expect(scriptSrc(csp)).toContain("'self'")
    expect(scriptSrc(csp)).toContain('https://accounts.google.com')
    expect(scriptSrc(csp)).toContain("'sha256-abc'")
    // other directives are left intact
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("style-src 'self' 'unsafe-inline'")
  })

  it('uses a fresh, base64-looking nonce per request', async () => {
    const a = await onRequest(makeContext(htmlResponse()) as never)
    const b = await onRequest(makeContext(htmlResponse()) as never)

    const na = nonceOf(a.headers.get('Content-Security-Policy'))
    const nb = nonceOf(b.headers.get('Content-Security-Policy'))

    expect(na).toMatch(/^[A-Za-z0-9+/=]+$/)
    expect(na).not.toBe(nb)
  })

  it('passes through non-HTML responses unchanged', async () => {
    const json = new Response('{}', { headers: { 'Content-Type': 'application/json' } })
    const res = await onRequest(makeContext(json) as never)

    expect(res.headers.get('Content-Security-Policy')).toBeNull()
    expect(res.headers.get('Content-Type')).toBe('application/json')
  })

  it('leaves an HTML response without a CSP untouched', async () => {
    const html = new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } })
    const res = await onRequest(makeContext(html) as never)

    expect(res.headers.get('Content-Security-Policy')).toBeNull()
  })

  it('preserves status, statusText and body', async () => {
    const res = await onRequest(
      makeContext(htmlResponse({ status: 201, statusText: 'Created' })) as never,
    )

    expect(res.status).toBe(201)
    expect(res.statusText).toBe('Created')
    expect(await res.text()).toBe('<html>hi</html>')
  })

  it('leaves HTML responses that already define a script-src nonce untouched', async () => {
    const existingCsp = "default-src 'none'; script-src 'nonce-existing'; base-uri 'none'; frame-ancestors 'none'"
    const html = new Response('<html><script nonce="existing"></script></html>', {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': existingCsp },
    })
    const res = await onRequest(makeContext(html) as never)

    expect(res.headers.get('Content-Security-Policy')).toBe(existingCsp)
  })
})

it('restricts regional AWS connections to STS and bucket endpoints', async () => {
  const response = htmlResponse({ headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': CSP + "; connect-src 'self'" } })
  const res = await onRequest(makeContext(response) as never)
  const policy = res.headers.get('Content-Security-Policy')
  expect(policy).toContain('https://sts.ap-northeast-1.amazonaws.com')
  expect(policy).toContain('https://*.s3.ap-northeast-1.amazonaws.com')
  expect(policy).not.toContain('https://*.amazonaws.com')
  expect(scriptSrc(policy)).not.toContain('amazonaws')
})

it.each([undefined, 'https://verify.example.org'])('separates frame and application policies (origin %s)', async frame => {
  const app = 'https://diary.example.org'
  const env = { SESSION_DOMAIN: app, VITE_TURNSTILE_FRAME_ORIGIN: frame }
  const request = new Request((frame ?? app) + '/verify-human')
  const widget = await onRequestGet({ env, request } as never)
  const policy = widget.headers.get('Content-Security-Policy')
  expect(scriptSrc(policy)).toContain('https://challenges.cloudflare.com')
  expect(policy).toContain("default-src 'none'")
  expect(policy).toContain('frame-ancestors ' + (frame ? app : "'self'"))
  expect(policy).not.toMatch(/amazonaws|googleapis|cloudflareinsights/)
  expect(widget.headers.get('Cache-Control')).toBe('no-store')
  expect(await widget.text()).toContain('nonce="' + nonceOf(policy) + '"')
  const next = async () => htmlResponse({ headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "script-src 'self'; frame-src 'self'" } })
  const response = await onRequest({ request: new Request(app), env, next } as never)
  expect(response.headers.get('Content-Security-Policy')).toContain('frame-src ' + (frame ?? app) + '/verify-human')
  const head = await onVerifyHumanOther({ env, request: new Request((frame ?? app) + '/verify-human', { method: 'HEAD' }) } as never)
  expect(head.status).toBe(405)
  expect(head.headers.get('Allow')).toBe('GET')
  const post = await onVerifyHumanOther({ env, request: new Request((frame ?? app) + '/verify-human', { method: 'POST' }) } as never)
  expect(post.status).toBe(405)
  if (frame) {
    expect((await onRequest({ request: new Request(frame + '/api/drive/folders'), env, next } as never)).status).toBe(404)
    expect((await onRequestGet({ request: new Request(app + '/verify-human'), env } as never)).status).toBe(404)
    expect((await onVerifyHumanOther({ request: new Request(app + '/verify-human', { method: 'POST' }), env } as never)).status).toBe(404)
  }
})
