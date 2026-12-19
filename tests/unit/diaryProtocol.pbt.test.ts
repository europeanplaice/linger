import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { ENTRY_KEY, parseCommand, SEALED, type WriteCommand } from '../../src/lib/diaryProtocol'

const WORD_CHAR = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'.split('')
const HEX_CHAR = '0123456789abcdef'.split('')

const entryKeyArb = fc.string({ unit: fc.constantFrom(...WORD_CHAR), minLength: 43, maxLength: 43 })
const sealedTagArb = fc.string({ unit: fc.constantFrom(...WORD_CHAR), minLength: 16, maxLength: 16 })
const sealedBodyArb = fc.string({ unit: fc.constantFrom(...WORD_CHAR), minLength: 22, maxLength: 120 })
const sealedArb = fc.tuple(sealedTagArb, sealedBodyArb).map(([tag, body]) => `v1.${tag}.${body}`)
const sealedEventArb = fc.option(sealedArb.filter(s => s.length <= 512), { nil: null })
const uuidArb = fc.tuple(
  fc.string({ unit: fc.constantFrom(...HEX_CHAR), minLength: 8, maxLength: 8 }),
  fc.string({ unit: fc.constantFrom(...HEX_CHAR), minLength: 4, maxLength: 4 }),
  fc.string({ unit: fc.constantFrom(...HEX_CHAR), minLength: 4, maxLength: 4 }),
  fc.string({ unit: fc.constantFrom(...HEX_CHAR), minLength: 4, maxLength: 4 }),
  fc.string({ unit: fc.constantFrom(...HEX_CHAR), minLength: 12, maxLength: 12 }),
).map(([a, b, c, d, e]) => `${a}-${b}-${c}-${d}-${e}`)

const validCommandArb: fc.Arbitrary<WriteCommand> = fc.oneof(
  fc.constant<WriteCommand>({ action: 'inspect' }),
  fc.record({ action: fc.constant('hint' as const), entryKey: entryKeyArb }),
  fc.record({ action: fc.constant('acquire' as const), entryKey: entryKeyArb }),
  fc.record({
    action: fc.constant('retire' as const),
    entryKey: entryKeyArb,
    pending: sealedArb,
    newKey: entryKeyArb,
    hint: sealedArb,
    event: sealedEventArb,
  }),
  fc.record({ action: fc.constant('release' as const), entryKey: entryKeyArb, lease: uuidArb }),
  fc.record({
    action: fc.constant('stage' as const),
    entryKey: entryKeyArb,
    lease: uuidArb,
    pending: sealedArb,
  }),
  fc.record({
    action: fc.constant('finish' as const),
    entryKey: entryKeyArb,
    lease: uuidArb,
    hint: fc.option(sealedArb, { nil: null }),
    event: sealedEventArb,
  }),
  fc.record({
    action: fc.constant('finish' as const),
    entryKey: entryKeyArb,
    lease: uuidArb,
    hint: sealedArb,
    event: sealedArb,
    keep: fc.constant(true as const),
  }),
)

describe('diaryProtocol property tests', () => {
  it('never throws on arbitrary unknown inputs and validates returned structure', async () => {
    await fc.assert(
      fc.property(fc.anything(), (value) => {
        const parsed = parseCommand(value)
        if (parsed === null) return
        if (parsed.action === 'inspect') {
          expect(Object.keys(parsed)).toEqual(['action'])
          return
        }
        expect(ENTRY_KEY.test(parsed.entryKey)).toBe(true)
        if (parsed.action === 'retire') {
          expect(SEALED.test(parsed.pending)).toBe(true)
          expect(ENTRY_KEY.test(parsed.newKey)).toBe(true)
          expect(SEALED.test(parsed.hint)).toBe(true)
          expect(parsed.event === null || (parsed.event.length <= 512 && SEALED.test(parsed.event))).toBe(true)
        } else if (parsed.action === 'stage') {
          expect(SEALED.test(parsed.pending)).toBe(true)
        } else if (parsed.action === 'finish') {
          expect(parsed.hint === null || SEALED.test(parsed.hint)).toBe(true)
          expect(parsed.event === null || (parsed.event.length <= 512 && SEALED.test(parsed.event))).toBe(true)
        }
      }),
      { numRuns: 500 },
    )
  })

  it('round-trips all valid WriteCommand shapes', async () => {
    await fc.assert(
      fc.property(validCommandArb, (cmd) => {
        expect(parseCommand(cmd)).toEqual(cmd)
      }),
    )
  })

  it('rejects valid commands if any unexpected key is attached', async () => {
    await fc.assert(
      fc.property(
        validCommandArb,
        fc.string({ minLength: 1 }).filter(k => !['action', 'entryKey', 'lease', 'pending', 'newKey', 'hint', 'event', 'keep'].includes(k)),
        fc.anything(),
        (cmd, extraKey, extraVal) => {
          const mutated: Record<string, unknown> = { ...cmd }
          Object.defineProperty(mutated, extraKey, {
            value: extraVal,
            enumerable: true,
            configurable: true,
            writable: true,
          })
          expect(parseCommand(mutated)).toBeNull()
        },
      ),
    )
  })
})
