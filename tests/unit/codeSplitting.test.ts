import { beforeAll, describe, expect, test } from 'vitest'
import { execSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = process.cwd()
const DIST = resolve(ROOT, 'dist')
const ASSETS = resolve(DIST, 'assets')

const SPLITS = [
  { name: 'AuthenticatedApp', marker: 'sidebar-conflict-dates' },
  { name: 'DemoApp', marker: 'demo-banner' },
  { name: 'LocalApp', marker: 'local-folder-banner' },
  { name: 'Japanese i18n dictionary', marker: 'Google でログイン' },
  { name: 'SettingsModal', marker: 'settings-dialog' },
  { name: 'RecollectionJourney', marker: 'recollection-sections' },
  { name: 'HistoryModal', marker: 'history-dialog' },
  { name: 'MilestoneFormModal', marker: 'milestone-form-dialog' },
]

beforeAll(() => {
  if (process.env.USE_EXISTING_DIST === '1' && existsSync(resolve(DIST, 'index.html'))) {
    return
  }
  execSync('npx vite build', { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
}, 120_000)

function jsChunks(): string[] {
  return readdirSync(ASSETS)
    .filter((file) => file.endsWith('.js'))
    .map((file) => resolve(ASSETS, file))
}

function entryChunk(): string {
  const html = readFileSync(resolve(DIST, 'index.html'), 'utf-8')
  const match = html.match(/src="\/assets\/(index-[^"]+\.js)"/)
  if (!match) throw new Error('entry script tag not found in dist/index.html')
  return resolve(ASSETS, match[1])
}

describe('code splitting', () => {
  test('heavy modal components are split out of the entry chunk', () => {
    const entry = readFileSync(entryChunk(), 'utf-8')
    for (const { name, marker } of SPLITS) {
      expect(entry, `${name} should not be bundled into the entry chunk`).not.toContain(marker)
    }
  })

  test('each split component lives in its own non-entry chunk', () => {
    const chunks = jsChunks()
    const entry = entryChunk()
    const nonEntry = chunks.filter((chunk) => chunk !== entry)
    for (const { name, marker } of SPLITS) {
      const owner = nonEntry.find((chunk) => readFileSync(chunk, 'utf-8').includes(marker))
      expect(owner, `${name} should have its own lazy chunk`).toBeDefined()
    }
  })
})

describe('localized landing build', () => {
  const origin = 'https://linger.europeanplaice.com'

  test.each([
    ['index.html', 'en', '/', 'What is Linger?'],
    ['ja/index.html', 'ja', '/ja/', 'Linger とは？'],
  ])('%s ships localized content and reciprocal language metadata', (file, language, path, heading) => {
    const html = readFileSync(resolve(DIST, file), 'utf-8')
    expect(html).toContain(`<html lang="${language}">`)
    expect(html).toContain(`<h2>${heading}</h2>`)
    expect(html).toContain(`rel="canonical" href="${origin}${path}"`)
    expect(html).toContain(`hreflang="en" href="${origin}/"`)
    expect(html).toContain(`hreflang="ja" href="${origin}/ja/"`)
  })
})

describe('entry font-display policy', () => {
  test('keeps unicode-range CJK entry fonts on swap while base/UI fonts use block', () => {
    const fontsDir = resolve(ASSETS, 'fonts')
    const jaCssFile = readdirSync(fontsDir).find((file) => /^entry-fonts-ja-.+\.css$/.test(file))
    expect(jaCssFile, 'entry-fonts-ja CSS should be emitted').toBeDefined()
    const jaCss = readFileSync(resolve(fontsDir, jaCssFile!), 'utf-8')

    const faceBlocks = jaCss.match(/@font-face\{[^}]+\}/g) ?? []
    expect(faceBlocks.length).toBeGreaterThan(0)

    const notoBlocks = faceBlocks.filter((block) => /Noto (?:Sans|Serif) /.test(block))
    expect(notoBlocks.length).toBeGreaterThan(0)
    for (const block of notoBlocks) {
      expect(block).toContain('font-display:swap')
      expect(block).not.toContain('font-display:block')
    }

    const lineSeedBlocks = faceBlocks.filter((block) => block.includes('LINE Seed JP'))
    expect(lineSeedBlocks.length).toBeGreaterThan(0)
    for (const block of lineSeedBlocks) {
      expect(block).toContain('font-display:block')
    }
  })
})

test('worker includes every lazy module and both localized shells’ dependencies', () => {
  const worker = readFileSync(resolve(DIST, 'sw.js'), 'utf8')
  const assets: string[] = JSON.parse(worker.match(/^const PRECACHE_ASSETS = (.+)$/m)![1])
  for (const path of jsChunks()) expect(assets).toContain('.' + path.slice(DIST.length))
  for (const file of ['index.html', 'ja/index.html']) {
    const html = readFileSync(resolve(DIST, file), 'utf8')
    for (const [, path] of html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)) {
      expect(assets).toContain('.' + path)
    }
  }
  for (const path of assets) expect(existsSync(resolve(DIST, path))).toBe(true)
})
