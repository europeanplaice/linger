import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AnimatePresence } from 'motion/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LOCAL_STATUS_LABEL_VISIBLE_MS,
  SaveActionSlot,
  SaveStatusSlot,
  SyncBadgesSlot,
} from '../../src/components/EntrySaveStatus'

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('EntrySaveStatus transitions', () => {
  it.each(['local', 'drive'] as const)('shows the compact %s saved icon at 15px', destination => {
    const { container } = render(
      <SaveStatusSlot
        savePhase="saved"
        savedDestination={destination}
        saveStatusText="Saved"
        saveAction={null}
        reducedMotion
        enterDelay={0}
      />,
    )
    const icon = container.querySelector(destination === 'local' ? 'svg.lucide-folder' : 'svg[viewBox="0 0 87.3 78"]')
    expect(icon?.getAttribute('width')).toBe('15')
    expect(icon?.getAttribute('height')).toBe('15')
    expect(container.querySelectorAll('.editor-saved-drive .editor-save-device-verified svg')).toHaveLength(destination === 'drive' ? 1 : 0)
  })

  it('transitions SyncBadgesSlot from pending write to synced with Drive status label', async () => {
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

    rerender(
      <SyncBadgesSlot
        {...baseProps}
        driveBadgeLabel="Saved to Google Drive"
        driveStatus=""
        driveBadgeStatus="synced"
        driveBadgeDirection={undefined}
        justSaved={false}
      />,
    )

    await waitFor(() => expect(container.querySelector('.editor-drive-status')).toBeNull())
    expect(container.querySelector('.editor-meta-badge-status--synced')).not.toBeNull()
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
    expect(container.querySelector('.editor-save-device-icon--desktop.lucide-monitor')).not.toBeNull()
    expect(container.querySelector('.editor-save-device-icon--mobile.lucide-smartphone')).not.toBeNull()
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

  it('preserves own phase class on exiting SaveStatusSlot during local -> saving transition', () => {
    const { container, rerender } = render(
      <AnimatePresence>
        <SaveStatusSlot
          key="local"
          savePhase="local"
          saveStatusText="Draft saved (not synced)"
          saveAction="save"
          reducedMotion={false}
          enterDelay={0}
        />
      </AnimatePresence>,
    )

    expect(container.querySelector('.editor-save-status-slot--local')).not.toBeNull()

    rerender(
      <AnimatePresence>
        <SaveStatusSlot
          key="saving"
          savePhase="saving"
          saveStatusText="Saving to Drive…"
          saveAction={null}
          reducedMotion={false}
          enterDelay={0.08}
        />
      </AnimatePresence>,
    )

    const exitingSlot = container.querySelector('.editor-save-status-slot--exiting')
    const enteringSlot = container.querySelector('.editor-save-status-slot--saving')
    expect(exitingSlot).not.toBeNull()
    expect(exitingSlot?.classList.contains('editor-save-status-slot--local')).toBe(true)
    expect(exitingSlot?.getAttribute('data-phase')).toBe('local')
    expect(enteringSlot).not.toBeNull()
    expect(enteringSlot?.classList.contains('editor-save-status-slot--exiting')).toBe(false)
    expect(enteringSlot?.getAttribute('data-phase')).toBe('saving')
  })

  it('crossfades SaveStatusSlot when transitioning from Draft saved (not synced) to Saved on device', () => {
    const { container, rerender } = render(
      <AnimatePresence>
        <SaveStatusSlot
          key="local"
          savePhase="local"
          saveStatusText="Draft saved (not synced)"
          saveAction="save"
          reducedMotion={false}
          enterDelay={0}
        />
      </AnimatePresence>,
    )

    rerender(
      <AnimatePresence>
        <SaveStatusSlot
          key="local-committed"
          savePhase="local"
          saveStatusText="Saved on device"
          saveAction={null}
          reducedMotion={false}
          enterDelay={0.07}
        />
      </AnimatePresence>,
    )

    const exitingSlot = container.querySelector('.editor-save-status-slot--exiting')
    const slots = container.querySelectorAll('.editor-save-status-slot')
    expect(slots).toHaveLength(2)
    expect(exitingSlot?.textContent).toBe('Draft saved (not synced)')
    expect(exitingSlot?.classList.contains('editor-save-status-slot--local')).toBe(true)
    const enteringSlot = Array.from(slots).find(el => !el.classList.contains('editor-save-status-slot--exiting'))
    expect(enteringSlot?.textContent).toBe('Saved on device')
    expect(enteringSlot?.classList.contains('editor-save-status-slot--local')).toBe(true)
  })

  it('animates S3 badge exit via inner AnimatePresence when Drive badge stays mounted', async () => {
    const props = {
      showDriveBadge: true,
      showLocalBadge: false,
      showS3Badge: true,
      driveBadgeLabel: 'Saved to Google Drive',
      driveStatus: '',
      driveBadgeStatus: 'synced' as const,
      justSaved: false,
      s3Status: 'synced' as const,
      s3BadgeLabel: 'Backed up to S3',
      s3Retryable: false,
      s3Retrying: false,
      s3PollDirection: 'read' as const,
      onS3Retry: vi.fn(),
      reducedMotion: true,
      syncEnterDelay: 0,
    }

    const { container, rerender } = render(<SyncBadgesSlot {...props} />)
    expect(container.querySelector('.editor-meta-s3-slot')).not.toBeNull()

    rerender(<SyncBadgesSlot {...props} showS3Badge={false} s3Status={null} />)

    // Inner AnimatePresence keeps the exiting S3 slot briefly while fading out, then unmounts it.
    expect(container.querySelector('.editor-meta-s3-slot')).not.toBeNull()
    await waitFor(() => expect(container.querySelector('.editor-meta-s3-slot')).toBeNull())
    expect(container.querySelector('.editor-meta-drive-slot')).not.toBeNull()
  })
})

describe('SaveStatusSlot local auto-collapse', () => {
  it('collapses local label to icon pill after delay while keeping DOM text', () => {
    vi.useFakeTimers()
    const { container } = render(
      <SaveStatusSlot
        savePhase="local"
        saveStatusText="下書き保存済（未同期）"
        saveAction="save"
        reducedMotion
        enterDelay={0}
      />,
    )

    const slot = container.querySelector('.editor-save-status-slot')
    expect(slot?.getAttribute('data-collapsed')).toBeNull()
    expect(screen.getByText('下書き保存済（未同期）')).toBeTruthy()
    expect(container.querySelector('.editor-save-device')).not.toBeNull()

    act(() => {
      vi.advanceTimersByTime(LOCAL_STATUS_LABEL_VISIBLE_MS - 1)
    })
    expect(slot?.getAttribute('data-collapsed')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(slot?.getAttribute('data-collapsed')).toBe('true')
    expect(screen.getByText('下書き保存済（未同期）')).toBeTruthy()
    expect(container.querySelector('.editor-save-device')).not.toBeNull()
  })

  it('expands on click and collapses again on Escape or second click', () => {
    vi.useFakeTimers()
    const { container } = render(
      <SaveStatusSlot
        savePhase="local"
        saveStatusText="下書き保存済（未同期）"
        saveAction="save"
        reducedMotion
        enterDelay={0}
      />,
    )

    const slot = container.querySelector('.editor-save-status-slot')!
    const button = container.querySelector('button.editor-save-status-inner')!

    act(() => {
      vi.advanceTimersByTime(LOCAL_STATUS_LABEL_VISIBLE_MS)
    })
    expect(slot.getAttribute('data-collapsed')).toBe('true')

    fireEvent.click(button)
    expect(slot.getAttribute('data-expanded')).toBe('true')
    expect(slot.getAttribute('data-collapsed')).toBeNull()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(slot.getAttribute('data-expanded')).toBeNull()
    expect(slot.getAttribute('data-collapsed')).toBe('true')

    fireEvent.click(button)
    expect(slot.getAttribute('data-expanded')).toBe('true')
    fireEvent.click(button)
    expect(slot.getAttribute('data-expanded')).toBeNull()
    expect(slot.getAttribute('data-collapsed')).toBe('true')
  })

  it('keeps label visible when timer fires while expanded until dismissed', () => {
    vi.useFakeTimers()
    const { container } = render(
      <SaveStatusSlot
        savePhase="local"
        saveStatusText="下書き保存済（未同期）"
        saveAction="save"
        reducedMotion
        enterDelay={0}
      />,
    )

    const slot = container.querySelector('.editor-save-status-slot')!
    const button = container.querySelector('button.editor-save-status-inner')!

    fireEvent.click(button)
    expect(slot.getAttribute('data-expanded')).toBe('true')

    act(() => {
      vi.advanceTimersByTime(LOCAL_STATUS_LABEL_VISIBLE_MS)
    })
    expect(slot.getAttribute('data-collapsed')).toBeNull()
    expect(slot.getAttribute('data-expanded')).toBe('true')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(slot.getAttribute('data-collapsed')).toBe('true')
  })

  it('resets collapse timer when saveStatusText changes within local phase', () => {
    vi.useFakeTimers()
    const { container, rerender } = render(
      <SaveStatusSlot
        savePhase="local"
        saveStatusText="下書き保存済（未同期）"
        saveAction="save"
        reducedMotion
        enterDelay={0}
      />,
    )

    const slot = container.querySelector('.editor-save-status-slot')!
    act(() => {
      vi.advanceTimersByTime(LOCAL_STATUS_LABEL_VISIBLE_MS - 500)
    })
    expect(slot.getAttribute('data-collapsed')).toBeNull()

    rerender(
      <SaveStatusSlot
        savePhase="local"
        saveStatusText="端末に保存済み"
        saveAction={null}
        reducedMotion
        enterDelay={0}
      />,
    )

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(slot.getAttribute('data-collapsed')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(LOCAL_STATUS_LABEL_VISIBLE_MS - 1000)
    })
    expect(slot.getAttribute('data-collapsed')).toBe('true')
  })

  it('never collapses urgent or offline phases', () => {
    vi.useFakeTimers()
    const { container, rerender } = render(
      <SaveStatusSlot
        savePhase="local"
        saveStatusText="下書き保存済（未同期）"
        saveAction="save"
        reducedMotion
        enterDelay={0}
      />,
    )

    const slot = container.querySelector('.editor-save-status-slot')!
    act(() => {
      vi.advanceTimersByTime(LOCAL_STATUS_LABEL_VISIBLE_MS)
    })
    expect(slot.getAttribute('data-collapsed')).toBe('true')

    rerender(
      <SaveStatusSlot
        savePhase="error"
        saveStatusText="保存できませんでした"
        saveAction="retry"
        reducedMotion
        enterDelay={0}
      />,
    )
    expect(slot.getAttribute('data-collapsed')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(LOCAL_STATUS_LABEL_VISIBLE_MS)
    })
    expect(slot.getAttribute('data-collapsed')).toBeNull()

    rerender(
      <SaveStatusSlot
        savePhase="offline"
        saveStatusText="端末のみに保存・手動保存"
        saveAction="save"
        offlineSaved
        reducedMotion
        enterDelay={0}
      />,
    )
    act(() => {
      vi.advanceTimersByTime(LOCAL_STATUS_LABEL_VISIBLE_MS)
    })
    expect(slot.getAttribute('data-collapsed')).toBeNull()
  })

  it('renders distinct S3 status icons and conflict class for unconfirmed, unverified, and conflict', async () => {
    const baseProps = {
      showDriveBadge: false,
      showLocalBadge: false,
      showS3Badge: true,
      driveBadgeLabel: '',
      driveStatus: '',
      justSaved: false,
      s3BadgeLabel: 'S3 status',
      s3Retryable: true,
      s3Retrying: false,
      s3PollDirection: 'read' as const,
      onS3Retry: vi.fn(),
      reducedMotion: true,
      syncEnterDelay: 0,
    }

    const { container, rerender } = render(<SyncBadgesSlot {...baseProps} s3Status="unconfirmed" />)
    expect(container.querySelector('[data-status-icon="unconfirmed"]')).not.toBeNull()
    expect(container.querySelector('.editor-meta-badge-status--conflict')).toBeNull()

    rerender(<SyncBadgesSlot {...baseProps} s3Status="unverified" s3Conflict={false} />)
    await waitFor(() => {
      expect(container.querySelector('[data-status-icon="unverified"]')).not.toBeNull()
    })
    expect(container.querySelector('.editor-meta-badge-status--conflict')).toBeNull()

    rerender(<SyncBadgesSlot {...baseProps} s3Status="unverified" s3Conflict />)
    await waitFor(() => {
      expect(container.querySelector('[data-status-icon="conflict"]')).not.toBeNull()
    })
    expect(container.querySelector('.editor-meta-badge-status--conflict')).not.toBeNull()
  })
})

