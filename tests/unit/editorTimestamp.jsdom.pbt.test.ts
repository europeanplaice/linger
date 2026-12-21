import * as fc from 'fast-check'
import { expect, it } from 'vitest'
import { insertTimestamp } from '../../src/lib/editorTimestamp'

it('preserves selected text and places the caret after the local time', () => {
  const chunk = fc.array(fc.constantFrom('日', '🌸', ' ', '\n', 'a')).map(parts => parts.join(''))
  fc.assert(fc.property(chunk, chunk, chunk, fc.integer({ min: 0, max: 1439 }),
    (before, selected, after, minute) => {
      const field = document.createElement('textarea')
      field.value = before + selected + after
      const prefix = before + selected
      field.setSelectionRange(before.length, prefix.length)
      const now = new Date(2025, 0, 10, 0, minute)
      insertTimestamp(field, now)
      const line = prefix && !prefix.endsWith('\n') ? prefix + '\n' : prefix
      const expected = line + now.toTimeString().slice(0, 5) + ' '
      expect(field.value).toBe(expected + after)
      expect(field.selectionStart).toBe(expected.length)
      expect(field.selectionEnd).toBe(expected.length)
    }))
})
