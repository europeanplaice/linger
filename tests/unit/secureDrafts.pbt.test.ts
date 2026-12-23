import 'fake-indexeddb/auto'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { setActiveAccount } from '../../src/lib/accountSession'
import type { DraftEntry } from '../../src/lib/diaryCache'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import {
  clearSecureDraftConflict,
  deleteSecureDraft,
  getAllSecureDrafts,
  getSecureDraft,
  markSecureDraftConflicted,
  putSecureDraft,
} from '../../src/lib/secureDrafts'
import { pbtParams } from './_helpers/pbt'

afterEach(() => {
  clearVaultKey()
  setActiveAccount(null)
})

const DATE_A = '2026-06-10'
const DATE_B = '2026-06-11'
const DATE_C = '2026-06-12'

const contentArb = fc.constantFrom('draft-1', 'draft-2', 'draft-3', '今日は晴れ', '')
const fileIdArb = fc.option(fc.constantFrom('file-1', 'file-2'), { nil: null })
const versionArb = fc.option(fc.constantFrom('1', '2', '3'), { nil: null })
const baseContentArb = fc.option(fc.constantFrom('base-a', 'base-b'), { nil: null })

function makeDraftArb(owner: string, dateArb: fc.Arbitrary<string>): fc.Arbitrary<DraftEntry> {
  return fc.record({
    owner: fc.constant(owner),
    date: dateArb,
    content: contentArb,
    baseFileId: fileIdArb,
    baseVersion: versionArb,
    baseContent: baseContentArb,
    savedAt: fc.integer({ min: 1, max: 6 }),
    recoveryOnly: fc.boolean(),
    conflicted: fc.option(fc.constant(true), { nil: undefined }),
  }).map(({ conflicted, ...rest }) => (conflicted ? { ...rest, conflicted } : rest))
}

type DraftOp =
  | { kind: 'put'; draft: DraftEntry }
  | { kind: 'delete'; date: string; expectedContent?: string; expectedSavedAt?: number }
  | { kind: 'markConflicted'; expected: DraftEntry }
  | { kind: 'clearConflict'; date: string }

function makeOpArb(owner: string, dateArb: fc.Arbitrary<string>): fc.Arbitrary<DraftOp> {
  const draftArb = makeDraftArb(owner, dateArb)
  return fc.oneof(
    draftArb.map(draft => ({ kind: 'put' as const, draft })),
    fc.record({
      kind: fc.constant('delete' as const),
      date: dateArb,
      expectedContent: fc.option(contentArb, { nil: undefined }),
      expectedSavedAt: fc.option(fc.integer({ min: 1, max: 6 }), { nil: undefined }),
    }),
    draftArb.map(expected => ({ kind: 'markConflicted' as const, expected })),
    dateArb.map(date => ({ kind: 'clearConflict' as const, date })),
  )
}

function applyModelOp(model: Map<string, DraftEntry>, op: DraftOp): { ok?: boolean; threw?: boolean } {
  if (op.kind === 'put') {
    const existing = model.get(op.draft.date)
    if (
      existing &&
      (existing.savedAt > op.draft.savedAt ||
        (existing.savedAt === op.draft.savedAt && existing.content !== op.draft.content))
    ) {
      return { threw: true }
    }
    model.set(op.draft.date, { ...op.draft })
    return { threw: false }
  }
  if (op.kind === 'delete') {
    const existing = model.get(op.date)
    if (!existing) return {}
    if (op.expectedContent !== undefined && existing.content !== op.expectedContent) return {}
    if (op.expectedSavedAt !== undefined && existing.savedAt !== op.expectedSavedAt) return {}
    model.delete(op.date)
    return {}
  }
  if (op.kind === 'markConflicted') {
    const existing = model.get(op.expected.date)
    if (
      !existing ||
      existing.content !== op.expected.content ||
      existing.savedAt !== op.expected.savedAt ||
      existing.baseFileId !== op.expected.baseFileId ||
      existing.baseVersion !== op.expected.baseVersion ||
      existing.baseContent !== op.expected.baseContent ||
      existing.conflicted !== op.expected.conflicted
    ) {
      return { ok: false }
    }
    model.set(op.expected.date, { ...existing, conflicted: true })
    return { ok: true }
  }
  const existing = model.get(op.date)
  if (!existing || !existing.conflicted) return { ok: false }
  const rest: DraftEntry = { ...existing }
  delete rest.conflicted
  model.set(op.date, rest)
  return { ok: true }
}

async function runDraftOp(owner: string, op: DraftOp): Promise<{ ok?: boolean; threw?: boolean }> {
  if (op.kind === 'put') {
    try {
      await putSecureDraft(op.draft)
      return { threw: false }
    } catch {
      return { threw: true }
    }
  }
  if (op.kind === 'delete') {
    await deleteSecureDraft(owner, op.date, op.expectedContent, op.expectedSavedAt)
    return {}
  }
  if (op.kind === 'markConflicted') {
    return { ok: await markSecureDraftConflicted(op.expected) }
  }
  return { ok: await clearSecureDraftConflict(owner, op.date) }
}

describe('secureDrafts concurrency and monotonicity property tests', () => {
  it('matches sequential reference semantics and preserves savedAt monotonicity across concurrent bursts', async () => {
    const owner = 'pbt-drafts@example.com'
    const userId = 'pbt-drafts-vault'
    const opArb = makeOpArb(owner, fc.constant(DATE_A))

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(opArb, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 5 }),
        async (batches) => {
          await unlockVaultWithKey(userId, new Uint8Array(32).fill(3))
          setActiveAccount(`email:${owner}`, false, owner)
          await deleteSecureDraft(owner, DATE_A)

          const model = new Map<string, DraftEntry>()

          for (const batch of batches) {
            const prevSavedAt = model.get(DATE_A)?.savedAt
            const expectedResults = batch.map(op => applyModelOp(model, op))
            // Wait-free concurrent launch: withDraftWriteLock must serialize all ops in invocation order.
            const actualResults = await Promise.all(batch.map(op => runDraftOp(owner, op)))
            expect(actualResults).toEqual(expectedResults)

            const stored = await getSecureDraft(owner, DATE_A)
            expect(stored).toEqual(model.get(DATE_A))

            // Monotonicity when no delete occurred in this batch: savedAt never regresses.
            if (prevSavedAt !== undefined && stored && !batch.some(op => op.kind === 'delete')) {
              expect(stored.savedAt).toBeGreaterThanOrEqual(prevSavedAt)
            }
          }
        },
      ),
      pbtParams(30),
    )
  }, 30_000)

  it('isolates concurrent operations across dates and returns sorted getAllSecureDrafts', async () => {
    const owner = 'pbt-multidate@example.com'
    const userId = 'pbt-multidate-vault'
    const opArb = makeOpArb(owner, fc.constantFrom(DATE_A, DATE_B, DATE_C))

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 12 }), async (ops) => {
        await unlockVaultWithKey(userId, new Uint8Array(32).fill(9))
        setActiveAccount(`email:${owner}`, false, owner)
        await Promise.all([
          deleteSecureDraft(owner, DATE_A),
          deleteSecureDraft(owner, DATE_B),
          deleteSecureDraft(owner, DATE_C),
        ])

        const model = new Map<string, DraftEntry>()
        const expected = ops.map(op => applyModelOp(model, op))
        const actual = await Promise.all(ops.map(op => runDraftOp(owner, op)))
        expect(actual).toEqual(expected)

        const all = await getAllSecureDrafts(owner)
        const expectedAll = Array.from(model.values()).sort((a, b) => a.date.localeCompare(b.date))
        expect(all).toEqual(expectedAll)
      }),
      pbtParams(30),
    )
  }, 30_000)
})
