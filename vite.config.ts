import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import license from 'rollup-plugin-license'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { createRequire } from 'module'
import { resolve } from 'path'

type ScriptElement = {
  hasAttribute(name: string): boolean
  textContent: string | null
}

type HtmlDocument = {
  querySelectorAll(selector: string): Iterable<ScriptElement>
}

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string) => { window: { document: HtmlDocument } }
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
  define: {
    __DEPLOY_VERSION__: JSON.stringify(process.env.DEPLOY_VERSION ?? 'dev'),
    __DEPLOY_BRANCH__: JSON.stringify(process.env.DEPLOY_BRANCH ?? 'local'),
    __DEPLOY_COMMIT_URL__: JSON.stringify(process.env.DEPLOY_COMMIT_URL ?? ''),
    __DEPLOY_AUDIT_HISTORY_URL__: JSON.stringify(process.env.DEPLOY_AUDIT_HISTORY_URL ?? ''),
  },
  build: {
    rolldownOptions: {
      output: {
        // Retire stylesheet URLs that previously allowed immutable HTML fallbacks.
        assetFileNames: asset => asset.names.some(name => name.endsWith('.css'))
          ? 'assets/stylesheet-[name]-[hash][extname]'
          : 'assets/[name]-[hash][extname]',
      },
    },
  },
  server: {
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
      name: 'csp-inline-hashes',
      apply: 'build',
      writeBundle() {
        const distPath = resolve(import.meta.dirname, 'dist')
        const html = readFileSync(resolve(distPath, 'index.html'), 'utf-8')
        const dom = new JSDOM(html)
        const scripts = Array.from(dom.window.document.querySelectorAll('script'))
          .filter((script) => !script.hasAttribute('src'))
          .map((script) => script.textContent ?? '')
          .filter((script) => script.length > 0)
        const scriptHashes = scripts.map((script) => {
          const hash = createHash('sha256').update(script).digest('base64')
          return `'sha256-${hash}'`
        })

        const htmlFiles = readdirSync(distPath).filter((name) => name.endsWith('.html'))
        const styleHashSet = new Set<string>()
        for (const file of htmlFiles) {
          const pageHtml = readFileSync(resolve(distPath, file), 'utf-8')
          const pageDom = new JSDOM(pageHtml)
          const styles = Array.from(pageDom.window.document.querySelectorAll('style'))
            .map((style) => style.textContent ?? '')
            .filter((style) => style.length > 0)
          for (const style of styles) {
            const hash = createHash('sha256').update(style).digest('base64')
            styleHashSet.add(`'sha256-${hash}'`)
          }
        }

        const headersPath = resolve(distPath, '_headers')
        const updated = readFileSync(headersPath, 'utf-8')
          .replace('__INLINE_SCRIPT_HASHES__', scriptHashes.join(' '))
          .replace('__INLINE_STYLE_HASHES__', Array.from(styleHashSet).join(' '))
        writeFileSync(headersPath, updated)
      },
    },
    {
      // Build-time prerender: render the signed-out <Landing> to static HTML and
      // inject it into dist/index.html's #root so `/` ships real, crawlable
      // content in its initial HTML. Runs before sw-cache-version so the injected
      // markup is included in the service-worker cache hash.
      name: 'prerender-landing',
      apply: 'build',
      async writeBundle() {
        const esbuild = require('esbuild') as typeof import('esbuild')
        const cacheDir = resolve(import.meta.dirname, 'node_modules/.cache/linger-prerender')
        mkdirSync(cacheDir, { recursive: true })
        const outfile = resolve(cacheDir, 'prerender.cjs')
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
        const { renderLanding } = require(outfile) as { renderLanding: () => string }
        const html = renderLanding()
        const indexPath = resolve(import.meta.dirname, 'dist/index.html')
        const index = readFileSync(indexPath, 'utf-8')
        const marker = '<div id="root"></div>'
        if (!index.includes(marker)) {
          throw new Error('prerender-landing: empty #root not found in dist/index.html')
        }
        writeFileSync(indexPath, index.replace(marker, `<div id="root">${html}</div>`))
        rmSync(cacheDir, { recursive: true, force: true })
      },
    },
    {
      name: 'sw-cache-version',
      writeBundle() {
        const distPath = resolve(import.meta.dirname, 'dist')
        const swPath = resolve(import.meta.dirname, 'dist/sw.js')
        const indexHtml = readFileSync(resolve(distPath, 'index.html'), 'utf-8')
        // Precache only the entry-point assets referenced by index.html so
        // lazy-loaded chunks (emoji picker data, jszip, modals) are fetched
        // and runtime-cached on demand instead of on first visit.
        const entryAssets = new Set<string>()
        for (const match of indexHtml.matchAll(/(?:src|href)="\/assets\/([^"]+\.(?:js|css))"/g)) {
          entryAssets.add(`./assets/${match[1]}`)
        }
        const precacheAssets = Array.from(entryAssets).sort((a, b) => a.localeCompare(b))
        let content = readFileSync(swPath, 'utf-8')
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
