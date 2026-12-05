import { useI18n } from '../i18n'

export function StartupEntryPreview({ content }: { content: string }) {
  const { t, writing } = useI18n()
  return (
    <div className="startup-entry-preview">
      <p role="status">{t.entry.checkingCachedEntry}</p>
      <textarea className="editor-textarea entry-typography" lang={writing.language} dir="auto" aria-label={t.entry.cachedEntry} value={content} readOnly />
    </div>
  )
}
