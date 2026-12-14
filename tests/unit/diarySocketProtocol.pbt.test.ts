import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  BULK_ID_RE,
  MAX_WS_CLIENT_MESSAGE_BYTES,
  parseSocketClientMessage,
  SEALED,
} from '../../src/lib/diaryProtocol'
import type { DiarySocketClientMessage } from '../../src/types'
import { pbtParams } from './_helpers/pbt'

const WORD_CHAR = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'.split('')
const sealedArb = fc
  .tuple(
    fc.string({ unit: fc.constantFrom(...WORD_CHAR), minLength: 16, maxLength: 16 }),
    fc.string({ unit: fc.constantFrom(...WORD_CHAR), minLength: 22, maxLength: 120 }),
  )
  .map(([tag, body]) => `v1.${tag}.${body}`)

const bulkIdArb = fc.uuid().map(u => u.toLowerCase())

const validMessageArb: fc.Arbitrary<DiarySocketClientMessage> = fc.oneof(
  fc.record({ type: fc.constant('EDITING_STATE' as const), date: fc.option(sealedArb, { nil: null }) }),
  fc.record({
    type: fc.constant('BULK_STATE' as const),
    operationId: bulkIdArb,
    kind: fc.constantFrom<'import' | 'migrate'>('import', 'migrate'),
    state: fc.constantFrom<'started' | 'finished'>('started', 'finished'),
    count: fc.integer({ min: 0, max: 10_000 }),
  }),
  fc.record({
    type: fc.constant('BULK_STATE' as const),
    operationId: bulkIdArb,
    kind: fc.constantFrom<'import' | 'migrate'>('import', 'migrate'),
    state: fc.constantFrom<'started' | 'finished'>('started', 'finished'),
  }),
  fc.constant({ type: 'PREFERENCES_UPDATED' as const }),
  fc.record({ type: fc.constant('SHARE_APPENDED' as const), date: sealedArb }),
  fc.record({
    type: fc.constant('FOLDER_SHARING_REPORT' as const),
    sharing: fc.constantFrom<'private' | 'shared' | 'unknown'>('private', 'shared', 'unknown'),
  }),
)

describe('diarySocketProtocol parseSocketClientMessage property tests', () => {
  it('never throws on arbitrary strings and enforces byte/format invariants on accepted messages', () => {
    expect(parseSocketClientMessage('ping')).toBeNull()
    expect(parseSocketClientMessage('')).toBeNull()

    fc.assert(
      fc.property(fc.string({ maxLength: MAX_WS_CLIENT_MESSAGE_BYTES + 80 }), (raw) => {
        const parsed = parseSocketClientMessage(raw)
        if (parsed === null) return

        expect(raw.length).toBeLessThanOrEqual(MAX_WS_CLIENT_MESSAGE_BYTES)
        expect(raw).not.toBe('ping')

        switch (parsed.type) {
          case 'EDITING_STATE':
            expect(parsed.date === null || SEALED.test(parsed.date)).toBe(true)
            break
          case 'BULK_STATE':
            expect(BULK_ID_RE.test(parsed.operationId)).toBe(true)
            expect(['import', 'migrate']).toContain(parsed.kind)
            expect(['started', 'finished']).toContain(parsed.state)
            if (parsed.count !== undefined) {
              expect(Number.isInteger(parsed.count)).toBe(true)
              expect(parsed.count).toBeGreaterThanOrEqual(0)
            }
            break
          case 'SHARE_APPENDED':
            expect(SEALED.test(parsed.date)).toBe(true)
            break
          case 'FOLDER_SHARING_REPORT':
            expect(['private', 'shared', 'unknown']).toContain(parsed.sharing)
            break
          case 'PREFERENCES_UPDATED':
            break
        }
      }),
      pbtParams(300),
    )
  })

  it('round-trips all valid DiarySocketClientMessage payloads and rejects oversized payloads', () => {
    fc.assert(
      fc.property(validMessageArb, (msg) => {
        const raw = JSON.stringify(msg)
        if (raw.length <= MAX_WS_CLIENT_MESSAGE_BYTES) {
          expect(parseSocketClientMessage(raw)).toEqual(msg)
        } else {
          expect(parseSocketClientMessage(raw)).toBeNull()
        }
      }),
      pbtParams(200),
    )

    fc.assert(
      fc.property(fc.string({ minLength: MAX_WS_CLIENT_MESSAGE_BYTES + 1, maxLength: MAX_WS_CLIENT_MESSAGE_BYTES + 100 }), (oversized) => {
        expect(parseSocketClientMessage(oversized)).toBeNull()
      }),
      pbtParams(50),
    )
  })
})
