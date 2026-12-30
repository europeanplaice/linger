import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEntryBackupStatus } from '../../src/hooks/useEntryBackupStatus'
import { EntryEditor } from '../../src/components/EntryEditor'
import { I18nProvider } from '../../src/i18n'
import { getS3EntryStatus, hasSyncedS3EntryStatus, retryS3EntrySync } from '../../src/api/s3Settings'
import { deferred } from '../helpers/deferred'
import type { LoadedDiaryEntry } from '../../src/types'

vi.mock('../../src/api/s3Settings', () => ({
  getS3EntryStatus: vi.fn(),
  hasSyncedS3EntryStatus: vi.fn(() => false),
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

it('keeps an active save-scoped pending poll intact when a silent refreshSignal arrives', async () => {
  vi.useRealTimers()
  const modifiedTime = new Date().toISOString()
  let latestEntry: LoadedDiaryEntry = {
    entry: { date, content: 'brand new entry' },
    meta: { id: 'file-created-1', name: `diary-${date}.txt`, version: '1', modifiedTime },
  }
  vi.mocked(hasSyncedS3EntryStatus).mockReturnValue(false)
  vi.mocked(getS3EntryStatus).mockImplementation(async (_d, _v, since) => {
    return since ? { status: 'pending' } : { status: 'unverified' }
  })
  const onSave = vi.fn().mockImplementation(async (_d: string, content: string) => {
    latestEntry = {
      entry: { date, content },
      meta: { id: 'file-created-1', name: `diary-${date}.txt`, version: '1', modifiedTime },
    }
    return latestEntry
  })
  const makeEditor = (refreshSignal: number) => (
    <I18nProvider initialLanguage="en">
      <EntryEditor
        date={date}
        getContent={async () => latestEntry}
        onSave={onSave} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
        autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
        pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
        reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
        onExpired={noop} s3BackupEnabled refreshSignal={refreshSignal}
      />
    </I18nProvider>
  )

  const { rerender } = render(makeEditor(0))
  const textarea = await screen.findByRole('textbox')
  fireEvent.change(textarea, { target: { value: 'brand new entry updated' } })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  })
  const callsAfterSave = vi.mocked(getS3EntryStatus).mock.calls.length
  expect(await screen.findByTitle('Syncing to AWS…')).toBeTruthy()

  // Simulate S3_STATUS_UPDATED triggering refreshSignal while the save poll is pending.
  await act(async () => { rerender(makeEditor(1)) })
  expect(vi.mocked(getS3EntryStatus).mock.calls.length).toBe(callsAfterSave)
  expect(screen.getByTitle('Syncing to AWS…')).toBeTruthy()
  expect(screen.queryByTitle('Couldn’t check backup status — tap to check again')).toBeNull()
})

it('carries recent save since into silent refresh rechecks when s3Status is not pending', async () => {
  vi.useRealTimers()
  const modifiedTime = new Date().toISOString()
  let latestEntry: LoadedDiaryEntry = {
    entry: { date, content: 'brand new entry' },
    meta: { id: 'file-created-2', name: `diary-${date}.txt`, version: '1', modifiedTime },
  }
  vi.mocked(hasSyncedS3EntryStatus).mockReturnValue(false)
  vi.mocked(getS3EntryStatus)
    .mockResolvedValueOnce({ status: 'synced' })
    .mockResolvedValueOnce({ status: 'unverified' })
    .mockResolvedValueOnce({ status: 'synced' })
  const onSave = vi.fn().mockImplementation(async (_d: string, content: string) => {
    latestEntry = {
      entry: { date, content },
      meta: { id: 'file-created-2', name: `diary-${date}.txt`, version: '1', modifiedTime },
    }
    return latestEntry
  })
  const makeEditor = (refreshSignal: number) => (
    <I18nProvider initialLanguage="en">
      <EntryEditor
        date={date}
        getContent={async () => latestEntry}
        onSave={onSave} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
        autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
        pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
        reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
        onExpired={noop} s3BackupEnabled refreshSignal={refreshSignal}
      />
    </I18nProvider>
  )

  const { rerender } = render(makeEditor(0))
  const textarea = await screen.findByRole('textbox')
  fireEvent.change(textarea, { target: { value: 'brand new entry edited' } })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  })
  expect(await screen.findByTitle('Couldn’t check backup status — tap to check again')).toBeTruthy()

  await act(async () => { rerender(makeEditor(1)) })
  await waitFor(() => expect(screen.getByTitle('Backed up to AWS')).toBeTruthy())
  const lastCall = vi.mocked(getS3EntryStatus).mock.calls.at(-1)
  expect(lastCall?.[2]).toBe(modifiedTime)
})

it('automatically reloads once to recover from a same-file Drive version drift (staleVersion)', async () => {
  vi.useRealTimers()
  let remoteVersion = '1'
  vi.mocked(hasSyncedS3EntryStatus).mockReturnValue(false)
  vi.mocked(getS3EntryStatus).mockImplementation(async (_d, version) => {
    if (version === '1') return { status: 'unverified', staleVersion: true }
    return { status: 'synced' }
  })

  render(
    <I18nProvider initialLanguage="en">
      <EntryEditor
        date={date}
        getContent={async () => {
          const entry = {
            entry: { date, content: 'created entry' },
            meta: { id: 'file-drift-1', name: `diary-${date}.txt`, version: remoteVersion },
          }
          // After initial v1 load, Drive advances metadata version to v2.
          remoteVersion = '2'
          return entry
        }}
        onSave={vi.fn()} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
        autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
        pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
        reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
        onExpired={noop} s3BackupEnabled
      />
    </I18nProvider>,
  )

  await waitFor(() => expect(screen.getByTitle('Backed up to AWS')).toBeTruthy())
  expect(vi.mocked(getS3EntryStatus).mock.calls.map(c => c[1])).toEqual(['1', '2'])
})

it('does not auto-reload staleVersion while the user has unsaved edits', async () => {
  vi.useRealTimers()
  let loads = 0
  const pendingStatus = deferred<{ status: 'unverified'; staleVersion: true }>()
  vi.mocked(hasSyncedS3EntryStatus).mockReturnValue(false)
  vi.mocked(getS3EntryStatus).mockReturnValueOnce(pendingStatus.promise)

  render(
    <I18nProvider initialLanguage="en">
      <EntryEditor
        date={date}
        getContent={async () => {
          loads++
          return {
            entry: { date, content: 'initial text' },
            meta: { id: 'file-drift-2', name: `diary-${date}.txt`, version: '1' },
          }
        }}
        onSave={vi.fn()} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
        autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
        pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
        reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
        onExpired={noop} s3BackupEnabled
      />
    </I18nProvider>,
  )

  const textarea = await screen.findByRole('textbox')
  fireEvent.change(textarea, { target: { value: 'unsaved local edit' } })
  await act(async () => {
    pendingStatus.resolve({ status: 'unverified', staleVersion: true })
  })
  expect(loads).toBe(1)
  expect((textarea as HTMLTextAreaElement).value).toBe('unsaved local edit')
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

  it('reuses a freshly verified synced status when revisiting an entry within TTL and rechecks after expiry', async () => {
    const entries: Record<string, LoadedDiaryEntry> = {
      '2026-05-01': { entry: { date: '2026-05-01', content: 'first' }, meta: { id: 'file-1', name: 'diary-2026-05-01.md', version: '1' } },
      '2026-05-02': { entry: { date: '2026-05-02', content: 'second' }, meta: { id: 'file-2', name: 'diary-2026-05-02.md', version: '2' } },
    }
    vi.mocked(getS3EntryStatus).mockResolvedValue({ status: 'synced' })
    const makeEditor = (d: string) => (
      <I18nProvider initialLanguage="en">
        <EntryEditor
          date={d}
          getContent={async () => entries[d]}
          onSave={vi.fn()} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
          autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
          pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
          reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
          onExpired={noop} s3BackupEnabled
        />
      </I18nProvider>
    )
    const { rerender } = await act(async () => render(makeEditor('2026-05-01')))
    expect(getS3EntryStatus).toHaveBeenCalledTimes(1)
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()

    await act(async () => { rerender(makeEditor('2026-05-02')) })
    expect(getS3EntryStatus).toHaveBeenCalledTimes(2)
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()

    // Revisiting 2026-05-01 within TTL keeps synced with 0 extra requests.
    await act(async () => { rerender(makeEditor('2026-05-01')) })
    expect(getS3EntryStatus).toHaveBeenCalledTimes(2)
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()

    // After TTL expires, revisiting revalidates against S3/Drive.
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001) })
    await act(async () => { rerender(makeEditor('2026-05-02')) })
    expect(getS3EntryStatus).toHaveBeenCalledTimes(3)
  })

  it('aborts an in-flight S3 status check when navigating to another entry', async () => {
    const signals: AbortSignal[] = []
    const firstPending = deferred<{ status: 'synced' }>()
    vi.mocked(getS3EntryStatus).mockImplementation((_d, _v, _s, _f, opts) => {
      if (opts?.signal) signals.push(opts.signal)
      return signals.length === 1 ? firstPending.promise : Promise.resolve({ status: 'synced' })
    })
    const entries: Record<string, LoadedDiaryEntry> = {
      '2026-05-01': { entry: { date: '2026-05-01', content: 'first' }, meta: { id: 'file-1', name: 'diary-2026-05-01.md', version: '1' } },
      '2026-05-02': { entry: { date: '2026-05-02', content: 'second' }, meta: { id: 'file-2', name: 'diary-2026-05-02.md', version: '2' } },
    }
    const makeEditor = (d: string) => (
      <I18nProvider initialLanguage="en">
        <EntryEditor
          date={d}
          getContent={async () => entries[d]}
          onSave={vi.fn()} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
          autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
          pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
          reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
          onExpired={noop} s3BackupEnabled
        />
      </I18nProvider>
    )
    const { rerender } = await act(async () => render(makeEditor('2026-05-01')))
    expect(signals[0]?.aborted).toBe(false)

    await act(async () => { rerender(makeEditor('2026-05-02')) })
    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()
  })

  it('restarts the initial entry S3 check when s3BackupEnabled transitions from null to true after an unverified startup check', async () => {
    vi.mocked(getS3EntryStatus)
      .mockRejectedValueOnce(new Error('cold start failure'))
      .mockRejectedValueOnce(new Error('cold start failure'))
      .mockRejectedValueOnce(new Error('cold start failure'))
      .mockRejectedValueOnce(new Error('cold start failure'))
      .mockRejectedValueOnce(new Error('cold start failure'))
      .mockRejectedValueOnce(new Error('cold start failure'))
      .mockRejectedValueOnce(new Error('cold start failure'))
      .mockResolvedValueOnce({ status: 'synced' })

    const { rerender, container } = await act(async () => renderEditor({ s3BackupEnabled: null }))
    await act(async () => { await vi.advanceTimersByTimeAsync(27_000) })

    expect(getS3EntryStatus).toHaveBeenCalledTimes(7)
    expect(container.querySelector('.editor-meta-s3-slot')).toBeNull()

    await act(async () => {
      rerender(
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
            onExpired={noop} s3BackupEnabled
          />
        </I18nProvider>,
      )
    })

    expect(getS3EntryStatus).toHaveBeenCalledTimes(8)
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()
  })

  it('shows the checking AWS badge immediately when s3BackupEnabled turns true during an in-flight initial check', async () => {
    const pendingStatus = deferred<{ status: 'synced' }>()
    vi.mocked(getS3EntryStatus).mockReturnValueOnce(pendingStatus.promise)
    const { rerender, container } = await act(async () => renderEditor({ s3BackupEnabled: null }))

    expect(getS3EntryStatus).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.editor-meta-s3-slot')).toBeNull()

    await act(async () => {
      rerender(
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
            onExpired={noop} s3BackupEnabled
          />
        </I18nProvider>,
      )
    })

    expect(getS3EntryStatus).toHaveBeenCalledTimes(1)
    expect(screen.getByTitle('Checking AWS backup status…')).toBeTruthy()

    await act(async () => { pendingStatus.resolve({ status: 'synced' }) })
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()
  })

  it('shows Backed up to AWS immediately without calling getS3EntryStatus when prefetched status cache hits', async () => {
    vi.mocked(hasSyncedS3EntryStatus).mockReturnValue(true)
    await act(async () => { renderEditor({ s3BackupEnabled: true }) })

    expect(hasSyncedS3EntryStatus).toHaveBeenCalledWith(date, 'file-1', '1')
    expect(getS3EntryStatus).not.toHaveBeenCalled()
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()
  })

  it('does not poll the next date with the previous entry version when s3BackupEnabled turns true during navigation', async () => {
    const secondLoad = deferred<LoadedDiaryEntry>()
    const entries: Record<string, () => Promise<LoadedDiaryEntry>> = {
      '2026-05-01': async () => ({
        entry: { date: '2026-05-01', content: 'first' },
        meta: { id: 'file-1', name: 'diary-2026-05-01.md', version: '7' },
      }),
      '2026-05-02': () => secondLoad.promise,
    }
    vi.mocked(getS3EntryStatus).mockResolvedValue({ status: 'synced' })
    const makeEditor = (d: string, enabled: boolean | null) => (
      <I18nProvider initialLanguage="en">
        <EntryEditor
          date={d}
          getContent={entries[d]}
          onSave={vi.fn()} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
          autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
          pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
          reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
          onExpired={noop} s3BackupEnabled={enabled}
        />
      </I18nProvider>
    )

    const { rerender } = await act(async () => render(makeEditor('2026-05-01', null)))
    expect(getS3EntryStatus).toHaveBeenCalledWith('2026-05-01', '7', '', 'file-1', expect.any(Object))

    vi.mocked(getS3EntryStatus).mockClear()
    await act(async () => { rerender(makeEditor('2026-05-02', true)) })
    expect(getS3EntryStatus).not.toHaveBeenCalled()

    await act(async () => {
      secondLoad.resolve({
        entry: { date: '2026-05-02', content: 'second' },
        meta: { id: 'file-2', name: 'diary-2026-05-02.md', version: '3' },
      })
    })
    expect(getS3EntryStatus).toHaveBeenCalledWith('2026-05-02', '3', '', 'file-2', expect.any(Object))
    expect(screen.getByTitle('Backed up to AWS')).toBeTruthy()
  })

  it('clears a stale conflict s3Issue when navigating to another entry', async () => {
    vi.mocked(getS3EntryStatus)
      .mockResolvedValueOnce({ status: 'unverified', error: 'conflict' })
      .mockResolvedValueOnce({ status: 'unverified' })
    const entries: Record<string, LoadedDiaryEntry> = {
      '2026-05-01': { entry: { date: '2026-05-01', content: 'first' }, meta: { id: 'file-1', name: 'diary-2026-05-01.md', version: '1' } },
      '2026-05-02': { entry: { date: '2026-05-02', content: 'second' }, meta: { id: 'file-2', name: 'diary-2026-05-02.md', version: '2' } },
    }
    const makeEditor = (d: string) => (
      <I18nProvider initialLanguage="en">
        <EntryEditor
          date={d}
          getContent={async () => entries[d]}
          onSave={vi.fn()} onDelete={vi.fn()} onMenuClick={noop} onDirtyChange={noop}
          autoSave={false} onPrevDay={noop} onNextDay={noop} onSelectDate={noop}
          pendingNavDate={null} onPendingNavigate={noop} onCancelNavigation={noop}
          reauthSaveResult={null} isSignedIn={false} draftOwner={null} isOnline
          onExpired={noop} s3BackupEnabled
        />
      </I18nProvider>
    )

    const { rerender } = await act(async () => render(makeEditor('2026-05-01')))
    expect(screen.getByTitle('Backup conflict — tap to open Check integrity in Settings.')).toBeTruthy()

    await act(async () => { rerender(makeEditor('2026-05-02')) })
    expect(screen.getByTitle('Couldn’t check backup status — tap to check again')).toBeTruthy()
  })

  it('passes monotonic elapsedMs on post-save S3 status polls', async () => {
    vi.mocked(getS3EntryStatus)
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'synced' })
    const { result } = renderHook(() => useEntryBackupStatus(date, '2', true))
    const futureSince = new Date(Date.now() + 10_000).toISOString()

    await act(async () => {
      result.current.pollS3Status(date, '2', futureSince, { fileId: 'file-1' })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })

    expect(getS3EntryStatus).toHaveBeenCalledTimes(2)
    const firstOpts = vi.mocked(getS3EntryStatus).mock.calls[0]?.[4]
    const secondOpts = vi.mocked(getS3EntryStatus).mock.calls[1]?.[4]
    expect(firstOpts?.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(secondOpts?.elapsedMs).toBeGreaterThanOrEqual(1_000)
    expect(result.current.s3Status).toBe('synced')
  })
})
