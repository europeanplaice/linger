export function excerpt(content: string, max = 140): string {
  const text = content.split(/\r?\n/).map(l => l.trim()).filter(Boolean).join('  ')
  if (text.length <= max) return text
  let end = Math.max(0, max - 1)
  // Do not leave half of a surrogate pair at the truncation boundary.
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--
  return `${text.slice(0, end)}…`
}
