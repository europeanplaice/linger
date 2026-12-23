import 'fake-indexeddb/auto'
import * as fc from 'fast-check'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ComponentProps, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EntryEditor } from '../../src/components/EntryEditor'
import { EntryConflictError } from '../../src/hooks/useDiary'
import { I18nProvider } from '../../src/i18n'
import { setActiveAccount } from '../../src/lib/accountSession'
import { deleteDraft, getDraft, markDraftConflicted, nextDraftCheckpointTime, putDraft } from '../../src/lib/draftStorage'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import type { LoadedDiaryEntry } from '../../src/types'
import { deferred } from '../helpers/deferred'
import { pbtParams } from './_helpers/pbt'

const deleteDraftControl = vi.hoisted(() => ({
  override: null as ((date: string, owner?: string, expectedContent?: string, expectedSavedAt?: number) => Promise<void>) | null,
}))

vi.mock('../../src/lib/draftStorage', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/lib/draftStorage')>()
  return {
    ...actual,
    deleteDraft: (date: string, owner?: string, expectedContent?: string, expectedSavedAt?: number) =>
      deleteDraftControl.override
        ? deleteDraftControl.override(date, owner, expectedContent, expectedSavedAt)
        : actual.deleteDraft(date, owner, expectedContent, expectedSavedAt),
  }
})

vi.mock('motion/react', async importOriginal => ({
  ...(await importOriginal<typeof import('motion/react')>()),
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
}))

vi.mock('../../src/api/s3Settings', () => ({
  getS3EntryStatus: vi.fn().mockResolvedValue({ status: 'disabled' }),
  hasSyncedS3EntryStatus: vi.fn(() => false),
  retryS3EntrySync: vi.fn(),
}))

const DATE = '2026-05-01'
const noop = () => {}

let owner = ''
let userId = ''

async function resetSession() {
  deleteDraftControl.override = null
  cleanup()
  try {
    if (owner) await deleteDraft(DATE, owner)
  } catch { /* ignore */ }
  owner = `${crypto.randomUUID()}@example.com`
  userId = crypto.randomUUID()
  await unlockVaultWithKey(userId, new Uint8Array(32).fill(7))
  setActiveAccount(`email:${owner}`, false, owner)
}

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  await resetSession()
})

afterEach(async () => {
  deleteDraftControl.override = null
  cleanup()
  vi.unstubAllGlobals()
  try {
    if (owner) await deleteDraft(DATE, owner)
  } catch { /* ignore */ }
  clearVaultKey()
  setActiveAccount(null)
})

function eligibleForReplay(draft: { conflicted?: boolean; recoveryOnly?: boolean } | undefined): boolean {
  if (!draft) return false
  return !draft.conflicted && !draft.recoveryOnly
}

function wrapEditor(props: ComponentProps<typeof EntryEditor>) {
  return createElement(I18nProvider, {
    initialLanguage: 'en',
    children: createElement(EntryEditor, props),
  })
}

type ConflictResolutionOp = 'keepLocal' | 'mergeBoth' | 'overwriteSuccess' | 'overwriteConflict'

describe('EntryEditor conflict & discard-navigation state-machine property tests', () => {
  it('never leaves an auto-replayable or stale conflicted draft across conflict resolution sequences (Lean EditorFixes)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.array(
          fc.constantFrom<ConflictResolutionOp>('keepLocal', 'mergeBoth', 'overwriteSuccess', 'overwriteConflict'),
          { minLength: 1, maxLength: 3 },
        ),
        fc.stringMatching(/^[a-zA-Z0-9 ]{1,24}$/),
        fc.stringMatching(/^[a-zA-Z0-9 ]{1,24}$/),
        async (autoSave, ops, localTextRaw, remoteTextRaw) => {
          await resetSession()
          const localText = `local-${localTextRaw.trim() || 'a'}`
          const remoteText = `remote-${remoteTextRaw.trim() || 'b'}`
          let versionNum = 2

          const makeRemote = (): LoadedDiaryEntry => ({
            entry: { date: DATE, content: remoteText },
            meta: { id: 'file-1', name: `diary-${DATE}.md`, version: String(versionNum) },
          })

          // Seed a conflicted draft so the editor mounts straight into conflict review,
          // matching a background sync conflict or prior failed save.
          await putDraft({
            owner,
            date: DATE,
            content: localText,
            baseFileId: 'file-1',
            baseVersion: '1',
            baseContent: 'initial',
            savedAt: Date.now(),
            conflicted: true,
          })

          const makeSavedEntry = (content: string): LoadedDiaryEntry => ({
            entry: { date: DATE, content },
            meta: { id: 'file-1', name: `diary-${DATE}.md`, version: String(++versionNum) },
          })

          let nextSaveThrowsConflict = false

          // Mirror useDiary.save's draft lifecycle: onSave stages a checkpoint draft,
          // marks it conflicted on EntryConflictError when mergeOnConflict/preserveConflict
          // is set, and deletes the checkpoint on success.
          const onSave = vi.fn().mockImplementation(async (
            d: string,
            content: string,
            _baseVersion: string | null,
            _force?: boolean,
            _baseContent?: string | null,
            options?: { baseFileId?: string | null; mergeOnConflict?: boolean; preserveConflict?: boolean },
          ) => {
            const checkpoint = nextDraftCheckpointTime()
            const checkpointDraft = {
              owner,
              date: d,
              content,
              baseFileId: options?.baseFileId ?? 'file-1',
              baseVersion: String(versionNum),
              baseContent: remoteText,
              savedAt: checkpoint,
              recoveryOnly: false,
            }
            await putDraft(checkpointDraft)
            if (nextSaveThrowsConflict) {
              nextSaveThrowsConflict = false
              if (options?.mergeOnConflict || options?.preserveConflict) {
                await markDraftConflicted(checkpointDraft)
              }
              throw new EntryConflictError(makeRemote())
            }
            const saved = makeSavedEntry(content)
            await deleteDraft(d, owner, content, checkpoint)
            return saved
          })

          const props: ComponentProps<typeof EntryEditor> = {
            date: DATE,
            getContent: async () => makeRemote(),
            onSave,
            onDelete: vi.fn(),
            onMenuClick: noop,
            onDirtyChange: noop,
            autoSave,
            onPrevDay: noop,
            onNextDay: noop,
            onSelectDate: noop,
            pendingNavDate: null,
            onPendingNavigate: noop,
            onCancelNavigation: noop,
            reauthSaveResult: null,
            isSignedIn: true,
            draftOwner: owner,
            isOnline: true,
            onExpired: noop,
          }

          render(wrapEditor(props))

          await screen.findByRole('button', { name: 'Keep local' }, { timeout: 5000, interval: 5 })

          let expectedInConflict = true
          let expectedKeptLocal = false

          for (const op of ops) {
            if (!expectedInConflict) {
              // Trigger a fresh conflict via Save / Save now
              nextSaveThrowsConflict = true
              const saveBtn =
                screen.queryByRole('button', { name: 'Save now' }) ??
                screen.queryByRole('button', { name: 'Save' })
              if (!saveBtn) break
              const callsBefore = onSave.mock.calls.length
              await act(async () => {
                fireEvent.click(saveBtn)
              })
              await waitFor(() => expect(onSave).toHaveBeenCalledTimes(callsBefore + 1), { timeout: 5000, interval: 5 })
              const keepBtn = await screen.findByRole('button', { name: 'Keep local' }, { timeout: 5000, interval: 5 })
              await waitFor(() => expect((keepBtn as HTMLButtonElement).disabled).toBe(false), { timeout: 5000, interval: 5 })
              expectedInConflict = true
              expectedKeptLocal = false
            }

            if (op === 'keepLocal') {
              const btn = await screen.findByRole('button', { name: 'Keep local' }, { timeout: 5000, interval: 5 })
              await act(async () => {
                fireEvent.click(btn)
              })
              await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep local' })).toBeNull(), {
                timeout: 5000,
                interval: 5,
              })
              expectedInConflict = false
              expectedKeptLocal = true

              await waitFor(async () => {
                const draft = await getDraft(DATE, owner)
                expect(draft).toBeDefined()
                expect(draft!.recoveryOnly).toBe(true)
                expect(draft!.reviewPending).toBe(true)
                expect(draft!.conflicted).toBeUndefined()
                expect(eligibleForReplay(draft)).toBe(false)
              }, { timeout: 5000, interval: 5 })
            } else if (op === 'mergeBoth') {
              const btn = screen.queryByRole('button', { name: /Combine both|Apply choices/ })
              if (!btn) continue
              await act(async () => {
                fireEvent.click(btn)
              })
              await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep local' })).toBeNull(), {
                timeout: 5000,
                interval: 5,
              })
              expectedInConflict = false
              expectedKeptLocal = false

              await waitFor(async () => {
                const draft = await getDraft(DATE, owner)
                expect(draft).toBeDefined()
                expect(draft!.conflicted).toBeUndefined()
                expect(draft!.recoveryOnly).toBe(true)
                expect(eligibleForReplay(draft)).toBe(false)
              }, { timeout: 5000, interval: 5 })
            } else if (op === 'overwriteConflict') {
              versionNum++
              nextSaveThrowsConflict = true
              const callsBefore = onSave.mock.calls.length
              const btn = await screen.findByRole('button', { name: 'Overwrite' }, { timeout: 5000, interval: 5 })
              await act(async () => {
                fireEvent.click(btn)
              })
              await waitFor(() => expect(onSave).toHaveBeenCalledTimes(callsBefore + 1), { timeout: 5000, interval: 5 })
              await waitFor(() => {
                const currentBtn = screen.getByRole('button', { name: 'Overwrite' }) as HTMLButtonElement
                expect(currentBtn.disabled).toBe(false)
              }, { timeout: 5000, interval: 5 })
              expectedInConflict = true
              expectedKeptLocal = false

              await waitFor(async () => {
                const draft = await getDraft(DATE, owner)
                expect(draft).toBeDefined()
                expect(draft!.conflicted).toBe(true)
                expect(eligibleForReplay(draft)).toBe(false)
              }, { timeout: 5000, interval: 5 })
            } else if (op === 'overwriteSuccess') {
              const callsBefore = onSave.mock.calls.length
              const btn = await screen.findByRole('button', { name: 'Overwrite' }, { timeout: 5000, interval: 5 })
              await act(async () => {
                fireEvent.click(btn)
              })
              await waitFor(() => expect(onSave).toHaveBeenCalledTimes(callsBefore + 1), { timeout: 5000, interval: 5 })
              await waitFor(() => expect(screen.queryByRole('button', { name: 'Overwrite' })).toBeNull(), {
                timeout: 5000,
                interval: 5,
              })
              expectedInConflict = false
              expectedKeptLocal = false

              await waitFor(async () => {
                const draft = await getDraft(DATE, owner)
                expect(draft?.conflicted).toBeUndefined()
              }, { timeout: 5000, interval: 5 })
            }

            if (expectedInConflict || expectedKeptLocal) {
              const draft = await getDraft(DATE, owner)
              expect(eligibleForReplay(draft)).toBe(false)
            }
          }
        },
      ),
      pbtParams(8),
    )
  }, 60_000)

  it('handles discard-on-navigation interleavings without losing post-discard edits or cancelled drafts (Lean DiscardNav)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'clean' | 'editDuringDiscard' | 'cancelDuringDiscard'>(
          'clean',
          'editDuringDiscard',
          'cancelDuringDiscard',
        ),
        fc.stringMatching(/^[a-zA-Z0-9]{1,16}$/),
        fc.stringMatching(/^[a-zA-Z0-9]{1,16}$/),
        async (interleaving, initialSuffix, followupSuffix) => {
          await resetSession()
          const initialDraft = `draft-${initialSuffix}`
          const followupText = `followup-${followupSuffix}`

          await putDraft({
            owner,
            date: DATE,
            content: initialDraft,
            baseFileId: 'file-1',
            baseVersion: '1',
            baseContent: 'saved content',
            savedAt: Date.now(),
            recoveryOnly: true,
          })

          const deleteGate = deferred<void>()
          const onPendingNavigate = vi.fn()
          const baseProps: ComponentProps<typeof EntryEditor> = {
            date: DATE,
            getContent: async () => ({
              entry: { date: DATE, content: 'saved content' },
              meta: { id: 'file-1', name: `diary-${DATE}.md`, version: '1' },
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

          const { container, rerender } = render(wrapEditor(baseProps))

          const textbox = await screen.findByRole('textbox', {}, { timeout: 5000, interval: 5 })
          await waitFor(() => expect((textbox as HTMLTextAreaElement).value).toBe(initialDraft))

          rerender(wrapEditor({ ...baseProps, pendingNavDate: '2026-05-02' }))

          const { deleteDraft: realDeleteDraft } = await vi.importActual<typeof import('../../src/lib/draftStorage')>(
            '../../src/lib/draftStorage',
          )
          deleteDraftControl.override = async (d, o, c, s) => {
            await realDeleteDraft(d, o, c, s)
            await deleteGate.promise
          }

          const banner = container.querySelector('.unsaved-nav-banner')
          const discardButton = Array.from(banner!.querySelectorAll('button')).find(b => b.textContent === 'Discard')
          fireEvent.click(discardButton!)

          if (interleaving === 'editDuringDiscard') {
            fireEvent.change(textbox, { target: { value: followupText } })
            await act(async () => {
              window.dispatchEvent(new Event('pagehide'))
            })
            await waitFor(async () => {
              expect((await getDraft(DATE, owner))?.content).toBe(followupText)
            }, { timeout: 5000, interval: 5 })
          } else if (interleaving === 'cancelDuringDiscard') {
            rerender(wrapEditor({ ...baseProps, pendingNavDate: null }))
          }

          await act(async () => {
            deleteGate.resolve()
          })

          if (interleaving === 'clean') {
            await waitFor(() => expect(onPendingNavigate).toHaveBeenCalledTimes(1), { timeout: 5000, interval: 5 })
            expect(await getDraft(DATE, owner)).toBeUndefined()
          } else if (interleaving === 'editDuringDiscard') {
            expect(onPendingNavigate).not.toHaveBeenCalled()
            await waitFor(async () => {
              expect((await getDraft(DATE, owner))?.content).toBe(followupText)
            }, { timeout: 5000, interval: 5 })
          } else {
            expect(onPendingNavigate).not.toHaveBeenCalled()
            await waitFor(async () => {
              expect((await getDraft(DATE, owner))?.content).toBe(initialDraft)
            }, { timeout: 5000, interval: 5 })
          }
        },
      ),
      pbtParams(8),
    )
  }, 60_000)
})
