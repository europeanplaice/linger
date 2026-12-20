import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  diffConflictDetailed,
  diffConflictLines,
  mergeConflictTexts,
  reviewConflict,
  type ConflictChoice,
} from '../../src/utils/conflictDiff'
import { pbtParams } from './_helpers/pbt'

const LINE_POOL = ['alpha', 'beta', 'gamma', 'delta', '今日は晴れ', 'コーヒー☕', '  indent', '', 'line\r']
const multilineArb = fc
  .array(fc.oneof(fc.constantFrom(...LINE_POOL), fc.string({ maxLength: 40 }).map(s => s.replace(/\n/g, ' '))), { maxLength: 18 })
  .map(lines => lines.join('\n'))

const inlineTextArb = fc.string({ maxLength: 120 })

describe('conflictDiff property tests', () => {
  it('preserves ordered matching and marks changes in large texts with duplicate lines', async () => {
    await fc.assert(fc.property(
      fc.integer({ min: 1, max: 499 }),
      (count) => {
        const local = ['start', ...Array(count).fill('a'), ...Array(500 - count).fill('b'), 'end']
        const remote = ['start', ...Array(500 - count).fill('a'), ...Array(count).fill('b'), 'end']
        fc.pre(count !== 250)
        const diff = diffConflictLines(local.join('\n'), remote.join('\n'))
        expect(diff.localLines.some(line => line.changed)).toBe(true)
        expect(diff.remoteLines.some(line => line.changed)).toBe(true)
        expect(diff.localLines.filter(line => !line.changed).map(line => line.text))
          .toEqual(diff.remoteLines.filter(line => !line.changed).map(line => line.text))
      },
    ))
  })

  it('marks reordered lines in the large-text fallback', () => {
    const local = Array.from({ length: 501 }, (_, i) => `line ${i}`)
    const remote = [...local]
    ;[remote[100], remote[400]] = [remote[400], remote[100]]
    const diff = diffConflictDetailed(local.join('\n'), remote.join('\n'))
    expect(diff.localLines[100].changed).toBe(true)
    expect(diff.remoteLines[400].changed).toBe(true)
    expect(diff.localLines[0].changed).toBe(false)
    expect(diff.localLines[500].changed).toBe(false)
  })
  it('diffConflictLines preserves both inputs and matches unchanged lines 1-to-1', async () => {
    await fc.assert(
      fc.property(multilineArb, multilineArb, (local, remote) => {
        const diff = diffConflictLines(local, remote)
        const expectedLocal = local === '' ? [] : local.replace(/\r\n/g, '\n').split('\n')
        const expectedRemote = remote === '' ? [] : remote.replace(/\r\n/g, '\n').split('\n')

        expect(diff.localLines.map(l => l.text)).toEqual(expectedLocal)
        expect(diff.remoteLines.map(l => l.text)).toEqual(expectedRemote)

        const unchangedLocal = diff.localLines.filter(l => !l.changed).map(l => l.text)
        const unchangedRemote = diff.remoteLines.filter(l => !l.changed).map(l => l.text)
        expect(unchangedLocal).toEqual(unchangedRemote)
      }),
    )
  })

  it('diffConflictLines reports zero changes when texts match up to CRLF normalization', async () => {
    await fc.assert(
      fc.property(multilineArb, (text) => {
        const lf = text.replace(/\r/g, '')
        const crlf = lf.replace(/\n/g, '\r\n')
        const diff = diffConflictLines(lf, crlf)
        expect(diff.localLines.every(l => !l.changed)).toBe(true)
        expect(diff.remoteLines.every(l => !l.changed)).toBe(true)
      }),
    )
  })

  it('diffConflictDetailed inline segments always reconstruct line text and alternate changed flags', async () => {
    await fc.assert(
      fc.property(inlineTextArb, inlineTextArb, (local, remote) => {
        const diff = diffConflictDetailed(local, remote)
        for (const side of [diff.localLines, diff.remoteLines]) {
          for (const line of side) {
            if (!line.segments) continue
            expect(line.segments.length).toBeGreaterThan(0)
            expect(line.segments.map(s => s.text).join('')).toBe(line.text)
            expect(line.segments.some(s => !s.changed)).toBe(true)
            for (let i = 0; i < line.segments.length; i++) {
              expect(line.segments[i].text.length).toBeGreaterThan(0)
              if (i > 0) expect(line.segments[i].changed).not.toBe(line.segments[i - 1].changed)
            }
          }
        }
      }),
    )
  })

  it('mergeConflictTexts satisfies identity and one-sided-edit laws', async () => {
    await fc.assert(
      fc.property(multilineArb, multilineArb, fc.option(multilineArb, { nil: null }), (a, b, base) => {
        expect(mergeConflictTexts(a, a, base)).toEqual({ text: a, kind: 'three-way' })
        expect(mergeConflictTexts(a, b, b)).toEqual({ text: a, kind: 'three-way' })
        expect(mergeConflictTexts(b, a, b)).toEqual({ text: a, kind: 'three-way' })
      }),
    )
  })

  it('mergeConflictTexts is commutative whenever both sides yield a clean three-way merge', async () => {
    await fc.assert(
      fc.property(multilineArb, multilineArb, multilineArb, (base, local, remote) => {
        const lr = mergeConflictTexts(local, remote, base)
        const rl = mergeConflictTexts(remote, local, base)
        if (lr.kind === 'three-way' && rl.kind === 'three-way') {
          expect(lr.text).toBe(rl.text)
        }
      }),
    )
  })

  it('reviewConflict records hunks consistently and never throws for any choice sequence', async () => {
    const choiceArb = fc.constantFrom<ConflictChoice>('local', 'remote', 'both')
    await fc.assert(
      fc.property(
        multilineArb,
        multilineArb,
        fc.option(multilineArb, { nil: null }),
        fc.array(choiceArb, { maxLength: 10 }),
        (local, remote, base, choices) => {
          const reviewed = reviewConflict(local, remote, base, choices)
          expect(typeof reviewed.text).toBe('string')
          if (reviewed.kind === 'three-way' || reviewed.kind === 'auto-append') {
            expect(reviewed.hunks).toEqual([])
          }
          if (base === null && local !== '' && remote !== '' && local !== remote) {
            expect(reviewed.kind).toBe('combined')
            expect(reviewed.text).toContain(local)
            expect(reviewed.text).toContain(remote)
          }
        },
      ),
    )
  })

  it('auto-merges concurrent EOF line appends while deduplicating shared appended prefix', async () => {
    const appendLineArb = fc.constantFrom('朝の散歩', '昼のコーヒー☕', '夜の読書', '買い物メモ', 'extra line')
    const baseArb = fc
      .array(fc.constantFrom('base-1', 'base-2', '日記本文', '今日のできごと'), { minLength: 1, maxLength: 5 })
      .chain(lines => fc.boolean().map(trailingNl => lines.join('\n') + (trailingNl ? '\n' : '')))

    await fc.assert(
      fc.property(
        baseArb,
        fc.array(appendLineArb, { maxLength: 4 }),
        fc.array(appendLineArb, { minLength: 1, maxLength: 4 }),
        fc.array(appendLineArb, { minLength: 1, maxLength: 4 }),
        (base, sharedExtra, localOnly, remoteOnly) => {
          fc.pre(localOnly[0] !== remoteOnly[0])
          const prefix = base.endsWith('\n') ? base : `${base}\n`
          const local = prefix + [...sharedExtra, ...localOnly].join('\n')
          const remote = prefix + [...sharedExtra, ...remoteOnly].join('\n')

          const merged = mergeConflictTexts(local, remote, base)
          const ambiguous = remoteOnly.some((_, i) => localOnly.every((v, j) => remoteOnly[i+j] === v)) ||
            localOnly.some((_, i) => remoteOnly.every((v, j) => localOnly[i+j] === v))
          expect(merged.kind).toBe(ambiguous ? 'combined' : 'auto-append')
          expect(merged.text).toBe(prefix + [...sharedExtra, ...remoteOnly, ...localOnly].join('\n'))
          const replay = reviewConflict(local, merged.text, base, ['remote'])
          expect(replay.kind).toBe('combined')
          expect(replay.text).toBe(merged.text)
        },
      ),
      pbtParams(150),
    )
  })

  it('cleanly three-way merges disjoint line edits and remains commutative on unique-line bases', async () => {
    const lineTagArb = fc.constantFrom('alpha', 'beta', '今日', '☕', 'line')
    const uniqueBaseArb = fc
      .integer({ min: 4, max: 10 })
      .chain(len =>
        fc.tuple(
          fc.array(lineTagArb, { minLength: len, maxLength: len }),
          fc.integer({ min: 0, max: len - 1 }),
          fc.integer({ min: 0, max: len - 1 }),
          fc.constantFrom<'insert' | 'delete' | 'replace'>('insert', 'delete', 'replace'),
          fc.constantFrom<'insert' | 'delete' | 'replace'>('insert', 'delete', 'replace'),
          fc.stringMatching(/^[a-zA-Z0-9]{1,8}$/),
          fc.stringMatching(/^[a-zA-Z0-9]{1,8}$/),
        ).filter(([, i, j]) => Math.abs(i - j) >= 2),
      )

    await fc.assert(
      fc.property(uniqueBaseArb, ([tags, i, j, opA, opB, payloadA, payloadB]) => {
        const baseLines = tags.map((tag, idx) => `${idx}:${tag}`)
        const applyEdit = (lines: string[], idx: number, op: 'insert' | 'delete' | 'replace', payload: string) => {
          const out = [...lines]
          if (op === 'insert') out.splice(idx, 0, `ins-${idx}:${payload}`)
          else if (op === 'delete') out.splice(idx, 1)
          else out[idx] = `rep-${idx}:${payload}`
          return out
        }

        const base = baseLines.join('\n')
        const local = applyEdit(baseLines, i, opA, payloadA).join('\n')
        const remote = applyEdit(baseLines, j, opB, payloadB).join('\n')

        const lr = mergeConflictTexts(local, remote, base)
        const rl = mergeConflictTexts(remote, local, base)
        expect(lr.kind).toBe('three-way')
        expect(rl.kind).toBe('three-way')
        expect(lr.text).toBe(rl.text)
      }),
      pbtParams(150),
    )
  })

  it('never silently drops or restores a line moved on one side and deleted on the other', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 4, max: 9 }),
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 0, max: 8 }),
        (len, rawFrom, rawTo) => {
          const from = rawFrom % len
          const to = rawTo % len
          fc.pre(from !== to)

          const baseLines = Array.from({ length: len }, (_, k) => `item-${k}`)
          const moved = [...baseLines]
          const [picked] = moved.splice(from, 1)
          moved.splice(to, 0, picked)

          const deleted = baseLines.filter((_, k) => k !== from)

          const base = baseLines.join('\n')
          const movedText = moved.join('\n')
          const deletedText = deleted.join('\n')

          expect(mergeConflictTexts(movedText, deletedText, base).kind).toBe('combined')
          expect(mergeConflictTexts(deletedText, movedText, base).kind).toBe('combined')
        },
      ),
      pbtParams(120),
    )
  })

  it('flags competing moves of the same line to distinct positions for review', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 5, max: 10 }),
        fc.integer({ min: 0, max: 9 }),
        fc.integer({ min: 0, max: 9 }),
        fc.integer({ min: 0, max: 9 }),
        (len, rawFrom, rawTo1, rawTo2) => {
          const from = rawFrom % len
          const to1 = rawTo1 % len
          const to2 = rawTo2 % len
          fc.pre(from !== to1 && from !== to2 && to1 !== to2)

          const baseLines = Array.from({ length: len }, (_, k) => `line-${k}`)
          const moveLine = (target: number) => {
            const copy = [...baseLines]
            const [item] = copy.splice(from, 1)
            copy.splice(target, 0, item)
            return copy.join('\n')
          }

          const base = baseLines.join('\n')
          expect(mergeConflictTexts(moveLine(to1), moveLine(to2), base).kind).toBe('combined')
        },
      ),
      pbtParams(100),
    )
  })

  it('merges disjoint grapheme edits within a single line and defers touching/overlapping edits', async () => {
    const graphemeTokenArb = fc.constantFrom('あ', 'い', 'う', '日', '記', '☕', '👩🏽‍💻', '👍🏽', 'A', 'B', 'C', '1', '2')
    const replacementArb = fc.constantFrom('Ｘ', 'Ｙ', '絵', '🍵', 'Z')

    await fc.assert(
      fc.property(
        fc.array(graphemeTokenArb, { minLength: 5, maxLength: 9 }),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 3 }),
        replacementArb,
        replacementArb,
        (rawTokens, gapBeforeMid, gapMid, repLeft, repRight) => {
          // Prefix each token uniquely by position only via distinct surrounding anchors,
          // so prefix/suffix matching in mergeLine resolves unambiguously.
          const tokens = rawTokens.map((tok, idx) => `${tok}${String.fromCodePoint(0x2460 + idx)}`)
          const leftIdx = gapBeforeMid % (tokens.length - 3)
          const rightIdx = Math.min(tokens.length - 1, leftIdx + 1 + (gapMid % 2) + 1)
          fc.pre(rightIdx - leftIdx >= 2)
          fc.pre(repLeft !== tokens[leftIdx] && repRight !== tokens[rightIdx])

          const base = tokens.join('')
          const localTokens = [...tokens]
          localTokens[leftIdx] = repLeft
          const remoteTokens = [...tokens]
          remoteTokens[rightIdx] = repRight

          const expected = [...tokens]
          expected[leftIdx] = repLeft
          expected[rightIdx] = repRight

          const merged = mergeConflictTexts(localTokens.join(''), remoteTokens.join(''), base)
          expect(merged).toEqual({ text: expected.join(''), kind: 'three-way' })

          // Touching edits (adjacent tokens, zero untouched gap) must defer to review.
          const adjacentIdx = leftIdx + 1
          fc.pre(repRight !== tokens[adjacentIdx])
          const touchingRemote = [...tokens]
          touchingRemote[adjacentIdx] = repRight
          expect(mergeConflictTexts(localTokens.join(''), touchingRemote.join(''), base).kind).toBe('combined')
        },
      ),
      pbtParams(120),
    )
  })

  it('reviewConflict applies uniform local/remote choices consistently across all hunks', async () => {
    const choiceArb = fc.constantFrom<ConflictChoice>('local', 'remote', 'both')
    await fc.assert(
      fc.property(
        multilineArb,
        multilineArb,
        fc.option(multilineArb, { nil: null }),
        fc.array(choiceArb, { maxLength: 8 }),
        (local, remote, base, rawChoices) => {
          const initial = reviewConflict(local, remote, base)
          const allLocal = reviewConflict(local, remote, base, Array(initial.hunks.length).fill('local'))
          const allRemote = reviewConflict(local, remote, base, Array(initial.hunks.length).fill('remote'))
          const custom = reviewConflict(local, remote, base, rawChoices)

          expect(allLocal.hunks).toEqual(initial.hunks)
          expect(allRemote.hunks).toEqual(initial.hunks)
          expect(custom.hunks).toEqual(initial.hunks)

          if (initial.hunks.length === 0) {
            expect(allLocal.text).toBe(initial.text)
            expect(allRemote.text).toBe(initial.text)
          }
          if (base === null && local !== '' && remote !== '' && local !== remote) {
            expect(initial.hunks).toEqual([])
            expect(initial.kind).toBe('combined')
          }
        },
      ),
      pbtParams(120),
    )

    // Edit-derived multi-hunk conflicts: verify each hunk choice selects its exact side
    // while keeping non-conflicting three-way edits intact.
    await fc.assert(
      fc.property(
        fc.integer({ min: 6, max: 10 }),
        fc.stringMatching(/^[a-zA-Z0-9]{1,8}$/),
        fc.stringMatching(/^[a-zA-Z0-9]{1,8}$/),
        fc.stringMatching(/^[a-zA-Z0-9]{1,8}$/),
        fc.constantFrom<ConflictChoice>('local', 'remote'),
        fc.constantFrom<ConflictChoice>('local', 'remote'),
        (len, sufA, sufB, sufC, choice1, choice2) => {
          const baseLines = Array.from({ length: len }, (_, idx) => `row-${idx}`)
          const localLines = [...baseLines]
          const remoteLines = [...baseLines]
          // Clean local edit at 0, untouched anchor at 1, hunk 1 at 2, anchor at 3, hunk 2 at 4.
          localLines[0] = `clean-${sufA}`
          localLines[2] = `L2-${sufB}`
          remoteLines[2] = `R2-${sufC}`
          localLines[4] = `L4-${sufB}`
          remoteLines[4] = `R4-${sufC}`

          const res = reviewConflict(localLines.join('\n'), remoteLines.join('\n'), baseLines.join('\n'), [choice1, choice2])
          expect(res.hunks).toEqual([
            { local: `L2-${sufB}`, remote: `R2-${sufC}` },
            { local: `L4-${sufB}`, remote: `R4-${sufC}` },
          ])
          const outLines = res.text.split('\n')
          expect(outLines[0]).toBe(`clean-${sufA}`)
          expect(outLines[2]).toBe(choice1 === 'local' ? `L2-${sufB}` : `R2-${sufC}`)
          expect(outLines[4]).toBe(choice2 === 'local' ? `L4-${sufB}` : `R4-${sufC}`)
        },
      ),
      pbtParams(120),
    )
  })
})
