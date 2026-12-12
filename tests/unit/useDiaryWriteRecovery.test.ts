import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DeletionReviewRequired, keepUpdatedEntry, recoverDiaryWrites } from '../../src/api/diaryWrites'
import { useDiaryWriteRecovery } from '../../src/hooks/useDiaryWriteRecovery'
import { broadcastMessage } from '../../src/utils/tabSync'
import { deferred } from '../helpers/deferred'

vi.mock('../../src/api/diaryWrites', async original => ({
  ...await original<typeof import('../../src/api/diaryWrites')>(),
  keepUpdatedEntry: vi.fn(),
  recoverDiaryWrites: vi.fn(),
}))
vi.mock('../../src/utils/tabSync', () => ({ broadcastMessage: vi.fn() }))

const review = { date: '2026-12-01', fileId: 'original-file', version: '4', pending: 'sealed' }
afterEach(() => { cleanup(); vi.resetAllMocks() })

it('requires another decision when Drive changes during review', async () => {
  const refresh = vi.fn()
  vi.mocked(recoverDiaryWrites).mockResolvedValue({ recovered: false, active: false, reviews: [review] })
  const { result } = renderHook(() => useDiaryWriteRecovery('account', true, refresh, vi.fn()))
  await waitFor(() => expect(result.current.reviews).toEqual([review]))
  expect(keepUpdatedEntry).not.toHaveBeenCalled()
  const changed = { ...review, version: '5' }
  vi.mocked(keepUpdatedEntry).mockRejectedValueOnce(new DeletionReviewRequired(changed))
  await act(() => result.current.keep(review))
  expect(result.current.failed).toBe(review.date)
  expect(result.current.reviews).toEqual([changed])
  expect(refresh).not.toHaveBeenCalled()
  await act(() => result.current.keep(changed))
  expect(result.current.reviews).toEqual([])
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(broadcastMessage).toHaveBeenCalledExactlyOnceWith({ type: 'DIARY_UPDATED', date: review.date })
})

it('aborts an outstanding confirmation when switching accounts', async () => {
  const refresh = vi.fn()
  const gate = deferred<void>()
  vi.mocked(keepUpdatedEntry).mockReturnValue(gate.promise)
  const { result, rerender } = renderHook(account => useDiaryWriteRecovery(account, false, refresh, vi.fn()), { initialProps: 'first' })
  act(() => result.current.report(review))
  let pending!: Promise<void>
  act(() => { pending = result.current.keep(review) })
  const signal = vi.mocked(keepUpdatedEntry).mock.calls[0][1]
  rerender('second')
  expect(signal?.aborted).toBe(true)
  await act(async () => { gate.resolve(); await pending })
  expect(result.current.reviews).toEqual([])
  expect(refresh).not.toHaveBeenCalled()
  expect(broadcastMessage).not.toHaveBeenCalled()
})
