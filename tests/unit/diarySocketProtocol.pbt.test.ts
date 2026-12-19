import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  BULK_ID_RE,
  ENTRY_KEY,
  MAX_WS_CLIENT_MESSAGE_BYTES,
  MAX_WS_WRITE_RPC_BYTES,
  parseSocketClientMessage,
  parseSocketWriteRpc,
  SEALED,
  type WriteCommand,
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
  it('never throws on arbitrary strings and enforces byte/format invariants on accepted messages', async () => {
    expect(parseSocketClientMessage('ping')).toBeNull()
    expect(parseSocketClientMessage('')).toBeNull()

    await fc.assert(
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

  it('round-trips all valid DiarySocketClientMessage payloads and rejects oversized payloads', async () => {
    await fc.assert(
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

    await fc.assert(
      fc.property(fc.string({ minLength: MAX_WS_CLIENT_MESSAGE_BYTES + 1, maxLength: MAX_WS_CLIENT_MESSAGE_BYTES + 100 }), (oversized) => {
        expect(parseSocketClientMessage(oversized)).toBeNull()
      }),
      pbtParams(50),
    )
  })
})

const entryKeyArb = fc.string({ unit: fc.constantFrom(...WORD_CHAR), minLength: 43, maxLength: 43 })
const leaseArb = fc.uuid().map(u => u.toLowerCase())

const validWriteCommandArb: fc.Arbitrary<WriteCommand> = fc.oneof(
  fc.constant({ action: 'inspect' as const }),
  fc.record({ action: fc.constant('hint' as const), entryKey: entryKeyArb }),
  fc.record({ action: fc.constant('acquire' as const), entryKey: entryKeyArb }),
  fc.record({ action: fc.constant('release' as const), entryKey: entryKeyArb, lease: leaseArb }),
  fc.record({
    action: fc.constant('stage' as const),
    entryKey: entryKeyArb,
    lease: leaseArb,
    pending: sealedArb,
  }),
  fc.record({
    action: fc.constant('finish' as const),
    entryKey: entryKeyArb,
    lease: leaseArb,
    hint: fc.option(sealedArb, { nil: null }),
    event: fc.option(sealedArb, { nil: null }),
  }),
  fc.record({
    action: fc.constant('rollover' as const),
    entryKey: entryKeyArb,
    lease: leaseArb,
    hint: fc.option(sealedArb, { nil: null }),
    event: fc.option(sealedArb, { nil: null }),
  }),
)

describe('diarySocketProtocol parseSocketWriteRpc property tests', () => {
  it('never throws on arbitrary strings and enforces size/format invariants', async () => {
    expect(parseSocketWriteRpc('')).toBeNull()
    expect(parseSocketWriteRpc('ping')).toBeNull()

    await fc.assert(
      fc.property(fc.string({ maxLength: MAX_WS_WRITE_RPC_BYTES + 80 }), (raw) => {
        const parsed = parseSocketWriteRpc(raw)
        if (parsed === null) return

        expect(raw.length).toBeLessThanOrEqual(MAX_WS_WRITE_RPC_BYTES)
        expect(parsed.type).toBe('WRITE_CMD')
        if ('entryKey' in parsed.command) {
          expect(ENTRY_KEY.test(parsed.command.entryKey)).toBe(true)
        }
      }),
      pbtParams(200),
    )
  })

  it('round-trips valid WRITE_CMD frames including rollover and rejects oversized or extra-key frames', async () => {
    await fc.assert(
      fc.property(leaseArb, validWriteCommandArb, (id, command) => {
        const frame = { type: 'WRITE_CMD', id, command }
        const raw = JSON.stringify(frame)
        if (raw.length <= MAX_WS_WRITE_RPC_BYTES) {
          expect(parseSocketWriteRpc(raw)).toEqual(frame)
        }
        expect(parseSocketWriteRpc(JSON.stringify({ ...frame, extra: 1 }))).toBeNull()
      }),
      pbtParams(200),
    )

    await fc.assert(
      fc.property(
        fc.string({ minLength: MAX_WS_WRITE_RPC_BYTES + 1, maxLength: MAX_WS_WRITE_RPC_BYTES + 64 }),
        (oversized) => {
          expect(parseSocketWriteRpc(oversized)).toBeNull()
        },
      ),
      pbtParams(30),
    )
  })
})
