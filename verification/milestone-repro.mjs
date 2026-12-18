// Run with Node 26 to check the anniversary regressions.
import assert from 'node:assert/strict'
import { normalizeMilestone } from '../src/types.ts'
import { milestonesNearEntry } from '../src/utils/date.ts'

const base = { id: 'a', label: 'Anniversary' }
function inspect(fields) {
  const record = normalizeMilestone({ ...base, ...fields })
  assert.ok(record)
  const [badge] = milestonesNearEntry('2026-05-10', [record])
  console.log(fields, badge.nthYear, badge.distance)
  return badge
}
const date = '2024-05-10'
assert.equal(inspect({ date }).nthYear, 2)
assert.equal(inspect({ date, recurring: true }).nthYear, 2)
assert.equal(inspect({ date, recurring: false }).nthYear, undefined)
const actual = inspect({ date: '2000-05-10', recurring: true })
assert.equal(actual.nthYear, 26)
assert.equal(actual.distance, 0)
assert.equal(inspect({ monthDay: "05-10", recurring: true }).nthYear, undefined)
