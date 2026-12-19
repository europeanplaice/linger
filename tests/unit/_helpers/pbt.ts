import * as fc from 'fast-check'
import { daysInMonth, ymd } from '../../../src/utils/date'

/**
 * Shared fast-check parameters.
 * Override locally or in CI via PBT_NUM_RUNS and PBT_SEED for deeper runs or exact replay.
 */
export function pbtParams<Ts>(defaultNumRuns = 100, overrides: fc.Parameters<Ts> = {}): fc.Parameters<Ts> {
  const envRuns = Number(process.env.PBT_NUM_RUNS)
  const envSeed = process.env.PBT_SEED !== undefined && process.env.PBT_SEED !== ''
    ? Number(process.env.PBT_SEED)
    : undefined

  return {
    numRuns: Number.isInteger(envRuns) && envRuns > 0 ? envRuns : defaultNumRuns,
    ...(envSeed !== undefined && Number.isInteger(envSeed) ? { seed: envSeed } : {}),
    ...overrides,
  }
}

export const validDatePartsArb = fc.integer({ min: 1970, max: 2100 }).chain(year =>
  fc.integer({ min: 1, max: 12 }).chain(month =>
    fc.integer({ min: 1, max: daysInMonth(year, month) }).map(day => ({ year, month, day })),
  ),
)

export const validYmdArb = validDatePartsArb.map(({ year, month, day }) => ymd(year, month, day))

const DIARY_FRAGMENTS = [
  '今日は晴れ。',
  'コーヒー☕を飲んだ',
  'ＡＢＣ１２３',
  'abc123',
  'Hello World',
  '---',
  'date: 2026-01-01',
  '</script><script>alert(1)</script>',
  '<!-- comment -->',
  '& < > " \'',
  '\r\n',
  '\n',
  ' ',
  '　',
  '👍🏽',
  'ﬁ',
  '①',
]

/** Realistic diary text mixing Japanese, ASCII, emoji, NFKC forms, HTML/script tokens, and newlines. */
export const diaryTextArb = fc.oneof(
  fc.string({ maxLength: 160 }),
  fc.array(
    fc.oneof(fc.constantFrom(...DIARY_FRAGMENTS), fc.string({ maxLength: 30 })),
    { maxLength: 16 },
  ).map(parts => parts.join('')),
)

export const vaultKeyBytesArb = fc.uint8Array({ minLength: 32, maxLength: 32 })
