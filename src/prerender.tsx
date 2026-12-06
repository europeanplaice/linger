import { renderToStaticMarkup } from 'react-dom/server'
import { I18nProvider, preloadLanguage, type Language } from './i18n'
import { ja } from './i18n/ja'
import { Landing } from './components/Landing'
import { PasskeyGate } from './components/PasskeyGate'

const noop = () => {}

// The client renders the same Landing as the static HTML served by each URL.
function renderLandingInLanguage(language: Language): string {
  return renderToStaticMarkup(
    <I18nProvider landingLanguage={language}>
      <Landing onSignIn={noop} passkeyGate={
        <PasskeyGate staticPreview busy={false} error={null} setupEmail={null}
          onSetup={noop} onBeginSetup={noop} onCancelSetup={noop} onUnlock={noop} onTryDemo={noop} />
      } />
    </I18nProvider>,
  )
}

export function renderLanding(): string {
  return renderLandingInLanguage('en')
}

export async function renderJapaneseLanding() {
  await preloadLanguage('ja')
  return { markup: renderLandingInLanguage('ja'), copy: ja.landing }
}
