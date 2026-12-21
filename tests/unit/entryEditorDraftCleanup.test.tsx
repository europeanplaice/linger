import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EntryEditor } from '../../src/components/EntryEditor'
import { ResponseTooLargeError } from '../../src/api/limitedResponse'
import { saveEntry } from '../../src/api/driveEntries'
import { EntryConflictError, useDiary } from '../../src/hooks/useDiary'
import { I18nProvider } from '../../src/i18n'
import { setActiveAccount } from '../../src/lib/accountSession'
import { deleteDraft, getDraft, putDraft } from '../../src/lib/draftStorage'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import { deferred } from '../helpers/deferred'
import type { LoadedDiaryEntry } from '../../src/types'

const deleteDraftControl = vi.hoisted(() => ({
  override: null as ((date: string, owner?: string, expectedContent?: string, expectedSavedAt?: number) => Promise<void>) | null,
}))

vi.mock('../../src/api/driveEntries', async original => ({
  ...await original<typeof import('../../src/api/driveEntries')>(),
  listEntries: vi.fn().mockResolvedValue([]),
  getEntryByDate: vi.fn().mockResolvedValue(null),
  saveEntry: vi.fn(),
}))

vi.mock('../../src/lib/draftStorage', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/lib/draftStorage')>()
  return {
    ...actual,
    getDraft: vi.fn(actual.getDraft),
    deleteDraft: (date: string, owner?: string, expectedContent?: string, expectedSavedAt?: number) =>
      deleteDraftControl.override
        ? deleteDraftControl.override(date, owner, expectedContent, expectedSavedAt)
        : actual.deleteDraft(date, owner, expectedContent, expectedSavedAt),
  }
})

vi.mock('motion/react', async importOriginal => ({
  ...await importOriginal<typeof import('motion/react')>(),
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
}))

vi.mock('../../src/api/s3Settings', () => ({
  getS3EntryStatus: vi.fn().mockResolvedValue({ status: 'disabled' }),
  hasSyncedS3EntryStatus: vi.fn(() => false),
  retryS3EntrySync: vi.fn(),
}))

const waitDraft = <T,>(fn: () => T | Promise<T>) => waitFor(fn, { timeout: 5000, interval: 5 })

const date = '2026-05-01'
const noop = () => {}

let owner = ''
let userId = ''

function editorElement(overrides?: Partial<ComponentProps<typeof EntryEditor>>) {
  return (
    <I18nProvider initialLanguage="en">
      <EntryEditor
        date={date}
        getContent={async () => ({
          entry: { date, content: 'saved content' },
          meta: { id: 'file-1', name: `diary-${date}.md`, version: '1' },
        })}
        onSave={vi.fn()}
        onDelete={vi.fn()}
        onMenuClick={noop}
        onDirtyChange={noop}
        autoSave={false}
        onPrevDay={noop}
        onNextDay={noop}
        onSelectDate={noop}
        pendingNavDate={null}
        onPendingNavigate={noop}
        onCancelNavigation={noop}
        reauthSaveResult={null}
        isSignedIn
        draftOwner={owner}
        isOnline
        onExpired={noop}
        {...overrides}
      />
    </I18nProvider>
  )
}

function renderEditor(overrides?: Partial<ComponentProps<typeof EntryEditor>>) {
  return render(editorElement(overrides))
}

beforeEach(() => {
  owner = `${crypto.randomUUID()}@example.com`
  userId = crypto.randomUUID()
  unlockVaultWithKey(userId, new Uint8Array(32).fill(5))
  setActiveAccount(`email:${owner}`, false, owner)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
})

afterEach(async () => {
  deleteDraftControl.override = null
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  try {
    await deleteDraft(date, owner)
  } catch { /* ignore */ }
  clearVaultKey()
  setActiveAccount(null)
})

describe('EntryEditor draft cleanup', () => {
  it('restores a new entry when Drive clears its draft during the return lookup', async () => {
    const read = deferred<undefined>()
    vi.mocked(getDraft).mockReturnValueOnce(read.promise)
    const getContent = vi.fn()
    let cached: LoadedDiaryEntry | null = null
    renderEditor({
      knownDates: new Set(),
      diaryListLoaded: true,
      getContent,
      peekCachedEntry: day => day === date ? cached : null,
    })
    expect(getDraft).toHaveBeenCalledWith(date, owner)
    // Drive publishes the entry before deleting the draft. React still has the old list.
    cached = {
      entry: { date, content: 'just saved' },
      meta: { id: 'new-file', name: `diary-${date}.md`, version: '1' },
    }
    read.resolve(undefined)
    expect((await screen.findByRole('textbox') as HTMLTextAreaElement).value).toBe('just saved')
    expect(getContent).not.toHaveBeenCalled()
  })

  it.each(['before', 'during', 'after'] as const)('keeps the new text when Drive finishes %s the return draft read', async timing => {
    const { result } = renderHook(() => useDiary('signedIn', owner, noop))
    await waitDraft(() => expect(result.current.freshListLoaded).toBe(true))
    const drive = deferred<Awaited<ReturnType<typeof saveEntry>>>()
    vi.mocked(saveEntry).mockClear().mockReturnValueOnce(drive.promise)
    let pending!: Promise<LoadedDiaryEntry>
    const day = (selected: string) => editorElement({
      date: selected,
      knownDates: new Set(result.current.dates),
      diaryListLoaded: true,
      getContent: result.current.getContent,
      peekCachedEntry: result.current.peekCachedEntry,
      onSave: (...args) => {
        pending = result.current.save(...args)
        return pending
      },
    })
    const view = render(day(date))
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'local text' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitDraft(() => expect(saveEntry).toHaveBeenCalledOnce())
    expect((await getDraft(date, owner))?.content).toBe('local text')
    view.rerender(day('2026-05-02'))
    expect((await screen.findByRole('textbox') as HTMLTextAreaElement).value).toBe('')

    const finish = async () => {
      await act(async () => {
        drive.resolve({ id: 'new-file', name: 'diary-2026-05-01.md', version: '1' })
        await pending
      })
      expect(await getDraft(date, owner)).toBeUndefined()
      expect(result.current.peekCachedEntry(date)?.entry.content).toBe('local text')
    }
    if (timing === 'before') await finish()
    const gate = deferred<void>()
    if (timing === 'during') {
      const storage = await vi.importActual<typeof import('../../src/lib/draftStorage')>('../../src/lib/draftStorage')
      vi.mocked(getDraft).mockImplementationOnce(async (...args) => {
        await gate.promise
        return storage.getDraft(...args)
      })
    }
    view.rerender(day(date))
    if (timing === 'during') {
      await finish()
      view.rerender(day(date))
      gate.resolve()
    }
    await screen.findByDisplayValue('local text')
    if (timing === 'after') await finish()
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('local text')
    expect(saveEntry).toHaveBeenCalledOnce()
  })

  it('prefers a newer local draft over the cached save', async () => {
    await putDraft({ owner, date, content: 'new edit', baseFileId: null, baseVersion: null, baseContent: null, savedAt: 100 })
    const peekCachedEntry = vi.fn(() => ({
      entry: { date, content: 'older save' },
      meta: { id: 'file', name: 'old.md', version: '1' },
    }))
    renderEditor({ diaryListLoaded: true, knownDates: new Set(), peekCachedEntry })
    await screen.findByDisplayValue('new edit')
    expect(peekCachedEntry).not.toHaveBeenCalled()
  })

  it('ignores late reads from earlier visits after rapid date switches', async () => {
    const first = deferred<undefined>()
    const second = deferred<undefined>()
    vi.mocked(getDraft).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const day = (selected: string) => editorElement({
      date: selected, diaryListLoaded: true, knownDates: new Set(),
      peekCachedEntry: key => ({
        entry: { date: key, content: key },
        meta: { id: key, name: key, version: '1' },
      }),
    })
    const view = render(day(date))
    view.rerender(day('2026-05-02'))
    view.rerender(day(date))
    await screen.findByDisplayValue(date)
    await act(async () => { first.resolve(undefined); second.resolve(undefined) })
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(date)
  })

  it('links to a shared entry even in a private folder', async () => {
    renderEditor({ sharedEntryId: 'shared-file', folderSharing: 'private' })
    await screen.findByText(/This entry is shared in Google Drive/)
    expect(screen.getByRole('link', { name: /Open in Google Drive|Open in Drive/ }).getAttribute('href'))
      .toBe('https://drive.google.com/file/d/shared-file/view')
  })

  it('shows the download limit instead of opening a blank editable entry', async () => {
    const save = vi.fn()
    renderEditor({ getContent: async () => { throw new ResponseTooLargeError() }, onSave: save })
    await screen.findByText(/exceeds the 1 MB download limit/, {}, { timeout: 5000 })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(save).not.toHaveBeenCalled()
  })

  it.each([false, true])('marks typing as recovery-only unless autosave is enabled (%s)', async autoSave => {
    renderEditor({ autoSave, isOnline: false })
    const textbox = await screen.findByRole('textbox')
    fireEvent.change(textbox, { target: { value: 'offline edit' } })
    await waitDraft(async () => {
      expect(await getDraft(date, owner)).toMatchObject({ content: 'offline edit', recoveryOnly: !autoSave })
    })
  })

  it.each([true, false])('shows the destination in the focused header after autosave (localMode=%s)', async localMode => {
    const onSave = vi.fn().mockResolvedValue({
      entry: { date, content: 'edited' },
      meta: { id: 'file-1', name: `diary-${date}.md`, version: '2' },
    })
    const { container } = renderEditor({ autoSave: true, localMode, onSave })
    const textbox = await screen.findByDisplayValue('saved content')
    textbox.focus()
    fireEvent.change(textbox, { target: { value: 'edited' } })
    await waitFor(() => {
      expect(onSave).toHaveBeenCalled()
      const header = container.querySelector('.editor-header-save-indicator--saved')
      const icon = header?.querySelector(localMode ? 'svg.lucide-folder' : 'svg[viewBox="0 0 87.3 78"]')
      expect(icon?.getAttribute('width')).toBe('14')
      expect(icon?.getAttribute('height')).toBe('14')
      expect(header?.querySelectorAll('.editor-saved-drive .editor-save-device-verified svg')).toHaveLength(localMode ? 0 : 1)
      expect(document.activeElement).toBe(textbox)
    }, { timeout: 5000 })
  })

  it('gives the editor textarea an accessible name tied to the entry date', async () => {
    renderEditor()
    const textbox = await screen.findByRole('textbox', { name: /Diary entry for 2026-05-01/i }, { timeout: 5000, interval: 5 })
    expect((textbox as HTMLTextAreaElement).value).toBe('saved content')
  })

  it('deletes the local draft when edits are reverted back to the saved text', async () => {
    const { rerender } = renderEditor()
    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000, interval: 5 })
    expect((textbox as HTMLTextAreaElement).value).toBe('saved content')

    fireEvent.change(textbox, { target: { value: 'saved content + edit' } })
    await waitDraft(async () => {
      expect((await getDraft(date, owner))?.content).toBe('saved content + edit')
    })

    // User undoes / backspaces back to the exact saved text without clicking Discard.
    fireEvent.change(textbox, { target: { value: 'saved content' } })
    await waitDraft(async () => {
      expect(await getDraft(date, owner)).toBeUndefined()
    })

    // Subsequent silent refresh (e.g., S3_STATUS_UPDATED / window focus) must not restore the reverted edit.
    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor
          date={date}
          getContent={async () => ({
            entry: { date, content: 'saved content' },
            meta: { id: 'file-1', name: `diary-${date}.md`, version: '1' },
          })}
          onSave={vi.fn()}
          onDelete={vi.fn()}
          onMenuClick={noop}
          onDirtyChange={noop}
          autoSave={false}
          onPrevDay={noop}
          onNextDay={noop}
          onSelectDate={noop}
          pendingNavDate={null}
          onPendingNavigate={noop}
          onCancelNavigation={noop}
          reauthSaveResult={null}
          isSignedIn
          draftOwner={owner}
          isOnline
          onExpired={noop}
          refreshSignal={1}
        />
      </I18nProvider>,
    )

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
    })
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('saved content')
    expect(screen.queryByText('Restored edits saved only on this device (not yet in Google Drive).')).toBeNull()
  })

  it('cleans up a newer draft written during an in-flight save if the user reverts before it finishes', async () => {
    const firstSave = deferred<LoadedDiaryEntry>()
    let savedTextOnDrive = 'initial'
    const onSave = vi.fn().mockImplementation(async () => firstSave.promise)
    const getContent = async () => ({
      entry: { date, content: savedTextOnDrive },
      meta: { id: 'file-1', name: `diary-${date}.md`, version: '2' },
    })

    const { rerender } = renderEditor({ getContent, onSave })
    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000, interval: 5 })

    fireEvent.change(textbox, { target: { value: 'first' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    // Type further while the first save is in flight so a local draft is written,
    // then revert back to what is already being saved.
    fireEvent.change(textbox, { target: { value: 'first + extra' } })
    await waitDraft(async () => {
      expect((await getDraft(date, owner))?.content).toBe('first + extra')
    })

    fireEvent.change(textbox, { target: { value: 'first' } })
    await waitDraft(async () => {
      expect((await getDraft(date, owner))?.content).toBe('first')
    })

    savedTextOnDrive = 'first'
    await act(async () => {
      firstSave.resolve({
        entry: { date, content: 'first' },
        meta: { id: 'file-1', name: `diary-${date}.md`, version: '2' },
      })
    })

    await waitDraft(async () => {
      expect(await getDraft(date, owner)).toBeUndefined()
    })

    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor
          date={date}
          getContent={getContent}
          onSave={onSave}
          onDelete={vi.fn()}
          onMenuClick={noop}
          onDirtyChange={noop}
          autoSave={false}
          onPrevDay={noop}
          onNextDay={noop}
          onSelectDate={noop}
          pendingNavDate={null}
          onPendingNavigate={noop}
          onCancelNavigation={noop}
          reauthSaveResult={null}
          isSignedIn
          draftOwner={owner}
          isOnline
          onExpired={noop}
          refreshSignal={1}
        />
      </I18nProvider>,
    )

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
    })
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('first')
    expect(screen.queryByText('Restored edits saved only on this device (not yet in Google Drive).')).toBeNull()
  })

  it('preserves a kept-local draft after reload when its content equals its baseContent', async () => {
    await putDraft({
      owner,
      date,
      content: 'local version',
      baseFileId: 'file-1',
      baseVersion: '1',
      baseContent: 'local version',
      savedAt: 100,
    })

    renderEditor({
      getContent: async () => ({
        entry: { date, content: 'remote version' },
        meta: { id: 'file-1', name: `diary-${date}.md`, version: '2' },
      }),
    })

    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000 })
    expect((textbox as HTMLTextAreaElement).value).toBe('local version')
    expect(screen.getByText('Restored edits saved only on this device (not yet in Google Drive).')).toBeTruthy()

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
    })
    expect((await getDraft(date, owner))?.content).toBe('local version')
  })

  it('cleans up an overwritten draft when navigating away during an in-flight save after reverting', async () => {
    const firstSave = deferred<LoadedDiaryEntry>()
    const onSave = vi.fn().mockImplementation(async () => firstSave.promise)
    const onPendingNavigate = vi.fn()
    const baseProps: Partial<ComponentProps<typeof EntryEditor>> = {
      autoSave: true,
      onSave,
      onPendingNavigate,
      getContent: async () => ({
        entry: { date, content: 'initial' },
        meta: { id: 'file-1', name: `diary-${date}.md`, version: '1' },
      }),
    }

    const { rerender } = renderEditor(baseProps)
    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000, interval: 5 })

    fireEvent.change(textbox, { target: { value: 'first' } })
    await act(async () => {
      fireEvent.blur(textbox)
    })
    await vi.waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1)
    })

    // Edit further while the save is in flight so IDB gets overwritten,
    // then revert back to the in-flight text and navigate away before 350ms.
    fireEvent.change(textbox, { target: { value: 'first + extra' } })
    await waitDraft(async () => {
      expect((await getDraft(date, owner))?.content).toBe('first + extra')
    })

    fireEvent.change(textbox, { target: { value: 'first' } })
    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor
          date={date}
          getContent={baseProps.getContent!}
          onSave={onSave}
          onDelete={vi.fn()}
          onMenuClick={noop}
          onDirtyChange={noop}
          autoSave
          onPrevDay={noop}
          onNextDay={noop}
          onSelectDate={noop}
          pendingNavDate="2026-05-02"
          onPendingNavigate={onPendingNavigate}
          onCancelNavigation={noop}
          reauthSaveResult={null}
          isSignedIn
          draftOwner={owner}
          isOnline
          onExpired={noop}
        />
      </I18nProvider>,
    )
    expect(onPendingNavigate).toHaveBeenCalledTimes(1)

    // Complete navigation to the next day before the save resolves.
    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor
          date="2026-05-02"
          getContent={async () => null}
          onSave={onSave}
          onDelete={vi.fn()}
          onMenuClick={noop}
          onDirtyChange={noop}
          autoSave
          onPrevDay={noop}
          onNextDay={noop}
          onSelectDate={noop}
          pendingNavDate={null}
          onPendingNavigate={onPendingNavigate}
          onCancelNavigation={noop}
          reauthSaveResult={null}
          isSignedIn
          draftOwner={owner}
          isOnline
          onExpired={noop}
        />
      </I18nProvider>,
    )

    await act(async () => {
      firstSave.resolve({
        entry: { date, content: 'first' },
        meta: { id: 'file-1', name: `diary-${date}.md`, version: '2' },
      })
    })

    await waitDraft(async () => {
      expect(await getDraft(date, owner)).toBeUndefined()
    })
  })

  it('deletes the earlier debounced draft when Discard is clicked within 350ms of a further edit', async () => {
    renderEditor()
    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000, interval: 5 })

    fireEvent.change(textbox, { target: { value: 'edit 1' } })
    await waitDraft(async () => {
      expect((await getDraft(date, owner))?.content).toBe('edit 1')
    })

    fireEvent.change(textbox, { target: { value: 'edit 2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))

    await waitDraft(async () => {
      expect(await getDraft(date, owner)).toBeUndefined()
    })
    expect((textbox as HTMLTextAreaElement).value).toBe('saved content')
  })

  it('cleans up drafts on revert after resolving a conflict with Combine both', async () => {
    const remoteEntry: LoadedDiaryEntry = {
      entry: { date, content: 'saved content\nremote line' },
      meta: { id: 'file-1', name: `diary-${date}.md`, version: '2' },
    }
    const onSave = vi.fn().mockRejectedValueOnce(new EntryConflictError(remoteEntry))

    renderEditor({ onSave })
    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000, interval: 5 })

    fireEvent.change(textbox, { target: { value: 'local line\nsaved content' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })

    const combineBtn = await screen.findByRole('button', { name: 'Combine both' }, { timeout: 5000, interval: 5 })
    await act(async () => {
      fireEvent.click(combineBtn)
    })

    await waitDraft(async () => {
      const stored = await getDraft(date, owner)
      expect(stored?.content).toContain('remote line')
      expect(stored?.content).toContain('local line')
    })

    // Reverting to the remote content after Combine both must remove the draft.
    fireEvent.change(textbox, { target: { value: remoteEntry.entry.content } })
    await waitDraft(async () => {
      expect(await getDraft(date, owner)).toBeUndefined()
    })
  })

  it('marks kept-local drafts as recoveryOnly in manual mode and passes preserveConflict on Overwrite', async () => {
    const remoteEntry: LoadedDiaryEntry = {
      entry: { date, content: 'remote version' },
      meta: { id: 'file-1', name: `diary-${date}.md`, version: '2' },
    }
    const onSave = vi.fn().mockRejectedValueOnce(new EntryConflictError(remoteEntry))

    // Seed a manual-mode draft that was previously marked submitted (recoveryOnly: false).
    await putDraft({
      owner,
      date,
      content: 'local edit',
      baseFileId: 'file-1',
      baseVersion: '1',
      baseContent: 'saved content',
      savedAt: Date.now(),
      recoveryOnly: false,
    })

    renderEditor({ onSave })
    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000, interval: 5 })
    await waitFor(() => expect((textbox as HTMLTextAreaElement).value).toBe('local edit'))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })

    const keepLocalBtn = await screen.findByRole('button', { name: 'Keep local' }, { timeout: 5000, interval: 5 })
    await act(async () => {
      fireEvent.click(keepLocalBtn)
    })

    await waitDraft(async () => {
      const stored = await getDraft(date, owner)
      expect(stored).toMatchObject({ content: 'local edit', recoveryOnly: true, reviewPending: true })
      expect(stored?.conflicted).toBeUndefined()
    })

    // A later conflict followed by Overwrite must pass preserveConflict: true.
    onSave.mockRejectedValueOnce(new EntryConflictError(remoteEntry))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    const overwriteBtn = await screen.findByRole('button', { name: 'Overwrite' }, { timeout: 5000, interval: 5 })
    onSave.mockRejectedValueOnce(new EntryConflictError({ ...remoteEntry, meta: { ...remoteEntry.meta, version: '3' } }))
    fireEvent.click(overwriteBtn)
    await waitFor(() => {
      expect(onSave).toHaveBeenLastCalledWith(
        date,
        'local edit',
        '2',
        false,
        'remote version',
        expect.objectContaining({ baseFileId: 'file-1', preserveConflict: true }),
      )
    }, { timeout: 5000, interval: 5 })
  })

  it('persists a recoveryOnly kept-local draft even when text matches savedText in auto-save mode', async () => {
    const remoteEntry: LoadedDiaryEntry = {
      entry: { date, content: 'remote version' },
      meta: { id: 'file-1', name: `diary-${date}.md`, version: '2' },
    }
    const onDelete = vi.fn().mockRejectedValueOnce(new EntryConflictError(remoteEntry))
    renderEditor({ autoSave: true, onDelete })
    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000, interval: 5 })
    expect((textbox as HTMLTextAreaElement).value).toBe('saved content')

    fireEvent.click(screen.getByRole('button', { name: 'More options' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.change(screen.getByLabelText('confirm'), { target: { value: 'confirm' } })
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])
    })

    const keepLocalBtn = await screen.findByRole('button', { name: 'Keep local' }, { timeout: 5000, interval: 5 })
    await act(async () => {
      fireEvent.click(keepLocalBtn)
    })

    await waitDraft(async () => {
      const stored = await getDraft(date, owner)
      expect(stored).toMatchObject({ content: 'saved content', recoveryOnly: true, reviewPending: true })
      expect(stored?.conflicted).toBeUndefined()
    })
    expect(screen.getByRole('button', { name: 'Save now' })).toBeTruthy()
  })

  it('marks manual-mode merge choices as recoveryOnly even when merged text equals local text', async () => {
    const remoteEntry: LoadedDiaryEntry = {
      entry: { date, content: 'line 1\nremote line 2' },
      meta: { id: 'file-1', name: `diary-${date}.md`, version: '2' },
    }
    const onSave = vi.fn().mockRejectedValueOnce(new EntryConflictError(remoteEntry))
    await putDraft({
      owner,
      date,
      content: 'line 1\nlocal line 2',
      baseFileId: 'file-1',
      baseVersion: '1',
      baseContent: 'line 1\nline 2',
      savedAt: Date.now(),
      recoveryOnly: false,
    })

    renderEditor({ autoSave: false, onSave })
    await waitFor(async () => {
      expect((await screen.findByRole('textbox') as HTMLTextAreaElement).value).toBe('line 1\nlocal line 2')
    })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })

    const useLocalBtn = await screen.findByRole('button', { name: 'Use my edits' }, { timeout: 5000, interval: 5 })
    await act(async () => {
      fireEvent.click(useLocalBtn)
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Apply choices and edit' }))
    })

    await waitDraft(async () => {
      const stored = await getDraft(date, owner)
      expect(stored).toMatchObject({ content: 'line 1\nlocal line 2', recoveryOnly: true })
      expect(stored?.conflicted).toBeUndefined()
    })
  })

  it('clears conflicted flag on drafts typed while overwriteRemote is in flight', async () => {
    const remoteEntry: LoadedDiaryEntry = {
      entry: { date, content: 'remote version' },
      meta: { id: 'file-1', name: `diary-${date}.md`, version: '2' },
    }
    const overwriteSave = deferred<LoadedDiaryEntry>()
    const onSave = vi.fn()
      .mockRejectedValueOnce(new EntryConflictError(remoteEntry))
      .mockImplementationOnce(() => overwriteSave.promise)

    renderEditor({ autoSave: true, onSave })
    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000, interval: 5 })
    fireEvent.change(textbox, { target: { value: 'local edit' } })
    await act(async () => {
      fireEvent.blur(textbox)
    })

    const overwriteBtn = await screen.findByRole('button', { name: 'Overwrite' }, { timeout: 5000, interval: 5 })
    fireEvent.click(overwriteBtn)
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2), { timeout: 5000, interval: 5 })

    // Type further while overwriteRemote is in flight (hasConflict is still true).
    fireEvent.change(textbox, { target: { value: 'local edit + extra' } })
    await waitDraft(async () => {
      expect(await getDraft(date, owner)).toMatchObject({ content: 'local edit + extra', conflicted: true })
    })

    await act(async () => {
      overwriteSave.resolve({
        entry: { date, content: 'local edit' },
        meta: { id: 'file-1', name: `diary-${date}.md`, version: '3' },
      })
    })

    await waitDraft(async () => {
      const stored = await getDraft(date, owner)
      expect(stored).toMatchObject({ content: 'local edit + extra', baseVersion: '3', baseContent: 'local edit' })
      expect(stored?.conflicted).toBeUndefined()
    })
  })

  it.each([
    { label: 'manual mode', autoSave: false, reviewPending: false },
    { label: 'kept-local reviewPending in autosave mode', autoSave: true, reviewPending: true },
  ])('deletes a restored draft when discarding from the unsaved navigation banner ($label)', async ({ autoSave, reviewPending }) => {
    const otherDate = '2026-05-02'
    await putDraft({
      owner,
      date,
      content: 'restored local draft',
      baseFileId: 'file-1',
      baseVersion: '1',
      baseContent: 'saved content',
      savedAt: Date.now(),
      recoveryOnly: true,
      ...(reviewPending ? { reviewPending: true } : {}),
    })

    const onPendingNavigate = vi.fn()
    const getContent = async (d: string): Promise<LoadedDiaryEntry> => ({
      entry: { date: d, content: d === date ? 'saved content' : 'second day' },
      meta: { id: d === date ? 'file-1' : 'file-2', name: `diary-${d}.md`, version: '1' },
    })

    const makeProps = (d: string, pendingNavDate: string | null): ComponentProps<typeof EntryEditor> => ({
      date: d,
      getContent,
      onSave: vi.fn(),
      onDelete: vi.fn(),
      onMenuClick: noop,
      onDirtyChange: noop,
      autoSave,
      onPrevDay: noop,
      onNextDay: noop,
      onSelectDate: noop,
      pendingNavDate,
      onPendingNavigate,
      onCancelNavigation: noop,
      reauthSaveResult: null,
      isSignedIn: true,
      draftOwner: owner,
      isOnline: true,
      onExpired: noop,
    })

    const { container, rerender } = render(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...makeProps(date, null)} />
      </I18nProvider>,
    )

    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000 })
    expect((textbox as HTMLTextAreaElement).value).toBe('restored local draft')
    expect(screen.getByText('Restored edits saved only on this device (not yet in Google Drive).')).toBeTruthy()

    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...makeProps(date, otherDate)} />
      </I18nProvider>,
    )

    const banner = container.querySelector('.unsaved-nav-banner')
    expect(banner).not.toBeNull()
    const discardButton = Array.from(banner!.querySelectorAll('button')).find(b => b.textContent === 'Discard')
    expect(discardButton).toBeDefined()

    await act(async () => {
      fireEvent.click(discardButton!)
    })

    await waitFor(() => expect(onPendingNavigate).toHaveBeenCalledTimes(1), { timeout: 5000 })
    expect(await getDraft(date, owner)).toBeUndefined()

    // Navigate to the other date, then return to the original date.
    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...makeProps(otherDate, null)} />
      </I18nProvider>,
    )
    await waitFor(() => {
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('second day')
    }, { timeout: 5000 })

    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...makeProps(date, null)} />
      </I18nProvider>,
    )

    await waitFor(() => {
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('saved content')
    }, { timeout: 5000 })
    expect(screen.queryByText('Restored edits saved only on this device (not yet in Google Drive).')).toBeNull()
  })

  it('keeps the user on the entry with an error if deleting the draft fails on navigation discard', async () => {
    await putDraft({
      owner,
      date,
      content: 'restored local draft',
      baseFileId: 'file-1',
      baseVersion: '1',
      baseContent: 'saved content',
      savedAt: Date.now(),
      recoveryOnly: true,
    })

    const onPendingNavigate = vi.fn()
    const baseProps: ComponentProps<typeof EntryEditor> = {
      date,
      getContent: async () => ({
        entry: { date, content: 'saved content' },
        meta: { id: 'file-1', name: `diary-${date}.md`, version: '1' },
      }),
      onSave: vi.fn(),
      onDelete: vi.fn(),
      onMenuClick: noop,
      onDirtyChange: noop,
      autoSave: false,
      onPrevDay: noop,
      onNextDay: noop,
      onSelectDate: noop,
      pendingNavDate: null,
      onPendingNavigate,
      onCancelNavigation: noop,
      reauthSaveResult: null,
      isSignedIn: true,
      draftOwner: owner,
      isOnline: true,
      onExpired: noop,
    }

    const { container, rerender } = render(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...baseProps} />
      </I18nProvider>,
    )

    await screen.findByText('Restored edits saved only on this device (not yet in Google Drive).', {}, { timeout: 5000 })

    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...baseProps} pendingNavDate="2026-05-02" />
      </I18nProvider>,
    )

    // Lock vault so deleteDraft fails; navigation must not proceed while the draft remains stored.
    clearVaultKey()
    const banner = container.querySelector('.unsaved-nav-banner')
    const discardButton = Array.from(banner!.querySelectorAll('button')).find(b => b.textContent === 'Discard')
    await act(async () => {
      fireEvent.click(discardButton!)
    })

    await screen.findByRole('alert', {}, { timeout: 5000 })
    expect(onPendingNavigate).not.toHaveBeenCalled()
  })

  it('preserves a post-discard edit if the user types and flushes while navigation discard delete is in flight', async () => {
    await putDraft({
      owner,
      date,
      content: 'restored local draft',
      baseFileId: 'file-1',
      baseVersion: '1',
      baseContent: 'saved content',
      savedAt: Date.now(),
      recoveryOnly: true,
    })

    const deleteGate = deferred<void>()
    const onPendingNavigate = vi.fn()
    const baseProps: ComponentProps<typeof EntryEditor> = {
      date,
      getContent: async () => ({
        entry: { date, content: 'saved content' },
        meta: { id: 'file-1', name: `diary-${date}.md`, version: '1' },
      }),
      onSave: vi.fn(),
      onDelete: vi.fn(),
      onMenuClick: noop,
      onDirtyChange: noop,
      autoSave: false,
      onPrevDay: noop,
      onNextDay: noop,
      onSelectDate: noop,
      pendingNavDate: null,
      onPendingNavigate,
      onCancelNavigation: noop,
      reauthSaveResult: null,
      isSignedIn: true,
      draftOwner: owner,
      isOnline: true,
      onExpired: noop,
    }

    const { container, rerender } = render(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...baseProps} />
      </I18nProvider>,
    )

    const textbox = await screen.findByRole('textbox', {}, { timeout: 5000 })
    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...baseProps} pendingNavDate="2026-05-02" />
      </I18nProvider>,
    )

    const { deleteDraft: realDeleteDraft } = await vi.importActual<typeof import('../../src/lib/draftStorage')>('../../src/lib/draftStorage')
    deleteDraftControl.override = async (d, o, c, s) => {
      await realDeleteDraft(d, o, c, s)
      await deleteGate.promise
    }

    const banner = container.querySelector('.unsaved-nav-banner')
    const discardButton = Array.from(banner!.querySelectorAll('button')).find(b => b.textContent === 'Discard')
    fireEvent.click(discardButton!)

    // User types while deleteDraft is still in flight and triggers pagehide flush.
    fireEvent.change(textbox, { target: { value: 'typed during discard' } })
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'))
    })

    await waitDraft(async () => {
      expect((await getDraft(date, owner))?.content).toBe('typed during discard')
    })

    await act(async () => {
      deleteGate.resolve()
    })

    expect(onPendingNavigate).not.toHaveBeenCalled()
    await waitDraft(async () => {
      expect((await getDraft(date, owner))?.content).toBe('typed during discard')
    })
  })

  it('restores the local draft if navigation is cancelled while navigation discard delete is in flight', async () => {
    await putDraft({
      owner,
      date,
      content: 'restored local draft',
      baseFileId: 'file-1',
      baseVersion: '1',
      baseContent: 'saved content',
      savedAt: Date.now(),
      recoveryOnly: true,
    })

    const deleteGate = deferred<void>()
    const onPendingNavigate = vi.fn()
    const baseProps: ComponentProps<typeof EntryEditor> = {
      date,
      getContent: async () => ({
        entry: { date, content: 'saved content' },
        meta: { id: 'file-1', name: `diary-${date}.md`, version: '1' },
      }),
      onSave: vi.fn(),
      onDelete: vi.fn(),
      onMenuClick: noop,
      onDirtyChange: noop,
      autoSave: false,
      onPrevDay: noop,
      onNextDay: noop,
      onSelectDate: noop,
      pendingNavDate: null,
      onPendingNavigate,
      onCancelNavigation: noop,
      reauthSaveResult: null,
      isSignedIn: true,
      draftOwner: owner,
      isOnline: true,
      onExpired: noop,
    }

    const { container, rerender } = render(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...baseProps} />
      </I18nProvider>,
    )

    await screen.findByText('Restored edits saved only on this device (not yet in Google Drive).', {}, { timeout: 5000 })
    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...baseProps} pendingNavDate="2026-05-02" />
      </I18nProvider>,
    )

    const { deleteDraft: realDeleteDraft } = await vi.importActual<typeof import('../../src/lib/draftStorage')>('../../src/lib/draftStorage')
    deleteDraftControl.override = async (d, o, c, s) => {
      await realDeleteDraft(d, o, c, s)
      await deleteGate.promise
    }

    const banner = container.querySelector('.unsaved-nav-banner')
    const discardButton = Array.from(banner!.querySelectorAll('button')).find(b => b.textContent === 'Discard')
    fireEvent.click(discardButton!)

    // User cancels navigation before deleteDraft finishes.
    rerender(
      <I18nProvider initialLanguage="en">
        <EntryEditor {...baseProps} pendingNavDate={null} />
      </I18nProvider>,
    )

    await act(async () => {
      deleteGate.resolve()
    })

    expect(onPendingNavigate).not.toHaveBeenCalled()
    await waitDraft(async () => {
      expect((await getDraft(date, owner))?.content).toBe('restored local draft')
    })
  })
})
