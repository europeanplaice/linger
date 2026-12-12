import { useId, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Pencil, X } from 'lucide-react'
import { useI18n } from '../i18n'
import { MAX_MILESTONES, MAX_MILESTONE_BADGES, type Milestone } from '../types'
import { InfoTip } from './InfoTip'

interface Props {
  milestones: Milestone[]
  onAdd?: () => void
  onEdit?: (milestone: Milestone) => void
  onRemove?: (id: string) => void
  onToggleBadge?: (id: string) => void
}

export function MilestoneSettings({ milestones, onAdd, onEdit, onRemove, onToggleBadge }: Props) {
  const { t } = useI18n()
  const [pendingDelete, setPendingDelete] = useState<Milestone | null>(null)
  const milestoneLimitId = useId()
  const badgeLimitId = useId()
  const enabledBadgeCount = milestones.filter(a => a.showBadge !== false).length
  const milestoneLimitReached = milestones.length >= MAX_MILESTONES

  return (
    <div className="settings-section" id="settings-milestones">
      <div className="settings-section-title-row">
        <span className="settings-item-label-group">
          <h4 className="settings-section-title">{t.settings.milestones}</h4>
          <InfoTip text={t.settings.milestonesHelp} />
        </span>
        <span className="settings-milestone-title-actions">
          <span className="settings-milestone-usage">
            {t.settings.milestoneUsage(milestones.length, MAX_MILESTONES)}
          </span>
          {onAdd && (
            <button
              type="button"
              className="settings-milestone-add-btn"
              onClick={onAdd}
              disabled={milestoneLimitReached}
              aria-describedby={milestoneLimitReached ? milestoneLimitId : undefined}
            >
              {t.settings.milestoneAdd}
            </button>
          )}
        </span>
      </div>
      <div className="settings-item settings-item-milestones">
        <div className="settings-milestone-section">
          <div className="settings-milestone-help">
            <span id={milestoneLimitId} className="settings-milestone-limit">
              {t.settings.milestoneRegistrationLimit(MAX_MILESTONES)}
            </span>
            <span id={badgeLimitId} className="settings-milestone-limit">
              {t.settings.milestoneBadgeLimit(MAX_MILESTONE_BADGES)}
            </span>
          </div>
          {milestones.length === 0 ? (
            <span className="settings-milestone-none">{t.settings.milestoneNone}</span>
          ) : (
            <div className="settings-milestone-list">
              <AnimatePresence initial={false}>
                {milestones.map(a => {
                  const badgeEnabled = a.showBadge !== false
                  const badgeLimitReached = !badgeEnabled && enabledBadgeCount >= MAX_MILESTONE_BADGES
                  return (
                    <motion.div
                      key={a.id}
                      layout
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.16 }}
                    >
                      <div className="settings-milestone-row">
                        <div className="settings-milestone-details">
                          <span className="settings-milestone-label">
                            <span className="settings-milestone-emoji">{a.emoji || '🎀'}</span>
                            {a.label}
                            {a.recurring !== false && <span className="settings-milestone-recurring-tag">{t.settings.milestoneRecurring}</span>}
                          </span>
                          <time className="settings-milestone-date" dateTime={a.date}>{a.date}</time>
                        </div>
                        <div className="settings-milestone-actions">
                          {onToggleBadge && (
                            <button
                              type="button"
                              className={`settings-milestone-badge-toggle${badgeEnabled ? ' active' : ''}`}
                              onClick={() => {
                                if (!badgeLimitReached) onToggleBadge(a.id)
                              }}
                              role="switch"
                              aria-checked={badgeEnabled}
                              aria-disabled={badgeLimitReached || undefined}
                              aria-describedby={badgeLimitReached ? badgeLimitId : undefined}
                              aria-label={t.settings.milestoneBadgeLabel}
                            >
                              <span className="settings-milestone-badge-toggle-thumb" />
                              <span className="settings-milestone-badge-label">
                                {t.settings.milestoneBadgeLabel}
                              </span>
                            </button>
                          )}
                          {onEdit && (
                            <button
                              type="button"
                              className="settings-milestone-edit"
                              onClick={() => { setPendingDelete(null); onEdit(a) }}
                              aria-label={t.settings.milestoneEdit(a.label)}
                            >
                              <Pencil size={13} strokeWidth={1.8} aria-hidden="true" />
                            </button>
                          )}
                          {onRemove && (
                            <button
                              type="button"
                              className="settings-milestone-remove"
                              onClick={() => { setPendingDelete(a) }}
                              aria-label={t.settings.milestoneRemove(a.label)}
                            >
                              <X size={14} strokeWidth={1.8} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                        {onRemove && (
                          <AnimatePresence initial={false}>
                            {pendingDelete?.id === a.id && (
                              <motion.div
                                key="confirm"
                                className="settings-milestone-confirm"
                                initial={{ opacity: 0, y: -4 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: -4 }}
                                transition={{ duration: 0.15 }}
                              >
                                <span className="settings-milestone-confirm-text">{t.settings.milestoneDeleteConfirm(a.label)}</span>
                                <span className="settings-milestone-confirm-actions">
                                  <button type="button" className="settings-milestone-confirm-yes" onClick={() => { onRemove(a.id); setPendingDelete(null) }}>{t.settings.milestoneDeleteYes}</button>
                                  <button type="button" className="settings-milestone-confirm-no" onClick={() => setPendingDelete(null)}>{t.settings.milestoneDeleteNo}</button>
                                </span>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        )}
                      </div>
                    </motion.div>
                  )
                })}
              </AnimatePresence>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
