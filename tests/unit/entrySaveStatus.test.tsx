import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SaveActionSlot, SaveStatusSlot, SyncBadgesSlot } from '../../src/components/EntrySaveStatus'

afterEach(() => {
  cleanup()
})

describe('EntrySaveStatus transitions', () => {
  it('transitions SyncBadgesSlot from pending write to synced with Drive status label', () => {
    const baseProps = {
      showDriveBadge: true,
      showLocalBadge: false,
      showS3Badge: false,
      driveBadgeLabel: 'Syncing to Google Drive…',
      driveStatus: '',
      driveBadgeStatus: 'pending' as const,
      driveBadgeDirection: 'write' as const,
      justSaved: false,
      s3Status: null,
      s3BadgeLabel: '',
      s3Retryable: false,
      s3Retrying: false,
      s3PollDirection: 'read' as const,
      onS3Retry: vi.fn(),
      reducedMotion: true,
      syncEnterDelay: 0,
    }

    const { container, rerender } = render(<SyncBadgesSlot {...baseProps} />)
    expect(container.querySelectorAll('.editor-meta-badge-status-svg')).toHaveLength(1)
    expect(container.querySelector('.editor-drive-status')).toBeNull()

    rerender(
      <SyncBadgesSlot
        {...baseProps}
        driveBadgeLabel="Saved to Google Drive"
        driveStatus="Saved to Drive"
        driveBadgeStatus="synced"
        driveBadgeDirection={undefined}
        justSaved
      />,
    )

    expect(container.querySelector('.editor-meta-badge--just-saved')).not.toBeNull()
    expect(container.querySelector('.editor-meta-badge-status--synced')).not.toBeNull()
    expect(container.querySelectorAll('.editor-meta-badge-status-svg')).toHaveLength(1)
    expect(container.querySelector('.editor-drive-status')?.textContent).toBe('Saved to Drive')
  })

  it('transitions SaveStatusSlot within offline phase when draft becomes saved', () => {
    const { container, rerender } = render(
      <SaveStatusSlot
        savePhase="offline"
        saveStatusText="Waiting to sync"
        saveAction={null}
        offlineSaved={false}
        reducedMotion
        enterDelay={0}
      />,
    )

    expect(container.querySelector('.editor-save-dot--offline')).not.toBeNull()
    expect(container.querySelector('.editor-save-device')).toBeNull()
    expect(screen.getByText('Waiting to sync')).toBeTruthy()

    rerender(
      <SaveStatusSlot
        savePhase="offline"
        saveStatusText="Draft saved (not synced)"
        saveAction={null}
        offlineSaved
        reducedMotion
        enterDelay={0}
      />,
    )

    expect(container.querySelector('.editor-save-device')).not.toBeNull()
    expect(container.querySelector('.editor-save-device-verified')).not.toBeNull()
    expect(screen.getByText('Draft saved (not synced)')).toBeTruthy()
  })

  it('renders folder icon in localMode and cloud icon otherwise for SaveActionSlot', () => {
    const { container, rerender } = render(
      <SaveActionSlot
        saveAction="save"
        autoSave={false}
        localMode
        isMac={false}
        label="Save"
        onAction={vi.fn()}
        reducedMotion
        enterDelay={0}
      />,
    )

    expect(container.querySelector('svg.lucide-folder')).not.toBeNull()
    expect(container.querySelector('svg.lucide-cloud-upload')).toBeNull()

    rerender(
      <SaveActionSlot
        saveAction="save"
        autoSave={false}
        localMode={false}
        isMac={false}
        label="Save"
        onAction={vi.fn()}
        reducedMotion
        enterDelay={0}
      />,
    )

    expect(container.querySelector('svg.lucide-cloud-upload')).not.toBeNull()
    expect(container.querySelector('svg.lucide-folder')).toBeNull()
  })
})
