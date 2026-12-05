import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@github/relative-time-element'
import './fonts/base.css'
import './styles.css'
import App from './App.tsx'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import { registerServiceWorker } from './registerServiceWorker.ts'
import { preloadLanguage, readStoredLanguage } from './i18n.tsx'
import { landingPaths } from './landingPaths'
import { readStoredFont } from './hooks/useFont'
import { resolveWritingLanguage } from './hooks/useWritingLanguage'
import { getActiveEntryFontStylesheets } from './fonts/entryFontRegions'
import { ensureEntryFontStylesheet } from './fonts/entryFontStylesheets'

registerServiceWorker()

const path = window.location.pathname
const landingLanguage = path === landingPaths.ja || path === '/ja' ? 'ja' : 'en'

function preloadInitialEntryFonts(): Promise<void> {
  let hadSession = false
  try { hadSession = localStorage.getItem('linger_had_session') === 'true' } catch { /* ignore */ }
  const uiLanguage = hadSession ? readStoredLanguage() : landingLanguage
  const stylesheets = getActiveEntryFontStylesheets(
    uiLanguage,
    resolveWritingLanguage(),
    hadSession && readStoredFont() !== 'system',
  )
  if (stylesheets.length === 0) return Promise.resolve()

  let timer: ReturnType<typeof setTimeout> | undefined
  const loads = Promise.allSettled(stylesheets.map(ensureEntryFontStylesheet)).then(() => {})
  const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, 300) })
  return Promise.race([loads, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function mountApp() {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <App landingLanguage={landingLanguage} />
      </ErrorBoundary>
    </StrictMode>,
  )
}

void Promise.allSettled([preloadLanguage(), preloadLanguage(landingLanguage), preloadInitialEntryFonts()]).then(mountApp)
