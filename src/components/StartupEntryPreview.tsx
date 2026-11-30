import { useI18n } from '../i18n'

export function StartupEntryPreview({ content }: { content: string }) {
  const { t } = useI18n()
  return (
    <div className="startup-entry-preview">
      <p role="status">{t.entry.checkingCachedEntry}</p>
      <textarea className="editor-textarea" aria-label={t.entry.cachedEntry} value={content} readOnly />
    </div>
  )
}
