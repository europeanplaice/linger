// Insert after a selection so stamping never deletes diary text.
export function insertTimestamp(field: HTMLTextAreaElement, now: Date) {
  const at = field.selectionEnd
  const newline = at > 0 && field.value[at - 1] !== '\n' ? '\n' : ''
  const hours = String(now.getHours()).padStart(2, '0')
  const minutes = String(now.getMinutes()).padStart(2, '0')
  field.setRangeText(`${newline}${hours}:${minutes} `, at, at, 'end')
}
