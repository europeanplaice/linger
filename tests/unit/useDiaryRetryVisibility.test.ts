import { renderHook, act } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useDiaryRetry } from '../../src/hooks/useDiaryRetry'
import { SyncQueueManager } from '../../src/lib/syncQueue'

describe('useDiaryRetry visibilitychange immediate replay', () => {
  it('replays immediately when the page becomes visible and online', async () => {
    const replayDrafts = vi.fn(async () => {})
    const syncQueue = new SyncQueueManager('user@example.com')

    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })

    const { unmount } = renderHook(() =>
      useDiaryRetry({
        isSignedIn: true,
        freshListLoaded: false,
        email: 'user@example.com',
        syncQueue,
        replayDrafts,
        setQueueError: vi.fn(),
        setS3QueueError: vi.fn(),
      }),
    )

    expect(replayDrafts).not.toHaveBeenCalled()

    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })

    expect(replayDrafts).toHaveBeenCalledTimes(1)
    unmount()
  })
})
