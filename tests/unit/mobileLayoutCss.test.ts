import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

interface CssRule {
  selector: string
  media: string | null
  declarations: string
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

function parseCssRules(css: string): CssRule[] {
  const src = stripCssComments(css)
  const rules: CssRule[] = []
  const stack: Array<{ kind: 'media' | 'rule'; header: string }> = []
  let buf = ''
  let i = 0

  while (i < src.length) {
    const ch = src[i]
    if (ch === '{') {
      const header = buf.trim().replace(/\s+/g, ' ')
      buf = ''
      if (header.startsWith('@media')) {
        stack.push({ kind: 'media', header })
      } else {
        stack.push({ kind: 'rule', header })
      }
      i += 1
      continue
    }
    if (ch === '}') {
      const top = stack.pop()
      const body = buf.trim()
      buf = ''
      if (top?.kind === 'rule' && !top.header.startsWith('@')) {
        const media = [...stack].reverse().find(item => item.kind === 'media')?.header ?? null
        rules.push({ selector: top.header, media, declarations: body })
      }
      i += 1
      continue
    }
    buf += ch
    i += 1
  }

  return rules
}

function getDeclarations(rules: CssRule[], selectorMatcher: (s: string) => boolean, mediaMatcher: (m: string | null) => boolean): string[] {
  return rules
    .filter(r => selectorMatcher(r.selector) && mediaMatcher(r.media))
    .map(r => r.declarations)
}

function parseZIndex(rules: CssRule[], selectorToken: string): number {
  const matches = rules.filter(r =>
    r.selector.split(',').some(part => part.trim() === selectorToken || part.trim().endsWith(` ${selectorToken}`)),
  )
  const values: number[] = []
  for (const r of matches) {
    const m = r.declarations.match(/\bz-index\s*:\s*(-?\d+)/)
    if (m) values.push(Number(m[1]))
  }
  expect(values.length, `expected z-index rule for ${selectorToken}`).toBeGreaterThan(0)
  return values[values.length - 1]
}

const css = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8')
const rules = parseCssRules(css)
const isMobileMedia = (m: string | null) => m !== null && /max-width\s*:\s*(640|700)px/.test(m)
const isAnyMedia = () => true

describe('mobile layout and viewport CSS invariants', () => {
  it('uses 100dvh (not height: 100%) on mobile .sidebar', () => {
    const sidebarDecls = getDeclarations(rules, s => s === '.sidebar', isMobileMedia).join('\n')
    expect(sidebarDecls).toContain('height: 100dvh')
    expect(sidebarDecls).not.toMatch(/\bheight\s*:\s*100%\s*(;|$)/m)
  })

  it('pins every fullscreen mobile shell and dialog to visualViewport under html[data-vv-pinned]', () => {
    const requiredSelectors = [
      '.app',
      '.sidebar',
      'dialog.settings-dialog',
      'dialog.history-dialog',
      'dialog.recollection-dialog',
    ]

    for (const target of requiredSelectors) {
      const pinnedSelector = `html[data-vv-pinned] ${target}`
      const decls = getDeclarations(
        rules,
        s => s.split(',').map(p => p.trim()).includes(pinnedSelector),
        isMobileMedia,
      ).join('\n')
      expect(decls, `${pinnedSelector} must declare visualViewport top`).toContain('--mobile-visual-viewport-offset-top')
      expect(decls, `${pinnedSelector} must declare visualViewport height`).toContain('--mobile-visual-viewport-height')
    }
  })

  it('gives fullscreen mobile dialogs explicit dvh height, max-height, and zero margin', () => {
    for (const dialog of ['dialog.settings-dialog', 'dialog.history-dialog', 'dialog.recollection-dialog']) {
      const decls = getDeclarations(rules, s => s === dialog, isMobileMedia).join('\n')
      expect(decls, `${dialog} height: 100dvh`).toContain('height: 100dvh')
      expect(decls, `${dialog} max-height: 100dvh`).toContain('max-height: 100dvh')
      expect(decls, `${dialog} margin: 0`).toMatch(/\bmargin\s*:\s*0\b/)
    }
  })

  it('pairs every height/min-height 100vh declaration with a 100dvh override', () => {
    for (const rule of rules) {
      if (/\bmin-height\s*:\s*100vh\b/.test(rule.declarations)) {
        expect(rule.declarations, `${rule.selector} missing min-height: 100dvh`).toMatch(/\bmin-height\s*:\s*100dvh\b/)
      }
      if (/(^|[^-\w])height\s*:\s*100vh\b/.test(rule.declarations)) {
        expect(rule.declarations, `${rule.selector} missing height: 100dvh`).toMatch(/(^|[^-\w])height\s*:\s*100dvh\b/)
      }
    }
  })

  it('keeps mobile editor overlays below the drawer and notifications above it', () => {
    const todayFab = parseZIndex(rules, '.btn-today-fab')
    const timestamp = parseZIndex(rules, '.btn-timestamp')
    const navBanner = parseZIndex(rules, '.editor-nav-banner')
    const overlay = parseZIndex(rules, '.sidebar-overlay')
    const sidebar = parseZIndex(rules, '.sidebar')
    const updateBanner = parseZIndex(rules, '.update-banner')
    const exitBanner = parseZIndex(rules, '.exit-guard-banner')
    const dbNotice = parseZIndex(rules, '.database-notice')

    expect(todayFab).toBeLessThan(overlay)
    expect(timestamp).toBeLessThan(overlay)
    expect(overlay).toBeLessThan(sidebar)
    // Unsaved-navigation confirmation is triggered by tapping another date inside the open drawer.
    expect(sidebar).toBeLessThan(navBanner)
    expect(navBanner).toBeLessThan(updateBanner)
    expect(updateBanner).toBeLessThan(exitBanner)
    expect(exitBanner).toBeLessThan(dbNotice)
  })

  it('lifts mobile fixed bottom banners above --mobile-save-action-space', () => {
    for (const banner of ['.update-banner', '.exit-guard-banner', '.editor-nav-banner']) {
      const decls = getDeclarations(rules, s => s === banner, isMobileMedia).join('\n')
      expect(decls, `${banner} must respect --mobile-save-action-space on mobile`).toContain('--mobile-save-action-space')
    }
    const baseDecls = getDeclarations(rules, s => s === '.sidebar-bottom', isAnyMedia).join('\n')
    expect(baseDecls).toContain('env(safe-area-inset-bottom)')
  })
})
