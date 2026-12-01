import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

function parseCspDirectives(headersText: string): Map<string, string[]> {
  const match = headersText.match(/^\s*Content-Security-Policy:\s*(.+)$/m)
  if (!match) {
    throw new Error('public/_headers is missing Content-Security-Policy')
  }
  const directives = new Map<string, string[]>()
  for (const rawPart of match[1].split(';')) {
    const tokens = rawPart.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    const [name, ...values] = tokens
    directives.set(name, values)
  }
  return directives
}

describe('public/_headers CSP', () => {
  it('allowlists Cloudflare Web Analytics origins in script-src and connect-src', () => {
    const headersText = readFileSync('public/_headers', 'utf8')
    const directives = parseCspDirectives(headersText)

    expect(directives.get('script-src')).toContain('https://static.cloudflareinsights.com')
    expect(directives.get('connect-src')).toContain('https://cloudflareinsights.com')
  })

  it('keeps privacy policy and home page aligned with Cloudflare Web Analytics usage', () => {
    const privacyHtml = readFileSync('public/privacy.html', 'utf8')
    const homeHtml = readFileSync('public/home.html', 'utf8')

    expect(privacyHtml).toContain('Cloudflare Web Analytics')
    expect(privacyHtml).not.toContain('does not load Cloudflare Web Analytics')
    expect(homeHtml).toContain('aggregate analytics')
  })

  it('sets Cross-Origin-Resource-Policy: same-origin', () => {
    const headersText = readFileSync('public/_headers', 'utf8')
    expect(headersText).toMatch(/^\s*Cross-Origin-Resource-Policy:\s*same-origin\s*$/m)
  })
})
