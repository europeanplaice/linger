import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EntryEditor } from '../../src/components/EntryEditor'
import { I18nProvider } from '../../src/i18n'
import { getS3EntryStatus, retryS3EntrySync } from '../../src/api/s3Settings'
import { deferred } from '../helpers/deferred'
import type { LoadedDiaryEntry } from '../../src/types'

vi.mock('../../src/api/s3Settings', () => ({
  getS3EntryStatus: vi.fn(),
  retryS3EntrySync: vi.fn(),
}))

const date = '2026-05-01'
const noop = () => {}

function renderEditor(overrides?: Partial<ComponentProps<typeof EntryEditor>>) {
  return render(
    <I18nProvider initialLanguage="en">
      <EntryEditor
        date={date}
        getContent={async () => ({
          entry: { date, content: 'saved content' },
          meta: { id: 'file-1', name: `diary-${date}.md`, version: '1' },
        })}
        onSave={vi.fn()} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
        autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
        pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
        reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
        onExpired={noop}
        {...overrides}
      />
    </I18nProvider>,
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

it('reports a share only after the save that actually included it', async () => {
  vi.useRealTimers()
  vi.mocked(getS3EntryStatus).mockResolvedValue({ status: 'synced' })
  const first = deferred<LoadedDiaryEntry>()
  const saved = (content: string, version: string) => ({
    entry: { date, content },
    meta: { id: 'file-1', name: `diary-${date}.md`, version },
  })
  const onSave = vi.fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(saved('earlier edit\n\nshared text', '3'))
  const onShareAppended = vi.fn()
  const { container } = renderEditor({ onSave, onShareAppended, pendingSharedText: 'shared text' })
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'earlier edit' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(screen.getByRole('button', { name: 'Add to this entry' }))

  await act(async () => { first.resolve(saved('earlier edit', '2')) })
  expect(onShareAppended).not.toHaveBeenCalled()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
  expect(onShareAppended).toHaveBeenCalledExactlyOnceWith(date)
  await waitFor(() => expect(container.querySelector('.save-progress-bar')).toBeNull(), { timeout: 5_000 })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('EntryEditor S3 status polling', () => {
  it('offers a retry when every status request fails', async () => {
    vi.mocked(getS3EntryStatus).mockRejectedValue(new Error('offline'))
    await act(async () => { renderEditor() })
    await act(async () => { await vi.advanceTimersByTimeAsync(27_000) })

    expect(getS3EntryStatus).toHaveBeenCalledTimes(7)
    expect(screen.getByTitle('Couldn’t check backup status — tap to check again').classList.contains('editor-meta-badge--unverified')).toBe(true)
    await act(async () => { screen.getByTitle('Couldn’t check backup status — tap to check again').click() })
    expect(getS3EntryStatus).toHaveBeenCalledTimes(8)
    expect(retryS3EntrySync).not.toHaveBeenCalled()
    expect(retryS3EntrySync).not.toHaveBeenCalled()
  })

  it('stays unverified if a request succeeded before polling was exhausted', async () => {
    vi.mocked(getS3EntryStatus)
      .mockResolvedValueOnce({ status: 'pending' })
      .mockRejectedValue(new Error('offline'))
    await act(async () => { renderEditor() })
    await act(async () => { await vi.advanceTimersByTimeAsync(27_000) })

    expect(getS3EntryStatus).toHaveBeenCalledTimes(7)
    expect(screen.getByTitle('Couldn’t check backup status — tap to check again').classList.contains('editor-meta-badge--unverified')).toBe(true)
    expect(retryS3EntrySync).not.toHaveBeenCalled()
  })

  it('does not flash the AWS badge before disabled resolves when s3BackupEnabled is null', async () => {
    const pendingStatus = deferred<{ status: 'disabled' }>()
    vi.mocked(getS3EntryStatus).mockReturnValueOnce(pendingStatus.promise)
    const { container } = await act(async () => renderEditor({ s3BackupEnabled: null }))

    expect(getS3EntryStatus).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.editor-meta-s3-slot')).toBeNull()

    await act(async () => { pendingStatus.resolve({ status: 'disabled' }) })
    expect(container.querySelector('.editor-meta-s3-slot')).toBeNull()
  })

  it('skips status polling and hides the AWS badge when s3BackupEnabled is false', async () => {
    const { container } = await act(async () => renderEditor({ s3BackupEnabled: false }))

    expect(getS3EntryStatus).not.toHaveBeenCalled()
    expect(container.querySelector('.editor-meta-s3-slot')).toBeNull()
  })

  it('shows the checking AWS badge immediately while pending when s3BackupEnabled is true', async () => {
    const pendingStatus = deferred<{ status: 'synced' }>()
    vi.mocked(getS3EntryStatus).mockReturnValueOnce(pendingStatus.promise)
    await act(async () => renderEditor({ s3BackupEnabled: true }))

    expect(screen.getByTitle('Checking AWS backup status…')).toBeTruthy()
    await act(async () => { pendingStatus.resolve({ status: 'synced' }) })
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()
  })

  it('shows the checking AWS badge immediately on subsequent navigation after S3 is confirmed enabled', async () => {
    const secondStatus = deferred<{ status: 'synced' }>()
    vi.mocked(getS3EntryStatus)
      .mockResolvedValueOnce({ status: 'synced' })
      .mockReturnValueOnce(secondStatus.promise)
    const { rerender } = await act(async () => renderEditor())
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()

    const nextDate = '2026-05-02'
    await act(async () => {
      rerender(
        <I18nProvider initialLanguage="en">
          <EntryEditor
            date={nextDate}
            getContent={async () => ({
              entry: { date: nextDate, content: 'next content' },
              meta: { id: 'file-2', name: `diary-${nextDate}.md`, version: '2' },
            })}
            onSave={vi.fn()} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
            autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
            pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
            reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
            onExpired={noop}
          />
        </I18nProvider>,
      )
    })

    expect(screen.getByTitle('Checking AWS backup status…')).toBeTruthy()
    await act(async () => { secondStatus.resolve({ status: 'synced' }) })
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()
  })
})
