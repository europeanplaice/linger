import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@github/relative-time-element'
import './fonts/base.css'
import './styles.css'
import App from './App.tsx'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import { registerServiceWorker } from './registerServiceWorker.ts'
import { preloadLanguage } from './i18n.tsx'
import { landingPaths } from './landingPaths'

registerServiceWorker()

const path = window.location.pathname
const landingLanguage = path === landingPaths.ja || path === '/ja' ? 'ja' : 'en'

function mountApp() {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <App landingLanguage={landingLanguage} />
      </ErrorBoundary>
    </StrictMode>,
  )
}

void Promise.allSettled([preloadLanguage(), preloadLanguage(landingLanguage)]).then(mountApp)
