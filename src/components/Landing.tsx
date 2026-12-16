import { useEffect, type ReactNode } from 'react'
import { useI18n } from '../i18n'
import { LoginScreen } from './LoginScreen'
import { DeploymentVerification } from './DeploymentVerification'
import type { AuthErrorCode, GoogleConnection } from '../hooks/useAuth'

interface Props {
  passkeyGate?: ReactNode
  onSignIn: () => void
  onLockVault?: () => void
  onUseAnotherAccount?: () => void
  onRetry?: () => void
  tokenExpired?: boolean
  authResolved?: boolean
  authError?: AuthErrorCode | null
  onDismissAuthError?: () => void
  googleConnection?: GoogleConnection
  onRetryConnection?: () => void
  signingIn?: boolean
  email?: string | null
  rememberDevicePrompt?: ReactNode
}

// Also rendered at build time for the English and Japanese landing pages.
export function Landing({ passkeyGate, onLockVault, onSignIn, onUseAnotherAccount, onRetry, tokenExpired, authResolved, authError, onDismissAuthError, googleConnection, onRetryConnection, signingIn, email, rememberDevicePrompt }: Props) {
  const { t, setTitleOverride } = useI18n()
  const l = t.landing

  useEffect(() => {
    setTitleOverride(l.pageTitle)
    document.querySelector('meta[name="description"]')?.setAttribute('content', l.metaDescription)
    return () => {
      setTitleOverride(null)
    }
  }, [l.pageTitle, l.metaDescription, setTitleOverride])

  return (
    <div className="landing">
      <main>
        {passkeyGate ?? <LoginScreen
          as="section"
          onSignIn={onSignIn}
          onLockVault={onLockVault}
          onUseAnotherAccount={onUseAnotherAccount}
          onRetry={onRetry}
          tokenExpired={tokenExpired}
          authResolved={authResolved}
          authError={authError}
          onDismissAuthError={onDismissAuthError}
          googleConnection={googleConnection}
          onRetryConnection={onRetryConnection}
          signingIn={signingIn}
          email={email}
        />}
        {rememberDevicePrompt}

        <div className="landing-content">
          <section className="landing-shots" id="screenshots" aria-label={l.shotsAriaLabel}>
            <figure>
              <img
                src="/screenshots/editor.png"
                width={1280}
                height={820}
                fetchPriority="high"
                decoding="async"
                alt={l.shotEditorAlt}
              />
              <figcaption>{l.shotEditorCaption}</figcaption>
            </figure>
            <figure>
              <img
                src="/screenshots/search.png"
                width={1280}
                height={820}
                loading="lazy"
                decoding="async"
                alt={l.shotSearchAlt}
              />
              <figcaption>{l.shotSearchCaption}</figcaption>
            </figure>
            <div className="landing-shots-mobile">
              <figure>
                <img
                  src="/screenshots/mobile-editor.png"
                  width={390}
                  height={844}
                  loading="lazy"
                  decoding="async"
                  alt={l.shotMobileEditorAlt}
                />
              </figure>
              <figure>
                <img
                  src="/screenshots/mobile-calendar.png"
                  width={390}
                  height={844}
                  loading="lazy"
                  decoding="async"
                  alt={l.shotMobileCalendarAlt}
                />
              </figure>
            </div>
            <p className="landing-shots-caption">{l.shotMobileCaption}</p>
          </section>

        <section id="about">
          <h2>{l.whatIsTitle}</h2>
          <p>{l.whatIsBody1}</p>
        </section>

        <section>
          <h2>{l.featuresTitle}</h2>
          <ul>
            {l.features.map(feature => (
              <li key={feature}>{feature}</li>
            ))}
          </ul>
        </section>

        <section>
          <h2>{l.privacyTitle}</h2>
          <p>{l.privacySummary}</p>
          <p>
            {l.privacyPolicyPrefix}
            <a href="/privacy">{l.privacyPolicyLink}</a>
            {l.privacyPolicySuffix}
          </p>
        </section>

        <section id="faq">
          <h2>{l.faqTitle}</h2>
          <dl className="landing-faq">
            {l.faqs.map((item, idx) => (
              <div key={item.q} className="landing-faq-item">
                <dt>{item.q}</dt>
                <dd>
                  {item.a}
                  {idx === 2 && (
                    <>
                      {' '}
                      <a href="/blog/plain-text-diary-in-google-drive">{l.faqArchitectureLinkText}</a>.
                    </>
                  )}
                  {idx === 4 && (
                    <>
                      {' '}
                      <a href="/self-hosted-s3">{l.faqS3GuideLinkText}</a>.
                    </>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="landing-cta">
          <h2>{l.ctaTitle}</h2>
          <p>{l.ctaDescription}</p>
          <a className="landing-cta-btn" href="#top">{l.ctaButton}</a>
        </section>
        </div>
      </main>

      <div className="landing-footer-container">
        <footer className="landing-footer">
          <DeploymentVerification />
          <div className="landing-footer-links">
            <a href="/blog/">{t.login.blog}</a>
            <a href="/privacy">{t.login.privacyPolicy}</a>
            <a href="/terms-of-service">{t.login.termsOfService}</a>
            <a href="https://github.com/europeanplaice/linger" target="_blank" rel="noopener noreferrer">
              GitHub
            </a>
          </div>
        </footer>
      </div>
    </div>
  )
}
