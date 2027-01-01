import { existsSync, readFileSync } from 'node:fs'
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
  it('keeps external scripts, analytics and direct Turnstile connections out of the app document', () => {
    const headersText = readFileSync('public/_headers', 'utf8')
    const directives = parseCspDirectives(headersText)

    expect(directives.get('script-src')).toEqual(["'self'", '__INLINE_SCRIPT_HASHES__', "'report-sample'"])
    expect(directives.get('base-uri')).toEqual(["'none'"])
    expect(directives.get('require-trusted-types-for')).toEqual(["'script'"])
    expect(directives.get('frame-src')).toEqual(["'self'"])
    expect(headersText).not.toMatch(/cloudflareinsights|challenges\.cloudflare\.com/)
  })

  it('keeps privacy policy and home page aligned with Cloudflare Web Analytics usage', () => {
    const privacyHtml = readFileSync('public/privacy.html', 'utf8')
    const homeHtml = readFileSync('public/home.html', 'utf8')

    expect(privacyHtml).toContain('Cloudflare Web Analytics')
    expect(privacyHtml).toContain('blocks the external Cloudflare Web Analytics script')
    expect(homeHtml).toContain('blocks the Cloudflare Web Analytics script')
  })

  it('keeps privacy policy and landing copy aligned with self-hosted fonts', () => {
    const privacyHtml = readFileSync('public/privacy.html', 'utf8')
    const homeHtml = readFileSync('public/home.html', 'utf8')
    const en = readFileSync('src/i18n/en.tsx', 'utf8')
    const ja = readFileSync('src/i18n/ja.tsx', 'utf8')

    // Fonts moved in-app: no copy should still claim a Google Fonts request.
    for (const source of [homeHtml, en, ja]) {
      expect(source).not.toContain('Google Fonts')
    }
    expect(privacyHtml).not.toMatch(/requests fonts from Google Fonts/)
    expect(privacyHtml).toMatch(/Fonts are bundled with Linger and served from/)
  })

  it('sets Cross-Origin-Resource-Policy: same-origin', () => {
    const headersText = readFileSync('public/_headers', 'utf8')
    expect(headersText).toMatch(/^\s*Cross-Origin-Resource-Policy:\s*same-origin\s*$/m)
  })

  it('disables unused browser features in Permissions-Policy', () => {
    const headersText = readFileSync('public/_headers', 'utf8')
    const match = headersText.match(/^\s*Permissions-Policy:\s*(.+)$/m)
    expect(match).toBeTruthy()
    for (const feature of [
      'camera=()', 'microphone=()', 'geolocation=()', 'payment=()', 'usb=()',
      'bluetooth=()', 'browsing-topics=()', 'accelerometer=()', 'gyroscope=()',
      'magnetometer=()', 'midi=()', 'serial=()', 'hid=()', 'idle-detection=()',
      'display-capture=()', 'clipboard-read=()',
    ]) {
      expect(match![1]).toContain(feature)
    }
  })

  it('keeps fonts same-origin while allowing inlined data: subsets', () => {
    const headersText = readFileSync('public/_headers', 'utf8')
    const fontSrc = parseCspDirectives(headersText).get('font-src') ?? []

    expect(fontSrc).toContain("'self'")
    // Vite inlines small woff2 subsets as data: URLs; without this the
    // remaining @font-face blocks would be blocked by CSP.
    expect(fontSrc).toContain('data:')
    expect(fontSrc.join(' ')).not.toMatch(/https?:\/\//)
  })

  it('serves blog fonts from the same origin instead of Google Fonts', () => {
    const css = readFileSync('public/blog/blog.css', 'utf8')
    const fontFiles = [
      'inter-latin-wght-normal.woff2',
      'source-serif-4-latin-wght-normal.woff2',
      'source-serif-4-latin-wght-italic.woff2',
    ]
    for (const file of fontFiles) {
      expect(existsSync(`public/blog/fonts/${file}`)).toBe(true)
      expect(css).toContain(`/blog/fonts/${file}`)
    }

    for (const page of ['index.html', 'plain-text-diary-in-google-drive.html', 'put-dots-on-your-canvas.html']) {
      const html = readFileSync(`public/blog/${page}`, 'utf8')
      expect(html).not.toContain('fonts.googleapis.com')
      expect(html).not.toContain('fonts.gstatic.com')
    }
  })
})
