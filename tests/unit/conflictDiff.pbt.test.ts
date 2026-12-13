import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  diffConflictDetailed,
  diffConflictLines,
  mergeConflictTexts,
  reviewConflict,
  type ConflictChoice,
} from '../../src/utils/conflictDiff'

const LINE_POOL = ['alpha', 'beta', 'gamma', 'delta', '今日は晴れ', 'コーヒー☕', '  indent', '', 'line\r']
const multilineArb = fc
  .array(fc.oneof(fc.constantFrom(...LINE_POOL), fc.string({ maxLength: 40 }).map(s => s.replace(/\n/g, ' '))), { maxLength: 18 })
  .map(lines => lines.join('\n'))

const inlineTextArb = fc.string({ maxLength: 120 })

describe('conflictDiff property tests', () => {
  it('diffConflictLines preserves both inputs and matches unchanged lines 1-to-1', () => {
    fc.assert(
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

  it('diffConflictLines reports zero changes when texts match up to CRLF normalization', () => {
    fc.assert(
      fc.property(multilineArb, (text) => {
        const lf = text.replace(/\r/g, '')
        const crlf = lf.replace(/\n/g, '\r\n')
        const diff = diffConflictLines(lf, crlf)
        expect(diff.localLines.every(l => !l.changed)).toBe(true)
        expect(diff.remoteLines.every(l => !l.changed)).toBe(true)
      }),
    )
  })

  it('diffConflictDetailed inline segments always reconstruct line text and alternate changed flags', () => {
    fc.assert(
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

  it('mergeConflictTexts satisfies identity and one-sided-edit laws', () => {
    fc.assert(
      fc.property(multilineArb, multilineArb, fc.option(multilineArb, { nil: null }), (a, b, base) => {
        expect(mergeConflictTexts(a, a, base)).toEqual({ text: a, kind: 'three-way' })
        expect(mergeConflictTexts(a, b, b)).toEqual({ text: a, kind: 'three-way' })
        expect(mergeConflictTexts(b, a, b)).toEqual({ text: a, kind: 'three-way' })
      }),
    )
  })

  it('mergeConflictTexts is commutative whenever both sides yield a clean three-way merge', () => {
    fc.assert(
      fc.property(multilineArb, multilineArb, multilineArb, (base, local, remote) => {
        const lr = mergeConflictTexts(local, remote, base)
        const rl = mergeConflictTexts(remote, local, base)
        if (lr.kind === 'three-way' && rl.kind === 'three-way') {
          expect(lr.text).toBe(rl.text)
        }
      }),
    )
  })

  it('reviewConflict records hunks consistently and never throws for any choice sequence', () => {
    const choiceArb = fc.constantFrom<ConflictChoice>('local', 'remote', 'both')
    fc.assert(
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
})
