import { normalizationSpans } from './highlight'

// Punctuation characters to skip when forming bigrams.
// Hoisted to module level so it's compiled once, not per-character.
const PUNCT = /[.,!?;:"'()[\]{}\-_/\\|@#$%^&*+=~`<>。、！？；：「」『』【】（）]/

const jaSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('ja', { granularity: 'word' })
  : null

// Pure-hiragana grammatical words/particles that add noise when emitted as whole words.
const HIRAGANA_ONLY = /^[\u3041-\u3096ー]+$/
const JA_STOPWORDS = new Set([
  'です', 'ます', 'した', 'して', 'いる', 'ある', 'なる', 'する', 'れる', 'られ',
  'ない', 'たい', 'から', 'まで', 'ので', 'のに', 'けど', 'けれど', 'ながら',
  'こと', 'もの', 'これ', 'それ', 'あれ', 'この', 'その', 'あの', 'ここ', 'そこ',
  'そして', 'しかし', 'でも', 'また', 'ただ', 'とても', 'かなり', 'ちょっと',
])

export function tokenize(text: string): string[] {
  return tokenizeNormalized(text.normalize('NFKC').toLowerCase())
}

function tokenizeNormalized(normalized: string): string[] {
  const tokens: string[] = []

  // Word tokens for Latin/ASCII text (min 2 chars) — duplicates kept for TF
  for (const word of normalized.match(/[a-zÀ-ɏ0-9]{2,}/g) ?? []) {
    tokens.push(word)
  }

  // Word-level Japanese tokens via Intl.Segmenter (captures multi-char nouns/katakana
  // like 図書館 or コーヒー cleanly alongside bigrams below).
  if (jaSegmenter) {
    for (const seg of jaSegmenter.segment(normalized)) {
      if (!seg.isWordLike) continue
      const w = seg.segment
      if (w.length < 2) continue
      // Skip ASCII words already added above
      if (/^[a-zÀ-ɏ0-9]+$/.test(w)) continue
      if (HIRAGANA_ONLY.test(w) && (w.length <= 2 || JA_STOPWORDS.has(w))) continue
      tokens.push(w)
    }
  }

  // Character bigrams for all text — handles CJK/Japanese inflection and partial
  // compound matching without requiring an external dictionary.
  // Iterate by Unicode code point (not UTF-16 code unit) to handle emoji/astral chars.
  const chars = [...normalized]
  for (let i = 0; i < chars.length - 1; i++) {
    const a = chars[i]
    const b = chars[i + 1]
    if (a.trim() === '' || b.trim() === '') continue
    if (PUNCT.test(a) || PUNCT.test(b)) continue
    tokens.push(a + b)
  }

  return tokens
}

// Common Japanese grammatical bigrams that carry no topical meaning.
// Excluded from the index entirely so similarity reflects content, not writing
// style — two entries that share only these (です/ます/した …) are not "related".
const NOISE_BIGRAMS = new Set([
  'です', 'した', 'ます', 'てい', 'のは', 'のが', 'ある', 'いる', 'なる',
  'する', 'れる', 'られ', 'てし', 'しま', 'まし', 'ので', 'には', 'とい',
  'うと', 'って', 'ては', 'たい', 'ない', 'から', 'こと', 'もの',
])

export interface TfIdfDoc {
  date: string
  content: string
}

interface DocTermCounts {
  counts: Map<string, number>
  totalTokens: number
  charCounts: Map<string, number>
}

export interface TfIdfIndex {
  vectors: Map<string, Map<string, number>>  // date → (token → normalized tf-idf)
  termCounts?: Map<string, DocTermCounts>    // date → cached token counts for incremental updates
  df?: Map<string, number>                   // token → document frequency
  avgDocLength?: number                      // average token count across indexed docs for BM25
}

function countDocTerms(content: string): DocTermCounts {
  const normalized = content.normalize('NFKC').toLowerCase()
  const tokens = tokenizeNormalized(normalized).filter(t => !NOISE_BIGRAMS.has(t))
  const counts = new Map<string, number>()
  for (const t of tokens) counts.set(t, (counts.get(t) ?? 0) + 1)
  // Keep a character histogram so content-free search (before the stored body
  // is decrypted) can still score single-character terms and verify coverage.
  // This is a weak frequency fingerprint of each entry, not the body itself.
  const charCounts = new Map<string, number>()
  for (const ch of normalized) {
    if (ch.trim() === '' || PUNCT.test(ch)) continue
    charCounts.set(ch, (charCounts.get(ch) ?? 0) + 1)
  }
  return { counts, totalTokens: tokens.length || 1, charCounts }
}

function computeAvgDocLength(termCounts: Map<string, DocTermCounts>): number {
  if (termCounts.size === 0) return 1
  let total = 0
  termCounts.forEach(({ totalTokens }) => { total += totalTokens })
  return total / termCounts.size || 1
}

function computeVectors(termCounts: Map<string, DocTermCounts>, df: Map<string, number>): Map<string, Map<string, number>> {
  const N = termCounts.size
  const vectors = new Map<string, Map<string, number>>()
  termCounts.forEach(({ counts, totalTokens }, date) => {
    const vec = new Map<string, number>()
    let normSq = 0
    counts.forEach((count, token) => {
      const tf = count / totalTokens
      // Smoothed IDF avoids division by zero and dampens extremely common tokens
      const idf = Math.log((N + 1) / (df.get(token)! + 1)) + 1
      const score = tf * idf
      vec.set(token, score)
      normSq += score * score
    })
    const norm = Math.sqrt(normSq)
    if (norm > 0) vec.forEach((v, k) => vec.set(k, v / norm))
    vectors.set(date, vec)
  })
  return vectors
}

export function buildIndex(docs: TfIdfDoc[]): TfIdfIndex {
  const N = docs.length
  if (N === 0) return { vectors: new Map(), termCounts: new Map(), df: new Map(), avgDocLength: 1 }

  const termCounts = new Map<string, DocTermCounts>()
  const df = new Map<string, number>()

  for (const doc of docs) {
    const entry = countDocTerms(doc.content)
    termCounts.set(doc.date, entry)
    for (const token of entry.counts.keys()) {
      df.set(token, (df.get(token) ?? 0) + 1)
    }
  }

  return {
    vectors: computeVectors(termCounts, df),
    termCounts,
    df,
    avgDocLength: computeAvgDocLength(termCounts),
  }
}

/** Incrementally update a single document without re-tokenizing other entries.
 *  Vector normalization is deferred until `vectors` is read so consecutive
 *  updates recompute at most once (and BM25 search never triggers it). */
export function updateIndex(index: TfIdfIndex, date: string, content: string): TfIdfIndex {
  const termCounts = new Map(index.termCounts)
  const df = new Map(index.df)

  const prev = termCounts.get(date)
  if (prev) {
    for (const token of prev.counts.keys()) {
      const nextDf = (df.get(token) ?? 1) - 1
      if (nextDf <= 0) df.delete(token)
      else df.set(token, nextDf)
    }
  }

  const nextCounts = countDocTerms(content)
  termCounts.set(date, nextCounts)
  for (const token of nextCounts.counts.keys()) {
    df.set(token, (df.get(token) ?? 0) + 1)
  }

  const avgDocLength = computeAvgDocLength(termCounts)
  let cachedVectors: Map<string, Map<string, number>> | null = null
  return {
    get vectors(): Map<string, Map<string, number>> {
      if (cachedVectors === null) {
        cachedVectors = computeVectors(termCounts, df)
      }
      return cachedVectors
    },
    termCounts,
    df,
    avgDocLength,
  }
}

export interface SearchHit {
  date: string
  score: number
  snippet: string
}

const BM25_K1 = 1.2
const BM25_B = 0.75

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let pos = 0
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++
    pos += needle.length
  }
  return count
}

export type ContentLookup = Map<string, string> | ((date: string) => string | undefined)

function resolveContent(contents: ContentLookup | undefined, date: string): string | undefined {
  if (!contents) return undefined
  return typeof contents === 'function' ? contents(date) : contents.get(date)
}

interface PreparedQueryTerm {
  text: string
  singleChar: boolean
  tokens: string[] | null
  chars: string[]
}

function prepareQueryTerm(text: string): PreparedQueryTerm {
  const chars = [...text]
  const singleChar = chars.length === 1
  // tokenize() is expensive (Intl.Segmenter). Do it once per query term rather
  // than once per document in the content-free coverage pass.
  const tokens = singleChar ? null : tokenize(text).filter(t => !NOISE_BIGRAMS.has(t))
  return { text, singleChar, tokens, chars }
}

function docMatchesTerm(docTerms: DocTermCounts | undefined, normContent: string | undefined, term: PreparedQueryTerm): boolean {
  if (normContent !== undefined) return normContent.includes(term.text)
  if (!docTerms) return false
  if (term.singleChar) return (docTerms.charCounts.get(term.text) ?? 0) > 0
  if (term.tokens && term.tokens.length > 0) return term.tokens.every(t => (docTerms.counts.get(t) ?? 0) > 0)
  return term.chars.every(ch => ch.trim() === '' || PUNCT.test(ch) || (docTerms.charCounts.get(ch) ?? 0) > 0)
}

/**
 * Rank entries for `query`. `contents` supplies decrypted bodies for
 * content-aware scoring and snippets; omit it for a cheaper content-free pass.
 * `restrictTo` limits scoring to a candidate date set (used by two-pass search).
 */
export function search(index: TfIdfIndex, query: string, limit = 20, contents?: ContentLookup, restrictTo?: ReadonlySet<string>): SearchHit[] {
  const normalizedQuery = query.normalize('NFKC').toLowerCase().trim()
  const useBm25 = Boolean(index.termCounts && index.df)
  const docCount = useBm25 ? index.termCounts!.size : index.vectors.size
  if (!normalizedQuery || docCount === 0) return []

  const rawTerms = normalizedQuery.split(/\s+/).filter(Boolean)
  const uniqueQueryTokens = Array.from(new Set(tokenize(query).filter(t => !NOISE_BIGRAMS.has(t))))
  const hasShortTerm = rawTerms.some(t => [...t].length === 1)

  if (uniqueQueryTokens.length === 0 && !hasShortTerm) return []

  const preparedTerms = rawTerms.map(prepareQueryTerm)
  const N = docCount
  const avgDl = index.avgDocLength ?? (index.termCounts ? computeAvgDocLength(index.termCounts) : 1)
  const scores: { date: string; score: number }[] = []

  const scoreDoc = (date: string, vec?: Map<string, number>) => {
    if (restrictTo && !restrictTo.has(date)) return
    const rawContent = resolveContent(contents, date)
    const normContent = rawContent?.normalize('NFKC').toLowerCase()
    const docTerms = index.termCounts?.get(date)
    let score = 0

    if (docTerms && index.df) {
      const dl = docTerms.totalTokens
      for (const token of uniqueQueryTokens) {
        const tf = docTerms.counts.get(token) ?? 0
        if (tf === 0) continue
        const df = index.df.get(token) ?? 0
        const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1)
        const bm25 = idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgDl))))
        score += bm25
      }
    } else if (vec) {
      for (const token of uniqueQueryTokens) {
        const s = vec.get(token)
        if (s) score += s
      }
    }

    // Fallback for single-character queries/terms (e.g. "猫", "C") that produce no bigrams
    if (hasShortTerm) {
      for (const term of rawTerms) {
        if ([...term].length === 1) {
          const occ = normContent !== undefined
            ? countOccurrences(normContent, term)
            : (docTerms?.charCounts.get(term) ?? 0)
          if (occ > 0) {
            score += (occ * (BM25_K1 + 1)) / (occ + BM25_K1)
          }
        }
      }
    }

    if (score <= 0) return

    // Coverage boost: reward documents containing a higher fraction of the query terms
    if (rawTerms.length > 1) {
      let matchedTerms = 0
      for (const term of preparedTerms) {
        if (docMatchesTerm(docTerms, normContent, term)) matchedTerms++
      }
      if (matchedTerms > 0) {
        score *= 0.5 + 0.5 * (matchedTerms / rawTerms.length)
      } else {
        score *= 0.4
      }
      // Phrase boost when the full multi-term query appears verbatim
      if (normContent !== undefined && normContent.includes(normalizedQuery)) {
        score *= 1.3
      }
    }

    scores.push({ date, score })
  }

  if (useBm25) {
    index.termCounts!.forEach((_, date) => scoreDoc(date))
  } else {
    index.vectors.forEach((vec, date) => scoreDoc(date, vec))
  }

  scores.sort((a, b) => b.score - a.score)

  const snippetNeedles = rawTerms.length > 0 ? rawTerms : uniqueQueryTokens
  return scores.slice(0, limit).map(({ date, score }) => {
    const rawContent = resolveContent(contents, date)
    return {
      date,
      score,
      snippet: rawContent !== undefined ? extractBestSnippet(rawContent, snippetNeedles) : '',
    }
  })
}

/**
 * Returns the top `limit` tokens that most strongly connect two entries,
 * ranked by contribution = tfidf1 × tfidf2 (cosine similarity per-token).
 * Noise bigrams are already absent from the index (see buildIndex).
 */
export function sharedTokens(index: TfIdfIndex, date1: string, date2: string, limit = 8): string[] {
  const v1 = index.vectors.get(date1)
  const v2 = index.vectors.get(date2)
  if (!v1 || !v2) return []

  const scores: { token: string; score: number }[] = []
  v1.forEach((s1, token) => {
    const s2 = v2.get(token)
    if (!s2) return
    scores.push({ token, score: s1 * s2 })
  })

  scores.sort((a, b) => b.score - a.score)
  return scores.slice(0, limit).map(s => s.token)
}

// Minimum cosine similarity for two entries to count as "related". Below this,
// the overlap is incidental and showing it as related hurts more than it helps —
// better to surface fewer (or no) entries than irrelevant ones.
const SIMILARITY_THRESHOLD = 0.15

// TF-IDF vectors are L2-normalized and nonnegative.
function cosine(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size > b.size) return cosine(b, a)
  let dot = 0
  a.forEach((weight, token) => {
    dot += weight * (b.get(token) ?? 0)
  })
  return Math.min(1, dot)
}

export function findSimilar(index: TfIdfIndex, date: string, limit = 5): string[] {
  const vec = index.vectors.get(date)
  if (!vec || limit <= 0) return []

  const candidates: { date: string; vector: Map<string, number>; relevance: number; overlap: number }[] = []
  index.vectors.forEach((vector, otherDate) => {
    if (otherDate === date) return
    const relevance = cosine(vec, vector)
    if (relevance >= SIMILARITY_THRESHOLD) {
      candidates.push({ date: otherDate, vector, relevance, overlap: 0 })
    }
  })

  // MMR with λ = 0.8, scaled by five. Zero initial overlap preserves the top match.
  // Cache the maximum overlap so each selected vector is compared only once per candidate.
  const selected: string[] = []
  while (candidates.length && selected.length < limit) {
    let best = 0
    let bestScore = -Infinity
    for (const [i, candidate] of candidates.entries()) {
      const score = 4 * candidate.relevance - candidate.overlap
      if (score > bestScore || (score === bestScore && candidate.relevance > candidates[best].relevance)) {
        best = i
        bestScore = score
      }
    }
    const [winner] = candidates.splice(best, 1)
    selected.push(winner.date)
    if (selected.length >= limit) break
    for (const candidate of candidates) {
      candidate.overlap = Math.max(candidate.overlap, cosine(candidate.vector, winner.vector))
    }
  }
  return selected
}

export interface MatchRange {
  start: number
  end: number
  termIdx: number
}

function splitsSurrogatePair(text: string, index: number): boolean {
  return /[\uD800-\uDBFF]/.test(text[index - 1]) && /[\uDC00-\uDFFF]/.test(text[index])
}

function originalOffsetMaps(text: string, nfkc: string) {
  const chars = [...text]
  const offsets = [0]
  for (const char of chars) offsets.push(offsets[offsets.length - 1] + char.length)
  const sourceSpans = nfkc === text
    ? chars.map((_, i): [number, number] => [i, i + 1])
    : normalizationSpans(chars, nfkc)
  const starts: number[] = []
  const ends: number[] = []
  let index = 0
  for (const char of nfkc) {
    const [start, end] = sourceSpans[index++]
    for (let j = 0; j < char.toLowerCase().length; j++) {
      starts.push(offsets[start])
      ends.push(offsets[end])
    }
  }
  return { starts, ends }
}

/**
 * Finds all NFKC-normalized, case-insensitive occurrences of `terms` in `text`,
 * returning non-overlapping ranges mapped back to `text`'s original UTF-16 indices.
 */
export function findNormalizedMatchRanges(text: string, terms: string[]): MatchRange[] {
  const normTerms = terms
    .map((t, termIdx) => ({ norm: t.normalize('NFKC').toLowerCase(), termIdx }))
    .filter(t => t.norm.length > 0)
  if (normTerms.length === 0 || !text) return []

  const nfkc = text.normalize('NFKC')
  const normText = nfkc.toLowerCase()
  // Default lowercasing can expand a code point but never shortens its UTF-16 width.
  const offsets = nfkc === text && normText.length === text.length
    ? null
    : originalOffsetMaps(text, nfkc)

  const rawRanges: MatchRange[] = []
  for (const { norm, termIdx } of normTerms) {
    let pos = 0
    while ((pos = normText.indexOf(norm, pos)) !== -1) {
      const endPos = pos + norm.length
      let start = splitsSurrogatePair(normText, pos) ? pos - 1 : pos
      let end = splitsSurrogatePair(normText, endPos) ? endPos + 1 : endPos
      if (offsets) {
        start = offsets.starts[pos]
        end = offsets.ends[pos]
        for (let i = pos + 1; i < endPos; i++) {
          start = Math.min(start, offsets.starts[i])
          end = Math.max(end, offsets.ends[i])
        }
      }
      rawRanges.push({ start, end, termIdx })
      pos = endPos
    }
  }

  if (rawRanges.length === 0) return []
  rawRanges.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))

  // Merge/drop overlapping ranges so highlighters can slice cleanly
  const merged: MatchRange[] = [rawRanges[0]]
  for (let i = 1; i < rawRanges.length; i++) {
    const prev = merged[merged.length - 1]
    const curr = rawRanges[i]
    if (curr.start < prev.end) {
      if (curr.end > prev.end) {
        prev.end = curr.end
      }
    } else {
      merged.push(curr)
    }
  }
  return merged
}

/**
 * Extracts a snippet of up to `maxLen` characters centered on the window
 * containing the highest density of distinct matched query terms.
 */
export function extractBestSnippet(content: string, queryTerms: string[], maxLen = 120): string {
  const sliceSnippet = (start: number) => {
    let end = Math.min(content.length, start + maxLen)
    if (splitsSurrogatePair(content, start)) start++
    if (splitsSurrogatePair(content, end)) end--
    return content.slice(start, Math.max(start, end)).replace(/\n/g, ' ')
  }
  const ranges = findNormalizedMatchRanges(content, queryTerms)
  if (ranges.length === 0) {
    return sliceSnippet(0)
  }

  // Score complete matches first. Spend only the remaining space on context.
  let first = 0
  let last = 0
  let left = 0
  let bestDistinct = 0
  const counts = new Map<number, number>()
  for (const [right, hit] of ranges.entries()) {
    counts.set(hit.termIdx, (counts.get(hit.termIdx) ?? 0) + 1)
    while (left <= right && hit.end - ranges[left].start > maxLen) {
      const term = ranges[left++].termIdx
      const count = counts.get(term)!
      if (count === 1) counts.delete(term)
      else counts.set(term, count - 1)
    }
    if (counts.size > bestDistinct || (counts.size === bestDistinct && right - left > last - first)) {
      bestDistinct = counts.size
      first = left
      last = right
    }
  }

  const firstStart = ranges[first].start
  const earliest = Math.max(0, ranges[last].end - maxLen)
  let bestStart = Math.min(firstStart, Math.max(earliest, firstStart - 35))
  // Snapping must preserve both ends of the selected group.
  if (bestStart > 0) {
    const searchFrom = Math.max(0, earliest - 1, bestStart - 15)
    for (let i = Math.min(firstStart - 1, bestStart + 15); i >= searchFrom; i--) {
      if (content[i] === '\n' || content[i] === '。') {
        bestStart = i + 1
        break
      }
    }
  }

  return sliceSnippet(bestStart)
}
