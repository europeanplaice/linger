import { Fragment } from 'react'
import { useI18n } from '../i18n'
import { landingPaths } from '../landingPaths'

const languages = [
  { code: 'en', label: 'EN', href: landingPaths.en },
  { code: 'ja', label: '日本語', href: landingPaths.ja },
] as const

export function LoginLanguageSwitcher({ disabled }: { disabled?: boolean }) {
  const { language, landingLanguage, setLanguage } = useI18n()

  return (
    <div className="login-lang-toggle">
      {languages.map(({ code, label, href }, index) => (
        <Fragment key={code}>
          {index > 0 && <span aria-hidden="true">·</span>}
          {landingLanguage ? (
            <a href={href} lang={code} hrefLang={code} aria-current={language === code ? 'page' : undefined}>
              {label}
            </a>
          ) : (
            <button type="button" lang={code} disabled={disabled} aria-pressed={language === code} onClick={() => setLanguage(code)}>
              {label}
            </button>
          )}
        </Fragment>
      ))}
    </div>
  )
}
