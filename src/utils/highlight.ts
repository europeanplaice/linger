export type TextSegment = string | { text: string; highlight: true }
type Span = [start: number, end: number]

// Canonical reordering preserves the relative order of equal codepoints.
// Match each decomposed output occurrence to the same occurrence in the source.
export function normalizationSpans(chars: string[], normalized: string): Span[] {
  const occurrences = new Map<string, { positions: number[]; used: number }>()
  for (const [index, char] of chars.entries()) {
    for (const part of char.normalize('NFKD')) {
      const occurrence = occurrences.get(part)
      if (occurrence) occurrence.positions.push(index)
      else occurrences.set(part, { positions: [index], used: 0 })
    }
  }
  const spans: Span[] = []
  for (const char of normalized) {
    let start = chars.length
    let end = 0
    for (const part of char.normalize('NFD')) {
      const occurrence = occurrences.get(part)!
      const index = occurrence.positions[occurrence.used++]
      start = Math.min(start, index)
      end = Math.max(end, index + 1)
    }
    spans.push([start, end])
  }
  return spans
}

/**
 * Splits `text` into plain and highlighted segments based on `tokens`.
 *
 * Tokens are matched case-insensitively on NFKC-normalized text so that
 * TF-IDF bigrams (which are generated from normalized input) map back to
 * the original characters. Adjacent or overlapping matches are merged into
 * a single span — this means consecutive bigrams like '今日' + '日は' produce
 * a single '今日は' highlight rather than two overlapping markers.
 *
 * Positions are tracked as Unicode codepoint indices (via [...str]) rather
 * than UTF-16 code unit indices so that emoji and other astral-plane
 * characters are handled correctly.
 */
export function highlightText(text: string, tokens: string[]): TextSegment[] {
  if (!text) return [text]
  if (tokens.length === 0) return [text]

  const chars = [...text]
  const nfkc = text.normalize('NFKC')
  const normalized = [...nfkc.toLowerCase()]
  const sourceSpans = nfkc === text ? chars.map((_, index): Span => [index, index + 1]) : normalizationSpans(chars, nfkc)
  const spans: Span[] = []
  // Default lowercase keeps the width of contextual mappings (Greek final sigma).
  // Match against whole-string lowercase and use these widths for expansions.
  let index = 0
  for (const char of nfkc) {
    const span = sourceSpans[index++]
    for (const _lower of char.toLowerCase()) spans.push(span)
  }

  // Find all [start, end) ranges in original codepoint space
  const ranges: Span[] = []
  for (const token of tokens) {
    const tChars = [...token]
    const tLen = tChars.length
    if (tLen === 0) continue
    outer: for (let i = 0; i <= normalized.length - tLen; i++) {
      for (let j = 0; j < tLen; j++) {
        if (normalized[i + j] !== tChars[j]) continue outer
      }
      // Composition can reorder source positions within a match.
      let start = chars.length
      let end = 0
      for (let j = i; j < i + tLen; j++) {
        const [from, to] = spans[j]
        start = Math.min(start, from)
        end = Math.max(end, to)
      }
      ranges.push([start, end])
    }
  }

  if (ranges.length === 0) return [text]

  // Sort and merge overlapping/adjacent ranges
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Span[] = []
  for (const [start, end] of ranges) {
    const last = merged[merged.length - 1]
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end)
    } else {
      merged.push([start, end])
    }
  }

  // Build segment array from merged ranges
  const segments: TextSegment[] = []
  let pos = 0
  for (const [start, end] of merged) {
    if (pos < start) segments.push(chars.slice(pos, start).join(''))
    segments.push({ text: chars.slice(start, end).join(''), highlight: true })
    pos = end
  }
  if (pos < chars.length) segments.push(chars.slice(pos).join(''))

  return segments
}
