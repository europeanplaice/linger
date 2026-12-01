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
  await waitFor(() => expect(container.querySelector('.save-progress-bar')).toBeNull(), { timeout: 2_000 })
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
    expect(retryS3EntrySync).not.toHaveBeenCalled()
  })

  it('reports unconfirmed if a request succeeded before polling was exhausted', async () => {
    vi.mocked(getS3EntryStatus)
      .mockResolvedValueOnce({ status: 'pending' })
      .mockRejectedValue(new Error('offline'))
    await act(async () => { renderEditor() })
    await act(async () => { await vi.advanceTimersByTimeAsync(27_000) })

    expect(getS3EntryStatus).toHaveBeenCalledTimes(7)
    expect(screen.getByTitle('Not backed up yet — tap to retry').classList.contains('editor-meta-badge--unconfirmed')).toBe(true)
    expect(retryS3EntrySync).not.toHaveBeenCalled()
  })
})
