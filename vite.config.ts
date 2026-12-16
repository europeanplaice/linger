import { verificationFrame } from './functions/_shared/verificationFrame.ts'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import license from 'rollup-plugin-license'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { createRequire } from 'module'
import { resolve } from 'path'

type HtmlElement = {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  querySelector(selector: string): HtmlElement | null
  innerHTML: string
  textContent: string | null
}

type HtmlDocument = {
  documentElement: HtmlElement
  head: { appendChild(node: HtmlElement): void }
  title: string
  createElement(tag: string): HtmlElement
  querySelector(selector: string): HtmlElement | null
  querySelectorAll(selector: string): Iterable<HtmlElement>
}

type LandingCopy = {
  pageTitle: string
  metaDescription: string
  shotEditorAlt: string
  whatIsBody1: string
  features: string[]
  faqs: Array<{ q: string; a: string }>
}

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string) => { window: { document: HtmlDocument }; serialize(): string }
}

function localizeJapaneseLanding(html: string, copy: LandingCopy, jaFontStylesheetHref?: string): string {
  const dom = new JSDOM(html)
  const doc = dom.window.document
  const canonical = doc.querySelector('link[rel="alternate"][hreflang="ja"]')?.getAttribute('href')
  if (!canonical) throw new Error('prerender-landing: missing Japanese alternate URL')

  doc.documentElement.setAttribute('lang', 'ja')
  doc.title = copy.pageTitle
  doc.querySelector('link[rel="canonical"]')?.setAttribute('href', canonical)
  for (const [selector, content] of Object.entries({
    '[name="description"]': copy.metaDescription,
    '[property="og:title"]': copy.pageTitle,
    '[property="og:description"]': copy.metaDescription,
    '[property="og:url"]': canonical,
    '[property="og:locale"]': 'ja_JP',
    '[property="og:locale:alternate"]': 'en_US',
    '[property="og:image:alt"]': copy.shotEditorAlt,
    '[name="twitter:title"]': copy.pageTitle,
    '[name="twitter:description"]': copy.metaDescription,
    '[name="twitter:image:alt"]': copy.shotEditorAlt,
  })) {
    doc.querySelector(`meta${selector}`)?.setAttribute('content', content)
  }

  const schema = doc.querySelector('script[type="application/ld+json"]')
  if (schema?.textContent) {
    const data = JSON.parse(schema.textContent) as { '@graph': Array<Record<string, unknown>> }
    for (const node of data['@graph']) {
      if (node['@type'] === 'WebApplication') {
        Object.assign(node, {
          alternateName: 'Linger 日記・ジャーナリングアプリ',
          applicationSubCategory: '日記・ジャーナリング',
          browserRequirements: 'JavaScript と、WebAuthn パスキーに対応したブラウザが必要です。',
          url: canonical,
          description: copy.whatIsBody1,
          featureList: copy.features,
        })
      }
      if (node['@type'] === 'FAQPage') {
        node.inLanguage = 'ja'
        node.mainEntity = copy.faqs.map(({ q, a }) => ({
          '@type': 'Question',
          name: q,
          acceptedAnswer: { '@type': 'Answer', text: a },
        }))
      }
    }
    schema.textContent = JSON.stringify(data).replaceAll('<', '\\u003c')
  }

  const fallback = doc.querySelector('noscript .ns')
  if (fallback) {
    fallback.innerHTML = '<p class="ns-title">Linger</p><p></p><p><em>アプリを使用するには JavaScript が必要です。</em></p>'
    const summary = fallback.querySelector('p:nth-child(2)')
    if (summary) summary.textContent = copy.metaDescription
  }

  if (jaFontStylesheetHref) {
    const link = doc.createElement('link')
    link.setAttribute('rel', 'stylesheet')
    link.setAttribute('href', jaFontStylesheetHref)
    link.setAttribute('data-entry-fonts', '')
    doc.head.appendChild(link)
  }

  return dom.serialize()
}

function hashDistFiles(dir: string, root = dir): string {
  const hash = createHash('sha256')
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))

  for (const entry of entries) {
    const path = resolve(dir, entry.name)
    const relativePath = path.slice(root.length + 1)

    if (entry.isDirectory()) {
      hash.update(`dir:${relativePath}\n`)
      hash.update(hashDistFiles(path, root))
      continue
    }

    if (!entry.isFile()) continue
    const { size } = statSync(path)
    hash.update(`file:${relativePath}:${size}\n`)
    hash.update(readFileSync(path))
  }

  return hash.digest('hex')
}

const apiProxyTarget = process.env.LINGER_API_TARGET ?? 'http://127.0.0.1:8788'
const wsProxyTarget = apiProxyTarget.replace(/^http/, 'ws')
const devHttps = process.env.LINGER_DEV_HTTPS === '1'
  ? {
      cert: readFileSync(resolve(import.meta.dirname, process.env.LINGER_DEV_CERT ?? '.certs/localhost.pem')),
      key: readFileSync(resolve(import.meta.dirname, process.env.LINGER_DEV_KEY ?? '.certs/localhost-key.pem')),
    }
  : undefined

export default defineConfig({
  base: '/',
  css: {
    postcss: {
      plugins: [
        {
          postcssPlugin: 'font-display-block',
          AtRule: {
            'font-face'(atRule) {
              // Keep unicode-range-split CJK entry fonts on `swap`: during IME
              // composition, newly converted characters fetch uncached slices
              // on demand, and `block` puts the active line (or textarea) into
              // FOIT until the slice arrives.
              let isCjkEntryFont = false
              atRule.walkDecls('font-family', decl => {
                if (/['"]?Noto (?:Sans|Serif) /.test(decl.value)) {
                  isCjkEntryFont = true
                }
              })
              if (isCjkEntryFont) return
              atRule.walkDecls('font-display', decl => {
                if (decl.value === 'swap') decl.value = 'block'
              })
            },
          },
        },
      ],
    },
  },
  define: {
    __DEPLOY_VERSION__: JSON.stringify(process.env.DEPLOY_VERSION ?? 'dev'),
    __DEPLOY_BRANCH__: JSON.stringify(process.env.DEPLOY_BRANCH ?? 'local'),
    __DEPLOY_COMMIT_URL__: JSON.stringify(process.env.DEPLOY_COMMIT_URL ?? ''),
    __DEPLOY_AUDIT_HISTORY_URL__: JSON.stringify(process.env.DEPLOY_AUDIT_HISTORY_URL ?? ''),
  },
  build: {
    rolldownOptions: {
      output: {
        assetFileNames: asset => {
          if (asset.names.some(name => /\.woff2?$|^entry-fonts-.+\.css$/.test(name))) {
            return 'assets/fonts/[name]-[hash][extname]'
          }
          // Retire stylesheet URLs that previously allowed immutable HTML fallbacks.
          return asset.names.some(name => name.endsWith('.css'))
            ? 'assets/stylesheet-[name]-[hash][extname]'
            : 'assets/[name]-[hash][extname]'
        },
      },
    },
  },
  optimizeDeps: {
    entries: ['index.html', 'tests/*Harness.html'],
  },
  server: {
    warmup: {
      clientFiles: ['src/main.tsx', 'src/App.tsx', 'tests/*Harness.tsx'],
    },
    ...(devHttps ? { https: devHttps } : {}),
    proxy: {
      '/api': apiProxyTarget,
      '/auth': apiProxyTarget,
      '/share-target': apiProxyTarget,
      '/ws/diary': { target: wsProxyTarget, ws: true },
    },
  },
  plugins: [
    react(),
    license({
      thirdParty: {
        output: {
          file: resolve(import.meta.dirname, 'dist/LICENSES.txt'),
        },
      },
    }),
    {
      name: 'font-licenses',
      apply: 'build',
      generateBundle() {
        // CSS @imports are flattened before the JS dependency license report is generated.
        const { dependencies } = JSON.parse(readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
        const packages = Object.keys(dependencies).filter(name => /^@fontsource(?:-variable)?\//.test(name))
        const licenses = packages.map(name => `${name}\n\n${readFileSync(require.resolve(`${name}/LICENSE`), 'utf8').trim()}`)
        this.emitFile({ type: 'asset', fileName: 'assets/fonts/LICENSES.txt', source: `${licenses.join('\n\n')}\n` })
      },
    },
    {
      name: 'verification-frame',
      apply: 'serve',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url !== '/verify-human') return next()
          const frame = verificationFrame()
          frame.headers.forEach((value, name) => res.setHeader(name, value))
          void frame.text().then(html => res.end(html), next)
        })
      },
    },
    {
      // Serve public/*.html and public/*/index.html at clean URLs to match Cloudflare Pages behavior.
      // e.g. /home → public/home.html, /blog/ → public/blog/index.html
      name: 'clean-url-html',
      apply: 'serve',
      configureServer(server) {
        const publicDir = resolve(import.meta.dirname, 'public')
        server.middlewares.use((req, res, next) => {
          const pathname = req.url?.split('?')[0] ?? ''
          if (!pathname.startsWith('/') || pathname === '/' || pathname.includes('.')) return next()
          const trimmed = pathname.replace(/\/+$/, '')
          if (!trimmed) return next()
          const rel = trimmed.slice(1)
          const candidates = [resolve(publicDir, `${rel}.html`), resolve(publicDir, rel, 'index.html')]
          for (const candidate of candidates) {
            if (!candidate.startsWith(`${publicDir}/`)) continue
            if (existsSync(candidate)) {
              res.setHeader('Content-Type', 'text/html; charset=utf-8')
              res.end(readFileSync(candidate, 'utf-8'))
              return
            }
          }
          next()
        })
      },
    },
    {
      name: 'sw-cache-version-dev',
      apply: 'serve',
      buildStart() {
        const src = resolve(import.meta.dirname, 'public/sw.js')
        const distDir = resolve(import.meta.dirname, 'dist')
        if (!existsSync(distDir)) mkdirSync(distDir)
        const content = readFileSync(src, 'utf-8')
          .replace('__CACHE_VERSION__', `linger-dev-${Date.now()}`)
          .replace("'__DEPLOY_VERSION__'", () => JSON.stringify(process.env.DEPLOY_VERSION ?? 'dev'))
        writeFileSync(resolve(distDir, 'sw.js'), content)
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url !== '/sw.js') return next()
          const content = readFileSync(resolve(import.meta.dirname, 'public/sw.js'), 'utf-8')
            .replace('__CACHE_VERSION__', `linger-dev-${Date.now()}`)
            .replace("'__DEPLOY_VERSION__'", () => JSON.stringify(process.env.DEPLOY_VERSION ?? 'dev'))
          res.setHeader('Content-Type', 'application/javascript')
          res.end(content)
        })
      },
    },
    {
      // Generate both landing pages before hashing their CSP and service-worker assets.
      name: 'prerender-landing',
      apply: 'build',
      writeBundle: {
        sequential: true,
        async handler() {
          const esbuild = require('esbuild') as typeof import('esbuild')
          const cacheDir = resolve(import.meta.dirname, 'node_modules/.cache/linger-prerender')
          mkdirSync(cacheDir, { recursive: true })
          const outfile = resolve(cacheDir, 'prerender.cjs')
          try {
            await esbuild.build({
              entryPoints: [resolve(import.meta.dirname, 'src/prerender.tsx')],
              outfile,
              bundle: true,
              // CJS so React's server renderer can require() Node builtins at runtime.
              format: 'cjs',
              platform: 'node',
              jsx: 'automatic',
              define: {
                'import.meta.env.BASE_URL': '"/"',
                'import.meta.env.DEV': 'false',
                'import.meta.env.PROD': 'true',
                'import.meta.env.MODE': '"production"',
                'import.meta.env.VITE_TURNSTILE_SITE_KEY': JSON.stringify(process.env.VITE_TURNSTILE_SITE_KEY ?? ''),
                'process.env.NODE_ENV': '"production"',
                __DEPLOY_VERSION__: JSON.stringify(process.env.DEPLOY_VERSION ?? 'dev'),
                __DEPLOY_BRANCH__: JSON.stringify(process.env.DEPLOY_BRANCH ?? 'local'),
                __DEPLOY_COMMIT_URL__: JSON.stringify(process.env.DEPLOY_COMMIT_URL ?? ''),
                __DEPLOY_AUDIT_HISTORY_URL__: JSON.stringify(process.env.DEPLOY_AUDIT_HISTORY_URL ?? ''),
              },
              logLevel: 'silent',
            })
            const { renderLanding, renderJapaneseLanding } = require(outfile) as {
              renderLanding: () => string
              renderJapaneseLanding: () => Promise<{ markup: string; copy: LandingCopy }>
            }
            const indexPath = resolve(import.meta.dirname, 'dist/index.html')
            const index = readFileSync(indexPath, 'utf-8')
            const marker = '<div id="root"></div>'
            if (!index.includes(marker)) {
              throw new Error('prerender-landing: empty #root not found in dist/index.html')
            }
            const injectLanding = (markup: string) => index.replace(marker, () => `<div id="root">${markup}</div>`)
            const japanese = await renderJapaneseLanding()
            const fontsDir = resolve(import.meta.dirname, 'dist/assets/fonts')
            const jaFontCss = existsSync(fontsDir)
              ? readdirSync(fontsDir).find(name => /^entry-fonts-ja-.+\.css$/.test(name))
              : undefined
            const japaneseDir = resolve(import.meta.dirname, 'dist/ja')
            mkdirSync(japaneseDir, { recursive: true })
            writeFileSync(
              resolve(japaneseDir, 'index.html'),
              localizeJapaneseLanding(
                injectLanding(japanese.markup),
                japanese.copy,
                jaFontCss ? `/assets/fonts/${jaFontCss}` : undefined,
              ),
            )
            writeFileSync(indexPath, injectLanding(renderLanding()))
          } finally {
            delete require.cache[outfile]
            rmSync(cacheDir, { recursive: true, force: true })
          }
        },
      },
    },
    {
      name: 'csp-inline-hashes',
      apply: 'build',
      writeBundle() {
        const distPath = resolve(import.meta.dirname, 'dist')
        const htmlFiles = readdirSync(distPath).filter((name) => name.endsWith('.html'))
        htmlFiles.push('ja/index.html')
        const landingFiles = new Set(['index.html', 'ja/index.html'])
        const scriptHashSet = new Set<string>()
        const styleHashSet = new Set<string>()
        for (const file of htmlFiles) {
          const pageHtml = readFileSync(resolve(distPath, file), 'utf-8')
          const doc = new JSDOM(pageHtml).window.document
          for (const style of doc.querySelectorAll('style')) {
            if (style.textContent) {
              styleHashSet.add(`'sha256-${createHash('sha256').update(style.textContent).digest('base64')}'`)
            }
          }
          if (landingFiles.has(file)) {
            for (const script of doc.querySelectorAll('script:not([src])')) {
              if (script.textContent) {
                scriptHashSet.add(`'sha256-${createHash('sha256').update(script.textContent).digest('base64')}'`)
              }
            }
          }
        }

        const headersPath = resolve(distPath, '_headers')
        const updated = readFileSync(headersPath, 'utf-8')
          .replace('__INLINE_SCRIPT_HASHES__', Array.from(scriptHashSet).join(' '))
          .replace('__INLINE_STYLE_HASHES__', Array.from(styleHashSet).join(' '))
        writeFileSync(headersPath, updated)
      },
    },
    {
      name: 'sw-cache-version',
      writeBundle(_options, bundle) {
        const distPath = resolve(import.meta.dirname, 'dist')
        const swPath = resolve(import.meta.dirname, 'dist/sw.js')
        const indexHtml = readFileSync(resolve(distPath, 'index.html'), 'utf-8')
        // Precache the entry assets and the Japanese landing's dictionary.
        // Diary features are fetched and cached on demand.
        const entryAssets = new Set<string>()
        for (const match of indexHtml.matchAll(/(?:src|href)="\/assets\/([^"]+\.(?:js|css))"/g)) {
          entryAssets.add(`./assets/${match[1]}`)
        }
        const japaneseDictionary = Object.values(bundle).find(chunk =>
          chunk.type === 'chunk' && chunk.facadeModuleId === resolve(import.meta.dirname, 'src/i18n/ja.tsx'),
        )
        if (japaneseDictionary) entryAssets.add(`./${japaneseDictionary.fileName}`)
        const precacheAssets = Array.from(entryAssets).sort((a, b) => a.localeCompare(b))
        const japaneseFonts = Object.keys(bundle)
          .filter(path => /^assets\/fonts\/(entry-fonts-ja-.*\.css|noto-(sans|serif)-jp-.*\.woff2)$/.test(path))
          .sort().map(path => './' + path)
        let content = readFileSync(swPath, 'utf-8')
          .replace('[] // __JAPANESE_FONTS__', JSON.stringify(japaneseFonts))
          .replace('[] // __PRECACHE_ASSETS__', JSON.stringify(precacheAssets))
          .replace("'__DEPLOY_VERSION__'", () => JSON.stringify(process.env.DEPLOY_VERSION ?? 'dev'))
        writeFileSync(swPath, content)
        const version = hashDistFiles(distPath).slice(0, 16)
        content = content.replace('__CACHE_VERSION__', `linger-${version}`)
        writeFileSync(swPath, content)
      },
    },
  ],
})
