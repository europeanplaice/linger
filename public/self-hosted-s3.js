const about = document.getElementById('nav-about')
const blog = document.getElementById('nav-blog')
const app = document.getElementById('nav-app')
const buttons = document.querySelectorAll('[data-set-lang]')

function setLanguage(language) {
  const isJapanese = language === 'ja'
  document.documentElement.lang = language
  document.title = isJapanese
    ? '自分のAWS S3バケットへのバックアップ設定 — Linger'
    : 'Bring your own S3 bucket — Linger'
  about.textContent = isJapanese ? '← Lingerについて' : '← About'
  if (blog) blog.textContent = isJapanese ? 'ブログ' : 'Blog'
  app.textContent = isJapanese ? 'アプリを開く' : 'Open app'

  for (const button of buttons) {
    button.classList.toggle('active', button.dataset.setLang === language)
  }
}

const SUPPORTED_LANGUAGES = ['en', 'ja']

function matchBrowserLanguage() {
  const tags = [...(Array.isArray(navigator.languages) ? navigator.languages : []), navigator.language].filter(Boolean)
  for (const tag of tags) {
    const base = String(tag).trim().toLowerCase().split('-')[0]
    if (SUPPORTED_LANGUAGES.includes(base)) return base
  }
  return 'en'
}

const queryLanguage = new URLSearchParams(window.location.search).get('lang')
const browserLanguage = matchBrowserLanguage()
setLanguage(SUPPORTED_LANGUAGES.includes(queryLanguage) ? queryLanguage : browserLanguage)

for (const button of buttons) {
  button.addEventListener('click', () => setLanguage(button.dataset.setLang))
}
