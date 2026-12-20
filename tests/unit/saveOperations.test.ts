import { expect, it } from 'vitest'
import { outsideHistory, saveOperation } from '../../src/lib/saveOperations'

it('retains 24 operations within Drive property limits and detects uncertain retries', () => {
  const ids = Array.from({ length: 25 }, () => crypto.randomUUID())
  let properties = {}
  for (const id of ids) properties = saveOperation(properties, id).appProperties
  expect(saveOperation(properties, ids[0])).toMatchObject({ full: true, replay: false })
  for (const id of ids.slice(1)) expect(saveOperation(properties, id).replay).toBe(true)
  for (const [k, v] of Object.entries(properties)) expect((k + v).length).toBeLessThanOrEqual(124)
  expect(outsideHistory('1', '25')).toBe(false)
  expect(outsideHistory('1', '26')).toBe(true)
  expect(outsideHistory(null, '26')).toBe(true)
})
