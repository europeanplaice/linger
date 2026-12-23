import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { canLeaveDiary, matchesDeleteTarget, needsVersionCheck, withDiaryLock } from '../../src/lib/entryWrites'
import { pbtParams } from './_helpers/pbt'

const token = fc.string({ minLength: 1, maxLength: 32 })
const version = fc.oneof(token, fc.constantFrom('', undefined, null))

describe('shared diary write rules', () => {
  it('permits leaving only after edits and pending writes have cleared', async () => {
    await fc.assert(fc.property(fc.array(fc.constantFrom('edit', 'discard', 'start', 'finish')), events => {
      let dirty = false
      let pending = 0
      for (const event of events) {
        if (event === 'edit') dirty = true
        if (event === 'discard') dirty = false
        if (event === 'start') { pending++; dirty = false }
        if (event === 'finish' && pending > 0) pending--
        expect(canLeaveDiary(dirty, pending > 0)).toBe(!(dirty || pending))
      }
    }), pbtParams(100))
  })

  it('allows creates, matching updates and explicit overrides without conflict resolution', async () => {
    await fc.assert(fc.property(token, version, version, fc.boolean(), (id, disk, base, force) => {
      expect(needsVersionCheck(null, base, force)).toBe(!force && base != null)
      const current = { id, version: disk }
      expect(needsVersionCheck(current, base, force)).toBe(!(force || (Boolean(disk) && disk === base)))
      expect(needsVersionCheck(current, disk)).toBe(!disk)
      expect(needsVersionCheck(current, id, true)).toBe(false)
    }), pbtParams(300))
  })

  it('rejects changing either part of a verified deletion target or dropping its version', async () => {
    await fc.assert(fc.property(token, token, (id, version) => {
      const current = { id, version }
      expect(matchesDeleteTarget(current, id, version)).toBe(true)
      expect(matchesDeleteTarget(current, id + '!', version)).toBe(false)
      expect(matchesDeleteTarget(current, id, version + '!')).toBe(false)
      for (const missing of [undefined, '']) {
        expect(matchesDeleteTarget({ id, version: missing }, id, missing)).toBe(false)
      }
    }), pbtParams(200))
  })

  it('serializes same-key callbacks exactly once and releases after rejection', async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.boolean(), { minLength: 2, maxLength: 10 }),
      async (scheduler, failures) => {
        let active = 0
        let peak = 0
        const calls: number[] = []
        const tasks = failures.map(async (fail, index) => {
          await scheduler.schedule(Promise.resolve(), 'arrive ' + index)
          return withDiaryLock('test-entry', async () => {
            calls.push(index)
            peak = Math.max(peak, ++active)
            try {
              await scheduler.schedule(Promise.resolve(), 'finish ' + index)
              if (fail) throw new Error('write ' + index)
              return index
            } finally {
              active--
            }
          })
        })
        const results = await scheduler.waitFor(Promise.allSettled(tasks))
        expect(peak).toBe(1)
        expect(calls.sort((a, b) => a - b)).toEqual(failures.map((_, i) => i))
        expect(results).toEqual(failures.map((fail, i) => fail
          ? { status: 'rejected', reason: new Error('write ' + i) }
          : { status: 'fulfilled', value: i }))
      }), pbtParams(100))
  })
})
