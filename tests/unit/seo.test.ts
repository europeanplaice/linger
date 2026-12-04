import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { renderLanding } from '../../src/prerender'

type DomElement = {
  textContent: string | null
  getAttribute(name: string): string | null
}

type DomDocument = {
  querySelector(selector: string): DomElement | null
  querySelectorAll(selector: string): Iterable<DomElement>
}

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string) => { window: { document: DomDocument } }
}

const PUBLIC_SEO_PAGES = [
  { file: 'index.html', canonical: 'https://linger.europeanplaice.com/' },
  { file: 'public/home.html', canonical: 'https://linger.europeanplaice.com/' },
  { file: 'public/privacy.html', canonical: 'https://linger.europeanplaice.com/privacy' },
  { file: 'public/terms-of-service.html', canonical: 'https://linger.europeanplaice.com/terms-of-service' },
  { file: 'public/self-hosted-s3.html', canonical: 'https://linger.europeanplaice.com/self-hosted-s3' },
] as const

describe('SEO metadata and structured data', () => {
  it.each(PUBLIC_SEO_PAGES)(
    'includes complete SEO, Open Graph, and Twitter tags in $file',
    ({ file, canonical }) => {
      const html = readFileSync(file, 'utf8')
      const doc = new JSDOM(html).window.document

      expect(doc.querySelector('title')?.textContent?.trim()).toBeTruthy()
      expect(doc.querySelector('meta[name="description"]')?.getAttribute('content')?.trim()).toBeTruthy()
      expect(doc.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(canonical)

      expect(doc.querySelector('meta[property="og:title"]')?.getAttribute('content')?.trim()).toBeTruthy()
      expect(doc.querySelector('meta[property="og:description"]')?.getAttribute('content')?.trim()).toBeTruthy()
      expect(doc.querySelector('meta[property="og:url"]')?.getAttribute('content')).toBe(canonical)
      expect(doc.querySelector('meta[property="og:image"]')?.getAttribute('content')).toMatch(/^https:\/\//)

      expect(doc.querySelector('meta[name="twitter:card"]')?.getAttribute('content')).toBe('summary_large_image')
      expect(doc.querySelector('meta[name="twitter:title"]')?.getAttribute('content')?.trim()).toBeTruthy()
      expect(doc.querySelector('meta[name="twitter:description"]')?.getAttribute('content')?.trim()).toBeTruthy()
      expect(doc.querySelector('meta[name="twitter:image"]')?.getAttribute('content')).toMatch(/^https:\/\//)
    },
  )

  it('includes Organization, WebSite, WebApplication, and matching FAQPage JSON-LD in index.html', () => {
    const html = readFileSync('index.html', 'utf8')
    const doc = new JSDOM(html).window.document
    const script = doc.querySelector('script[type="application/ld+json"]')
    expect(script).not.toBeNull()

    const data = JSON.parse(script?.textContent ?? '{}') as {
      '@graph'?: Array<{
        '@type'?: string
        mainEntity?: Array<{ name?: string }>
      }>
    }
    const graph = data['@graph'] ?? []
    const types = graph.map((node) => node['@type'])
    expect(types).toEqual(expect.arrayContaining(['Organization', 'WebSite', 'WebApplication', 'FAQPage']))

    const faqNode = graph.find((node) => node['@type'] === 'FAQPage')
    const questions = faqNode?.mainEntity?.map((item) => item.name ?? '') ?? []
    expect(questions.length).toBeGreaterThanOrEqual(5)

    const landingHtml = renderLanding()
    for (const question of questions) {
      expect(landingHtml).toContain(question)
    }
    expect(landingHtml).toContain('href="/self-hosted-s3"')
    expect(landingHtml).toContain('href="/blog/plain-text-diary-in-google-drive"')

    // Ensure <noscript> fallback does not introduce a second <h1> alongside prerendered #root.
    expect(doc.querySelector('noscript')?.textContent ?? '').not.toContain('<h1>')
  })

  it('marks the 404 page as noindex and ships TechArticle JSON-LD on self-hosted-s3', () => {
    const notFoundHtml = readFileSync('public/assets/404.html', 'utf8')
    const notFoundDoc = new JSDOM(notFoundHtml).window.document
    const robots = notFoundDoc.querySelector('meta[name="robots"]')?.getAttribute('content') ?? ''
    expect(robots).toContain('noindex')

    const s3Html = readFileSync('public/self-hosted-s3.html', 'utf8')
    const s3Doc = new JSDOM(s3Html).window.document
    const jsonLd = JSON.parse(
      s3Doc.querySelector('script[type="application/ld+json"]')?.textContent ?? '{}',
    ) as { '@type'?: string }
    expect(jsonLd['@type']).toBe('TechArticle')
  })

  it('lists all public pages with lastmod in sitemap.xml and blog posts in feed.xml', () => {
    const sitemap = readFileSync('public/sitemap.xml', 'utf8')
    const expectedLocs = [
      'https://linger.europeanplaice.com/',
      'https://linger.europeanplaice.com/ja/',
      'https://linger.europeanplaice.com/blog/',
      'https://linger.europeanplaice.com/blog/put-dots-on-your-canvas',
      'https://linger.europeanplaice.com/blog/plain-text-diary-in-google-drive',
      'https://linger.europeanplaice.com/self-hosted-s3',
      'https://linger.europeanplaice.com/privacy',
      'https://linger.europeanplaice.com/terms-of-service',
    ]
    for (const loc of expectedLocs) {
      expect(sitemap).toContain(`<loc>${loc}</loc>`)
    }
    expect(sitemap.match(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/g)?.length).toBe(expectedLocs.length)

    const feed = readFileSync('public/blog/feed.xml', 'utf8')
    expect(feed).toContain('<rss version="2.0"')
    expect(feed).toContain('https://linger.europeanplaice.com/blog/put-dots-on-your-canvas')
    expect(feed).toContain('https://linger.europeanplaice.com/blog/plain-text-diary-in-google-drive')

    const robotsTxt = readFileSync('public/robots.txt', 'utf8')
    expect(robotsTxt).toContain('Sitemap: https://linger.europeanplaice.com/sitemap.xml')
  })
})
