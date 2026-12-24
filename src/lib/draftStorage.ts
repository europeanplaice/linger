import type { DraftEntry } from './diaryCache'
import { clearSecureDraftConflict, deleteSecureDraft, getAllSecureDrafts, getSecureDraft, markSecureDraftConflicted, putSecureDraft } from './secureDrafts'

export type DraftChangeEvent =
  | { kind: 'put'; draft: DraftEntry }
  | { kind: 'delete'; date: string; owner: string }

let lastCheckpointTime = 0
export const DRAFT_STORAGE_ERROR_EVENT = 'linger-draft-storage-error'
const draftChangeListeners = new Set<(event?: DraftChangeEvent) => void>()

export function subscribeDraftChanges(listener: (event?: DraftChangeEvent) => void): () => void {
  draftChangeListeners.add(listener)
  return () => { draftChangeListeners.delete(listener) }
}

function notifyDraftChanges(event?: DraftChangeEvent): void {
  for (const listener of draftChangeListeners) {
    try { listener(event) } catch { /* isolate listener errors */ }
  }
}

export function reportDraftStorageError(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(DRAFT_STORAGE_ERROR_EVENT))
}
export function nextDraftCheckpointTime(): number {
  lastCheckpointTime = Math.max(Date.now(), lastCheckpointTime + 1)
  return lastCheckpointTime
}

function requireOwner(owner: string | undefined): string {
  if (!owner) throw new Error('A verified account is required for drafts')
  return owner
}

export function getDraft(date: string, owner?: string): Promise<DraftEntry | undefined> {
  return getSecureDraft(requireOwner(owner), date)
}

export function getAllDrafts(owner?: string): Promise<DraftEntry[]> {
  return getAllSecureDrafts(requireOwner(owner))
}

export async function putDraft(draft: DraftEntry): Promise<void> {
  await putSecureDraft(draft)
  notifyDraftChanges({ kind: 'put', draft })
}
export async function deleteDraft(date: string, owner?: string, expectedContent?: string, expectedSavedAt?: number): Promise<void> {
  const verifiedOwner = requireOwner(owner)
  const deleted = await deleteSecureDraft(verifiedOwner, date, expectedContent, expectedSavedAt)
  if (deleted) notifyDraftChanges({ kind: 'delete', date, owner: verifiedOwner })
}
export async function markDraftConflicted(draft: DraftEntry): Promise<boolean> {
  const updated = await markSecureDraftConflicted(draft)
  if (updated) notifyDraftChanges({ kind: 'put', draft: { ...draft, conflicted: true } })
  return updated
}
export async function clearDraftConflict(date: string, owner?: string): Promise<boolean> {
  const updated = await clearSecureDraftConflict(requireOwner(owner), date)
  if (updated) notifyDraftChanges()
  return updated
}
