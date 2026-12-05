// Lazily injected entry-font stylesheets, keyed by absolute href. Shared by
// EntryFontStyles (which injects them as soon as the language is known) and
// preloadEntryFonts (which must wait until the @font-face rules exist —
// document.fonts.load() resolves to [] without fetching anything otherwise).
export const FONT_STYLESHEET_WAIT_MS = 1500

const pending = new Map<string, Promise<void>>()
const loaded = new Set<string>()

function resolveHref(stylesheet: string): string {
  return new URL(stylesheet, document.baseURI).href
}

function waitForLink(href: string, link: HTMLLinkElement): Promise<void> {
  const promise = new Promise<void>(resolve => {
    const onLoad = () => { cleanup(); loaded.add(href); resolve() }
    const onError = () => {
      cleanup()
      // Allow a later call (e.g. on the `online` event) to retry.
      link.remove()
      if (pending.get(href) === promise) pending.delete(href)
      resolve()
    }
    const cleanup = () => {
      link.removeEventListener('load', onLoad)
      link.removeEventListener('error', onError)
    }
    link.addEventListener('load', onLoad)
    link.addEventListener('error', onError)
  })
  pending.set(href, promise)
  return promise
}

export function isEntryFontStylesheetLoaded(stylesheet: string): boolean {
  if (typeof document === 'undefined') return true
  const href = resolveHref(stylesheet)
  if (loaded.has(href)) return true
  const existing = Array.from(document.querySelectorAll<HTMLLinkElement>('link[data-entry-fonts]'))
    .find(link => link.href === href)
  if (existing?.sheet) {
    loaded.add(href)
    return true
  }
  return false
}

export function areEntryFontStylesheetsLoaded(stylesheets: readonly string[]): boolean {
  return stylesheets.every(isEntryFontStylesheetLoaded)
}

/**
 * Injects the stylesheet if needed and resolves once it has loaded (or failed).
 * Never rejects. Idempotent per href.
 */
export function ensureEntryFontStylesheet(stylesheet: string): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve()
  const href = resolveHref(stylesheet)
  const inFlight = pending.get(href)
  if (inFlight) return inFlight

  const existing = Array.from(document.querySelectorAll<HTMLLinkElement>('link[data-entry-fonts]'))
    .find(link => link.href === href)
  if (existing) {
    if (existing.sheet) {
      loaded.add(href)
      const done = Promise.resolve()
      pending.set(href, done)
      return done
    }
    return waitForLink(href, existing)
  }

  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = href
  link.dataset.entryFonts = ''
  const promise = waitForLink(href, link)
  document.head.appendChild(link)
  return promise
}

export function ensureEntryFontStylesheets(stylesheets: readonly string[], timeoutMs = 0): Promise<void> {
  if (stylesheets.length === 0) return Promise.resolve()
  const loads = Promise.allSettled(stylesheets.map(ensureEntryFontStylesheet)).then(() => {})
  if (timeoutMs <= 0) return loads

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, timeoutMs)
  })
  return Promise.race([loads, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

/** Test-only: forget cached stylesheet state. */
export function resetEntryFontStylesheetsForTest() {
  pending.clear()
  loaded.clear()
}
