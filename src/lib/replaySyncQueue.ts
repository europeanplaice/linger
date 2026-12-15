import { deleteEntry, DriveHttpError, SaveConflictError, TokenExpiredError } from '../api/driveEntries'
import { DeletionReviewRequired, type DeletionReview } from '../api/diaryWrites'
import { retryS3EntrySync, S3TransferBusyError } from '../api/s3Settings'
import { getDraft, putDraft } from './draftStorage'
import type { QueueItem, SyncQueueManager } from './syncQueue'

export function isTransientDriveError(error: unknown) {
  return (typeof navigator !== 'undefined' && !navigator.onLine) || error instanceof TypeError ||
    (error instanceof DOMException && error.name === 'TimeoutError') ||
    (error instanceof DriveHttpError && (error.status === 408 || error.status === 429 || error.status >= 500))
}

interface ReplayOptions {
  owner: string | null
  signal: AbortSignal
  onDeleted: (date: string, fileId: string, deletedAt: number) => Promise<void>
  onReview?: (review: DeletionReview) => void
}

class LegacySaveConflict extends Error {}

// Never acknowledge legacy text until it is safe in a draft for review.
async function recoverLegacySave(item: QueueItem, owner: string | null, signal: AbortSignal) {
  if (typeof item.content !== 'string' || !owner) throw new Error('Legacy queued save cannot be recovered')
  const existing = await getDraft(item.date, owner)
  signal.throwIfAborted()
  if (existing && existing.content !== item.content) throw new LegacySaveConflict('Queued save conflicts with an existing draft')
  if (!existing) await putDraft({
    owner, date: item.date, content: item.content, baseVersion: item.baseVersion ?? null,
    baseContent: null, savedAt: item.timestamp, conflicted: true,
  })
}

export async function replaySyncQueue(queue: SyncQueueManager, { owner, signal, onDeleted, onReview }: ReplayOptions) {
  const result = { storageFailed: false, s3Failed: false, expired: false, deletionCancelled: false, s3DeletionCancelled: false }
  const blockedDates = new Set<string>()
  await queue.process(async item => {
    if (signal.aborted) return false
    if (blockedDates.has(item.date)) return 'retry'
    if (item.type === 'SAVE') {
      try {
        await recoverLegacySave(item, owner, signal)
        return !signal.aborted
      } catch (error) {
        result.storageFailed = true
        if (error instanceof LegacySaveConflict) {
          blockedDates.add(item.date)
          return 'retry'
        }
        return false
      }
    }
    // A date alone cannot identify the file the user approved for deletion.
    if (item.type === 'S3_REMOVE' && (typeof item.fileId !== 'string' || !item.fileId.trim())) {
      result.s3DeletionCancelled = true
      return true
    }
    try {
      if (item.type === 'REMOVE') {
        if (!item.fileId || !item.baseVersion) {
          result.deletionCancelled = true
          return true
        }
        await deleteEntry(item.date, signal, { fileId: item.fileId, baseVersion: item.baseVersion }, {
          generation: item.deletionGeneration ?? 0,
        })
        if (signal.aborted) return false
        await onDeleted(item.date, item.fileId, item.timestamp)
      } else {
        await retryS3EntrySync(item.date, item.type === 'S3_REMOVE', item.fileId)
      }
      return !signal.aborted
    } catch (error) {
      if (signal.aborted) return false
      if (error instanceof TokenExpiredError) {
        result.expired = true
        return false
      }
      if (item.type !== 'REMOVE') {
        if (!(error instanceof S3TransferBusyError)) result.s3Failed = true
        return 'retry' as const
      }
      if (error instanceof DeletionReviewRequired) {
        onReview?.(error.review)
        return true
      }
      if (error instanceof SaveConflictError || (error instanceof DriveHttpError && !isTransientDriveError(error))) {
        result.deletionCancelled = true
        return true
      }
      // An interrupted request may already have reached Drive. Keep the
      // original file and version for recovery while other dates proceed.
      return 'retry' as const
    }
  }).catch(() => { result.storageFailed = true })
  return result
}
