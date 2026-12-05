// Lazily injected entry-font stylesheets, keyed by absolute href. Shared by
// EntryFontStyles (which injects them as soon as the language is known) and
// preloadEntryFonts (which must wait until the @font-face rules exist —
// document.fonts.load() resolves to [] without fetching anything otherwise).
const pending = new Map<string, Promise<void>>()

function resolveHref(stylesheet: string): string {
  return new URL(stylesheet, document.baseURI).href
}

function waitForLink(href: string, link: HTMLLinkElement): Promise<void> {
  const promise = new Promise<void>(resolve => {
    const onLoad = () => { cleanup(); resolve() }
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
      const loaded = Promise.resolve()
      pending.set(href, loaded)
      return loaded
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

/** Test-only: forget cached stylesheet state. */
export function resetEntryFontStylesheetsForTest() {
  pending.clear()
}
