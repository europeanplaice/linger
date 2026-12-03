import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { renderLanding } from '../../src/prerender'

type DomElement = {
  textContent: string | null
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
}

type DomDocument = {
  querySelector(selector: string): DomElement | null
  querySelectorAll(selector: string): Iterable<DomElement>
}

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string) => { window: { document: DomDocument } }
}

const BLOG_PAGES = [
  {
    file: 'public/blog/index.html',
    url: 'https://linger.europeanplaice.com/blog/',
    schemaType: 'Blog',
  },
  {
    file: 'public/blog/plain-text-diary-in-google-drive.html',
    url: 'https://linger.europeanplaice.com/blog/plain-text-diary-in-google-drive',
    schemaType: 'BlogPosting',
  },
  {
    file: 'public/blog/put-dots-on-your-canvas.html',
    url: 'https://linger.europeanplaice.com/blog/put-dots-on-your-canvas',
    schemaType: 'BlogPosting',
  },
] as const

describe('blog pages', () => {
  it('ships the blog index, article HTML, and shared stylesheet', () => {
    expect(existsSync('public/blog/blog.css')).toBe(true)
    for (const page of BLOG_PAGES) {
      expect(existsSync(page.file)).toBe(true)
    }
  })

  it.each(BLOG_PAGES)(
    'has valid SEO metadata, JSON-LD, CSP safety, and local assets in $file',
    ({ file, url, schemaType }) => {
      const html = readFileSync(file, 'utf8')
      const doc = new JSDOM(html).window.document

      expect(doc.querySelector('title')?.textContent?.trim()).toBeTruthy()
      expect(doc.querySelector('h1')?.textContent?.trim()).toBeTruthy()
      expect(doc.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(url)
      expect(doc.querySelector('meta[property="og:url"]')?.getAttribute('content')).toBe(url)

      const jsonLdScripts = Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))
      expect(jsonLdScripts).toHaveLength(1)
      const jsonLd = JSON.parse(jsonLdScripts[0].textContent ?? '{}') as { '@type'?: string }
      expect(jsonLd['@type']).toBe(schemaType)

      // No inline <style> or executable <script> tags (strict CSP compliance).
      expect(Array.from(doc.querySelectorAll('style'))).toHaveLength(0)
      const allScripts = Array.from(doc.querySelectorAll('script'))
      for (const script of allScripts) {
        expect(script.getAttribute('type')).toBe('application/ld+json')
        expect(script.hasAttribute('src')).toBe(false)
      }

      // Every local <img> points to an existing file in public/.
      const images = Array.from(doc.querySelectorAll('img'))
      for (const img of images) {
        const src = img.getAttribute('src') ?? ''
        expect(src.startsWith('/')).toBe(true)
        const target = resolve('public', src.slice(1))
        expect(existsSync(target), `missing asset for ${src}`).toBe(true)
      }
    },
  )

  it('links from the blog index to the article and app home', () => {
    const html = readFileSync('public/blog/index.html', 'utf8')
    const doc = new JSDOM(html).window.document

    expect(doc.querySelector('a[href="/blog/plain-text-diary-in-google-drive"]')).not.toBeNull()
    expect(doc.querySelector('a[href="/blog/put-dots-on-your-canvas"]')).not.toBeNull()
    expect(doc.querySelector('a[href="/"]')).not.toBeNull()
  })

  it('includes the blog index and article in public/sitemap.xml', () => {
    const sitemap = readFileSync('public/sitemap.xml', 'utf8')
    expect(sitemap).toContain('<loc>https://linger.europeanplaice.com/blog/</loc>')
    expect(sitemap).toContain(
      '<loc>https://linger.europeanplaice.com/blog/plain-text-diary-in-google-drive</loc>',
    )
    expect(sitemap).toContain(
      '<loc>https://linger.europeanplaice.com/blog/put-dots-on-your-canvas</loc>',
    )
  })

  it('includes links to /blog/ in the prerendered landing page', () => {
    const html = renderLanding()
    const doc = new JSDOM(html).window.document

    const loginBlogLink = doc.querySelector('.login-footer a[href="/blog/"]')
    expect(loginBlogLink).not.toBeNull()
    expect(loginBlogLink?.getAttribute('target')).toBe('_blank')
    expect((loginBlogLink?.getAttribute('rel') ?? '').split(' ')).toEqual(
      expect.arrayContaining(['noopener', 'noreferrer']),
    )
    expect(doc.querySelector('.landing-footer a[href="/blog/"]')).not.toBeNull()
  })
})
