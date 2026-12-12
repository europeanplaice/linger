import { extractBestSnippet } from './tfidf'

const SEARCH_RESULT_LIMIT = 30

function normalizeForSearch(s: string): string {
  return s.normalize('NFKC').toLowerCase()
}

// Substring-match every term (NFKC-normalized and case-insensitive); the
// snippet centres on the densest cluster of matched terms in the original text.
// Returns null when any term is missing.
export function localMatchSnippet(text: string, terms: string[]): string | null {
  const normalized = normalizeForSearch(text)
  for (const term of terms) {
    if (!normalized.includes(normalizeForSearch(term))) return null
  }
  return extractBestSnippet(text, terms, 120)
}

function countTermOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let pos = 0
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++
    pos += needle.length
  }
  return count
}

function scoreSearchHit(text: string | undefined, terms: string[], fullQuery: string, date: string, referenceMs: number): number {
  const entryMs = Date.parse(date)
  const ageDays = Number.isFinite(entryMs) ? Math.max(0, (referenceMs - entryMs) / 86_400_000) : 3650
  const recencyBoost = 0.25 / (1 + ageDays / 365)
  if (!text) return 0.5 + recencyBoost

  const normText = normalizeForSearch(text)
  let tfScore = 0
  for (const term of terms) {
    const normTerm = normalizeForSearch(term)
    const occ = countTermOccurrences(normText, normTerm)
    if (occ > 0) {
      tfScore += (occ * 2.2) / (occ + 1.2)
    }
  }
  if (tfScore === 0) return 0.5 + recencyBoost

  const normQuery = normalizeForSearch(fullQuery.trim())
  const phraseBonus = terms.length > 1 && normText.includes(normQuery) ? 1.5 : 0
  return tfScore + phraseBonus + recencyBoost
}

export function rankSearchResults(
  found: ReadonlyMap<string, { snippet: string; text?: string }>,
  terms: string[],
  query: string,
  unfetchedMatches = 0,
) {
  const referenceMs = Date.now()
  const scored = Array.from(found, ([date, { snippet, text }]) => ({
    date,
    snippet,
    score: scoreSearchHit(text, terms, query, date, referenceMs),
  }))
  scored.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date))
  const results = scored.map(({ date, snippet }) => ({ date, snippet }))
  const totalCount = results.length + unfetchedMatches
  return { results: results.slice(0, SEARCH_RESULT_LIMIT), totalCount }
}
