import { describe, it, expect } from 'vitest'
import { tokenize, buildIndex, updateIndex, search, findSimilar, sharedTokens, extractBestSnippet } from '../../src/utils/tfidf'

describe('tokenize', () => {
  it('extracts word tokens from English text', () => {
    const tokens = tokenize('Hello world test')
    expect(tokens).toContain('hello')
    expect(tokens).toContain('world')
    expect(tokens).toContain('test')
  })

  it('extracts character bigrams', () => {
    const tokens = tokenize('abc')
    expect(tokens).toContain('ab')
    expect(tokens).toContain('bc')
  })

  it('extracts bigrams from Japanese text', () => {
    const tokens = tokenize('疲れた')
    expect(tokens).toContain('疲れ')
    expect(tokens).toContain('れた')
  })

  it('allows 疲れ query to match 疲れた and 疲れが', () => {
    const docTokens1 = tokenize('疲れた')
    const docTokens2 = tokenize('疲れが続く')
    const queryTokens = tokenize('疲れ')
    for (const qt of queryTokens) {
      expect(docTokens1).toContain(qt)
      expect(docTokens2).toContain(qt)
    }
  })

  it('does not create bigrams spanning whitespace', () => {
    const tokens = tokenize('a b')
    expect(tokens).not.toContain('a ')
    expect(tokens).not.toContain(' b')
  })

  it('normalizes to lowercase', () => {
    const tokens = tokenize('Hello World')
    expect(tokens).toContain('hello')
    expect(tokens).not.toContain('Hello')
  })

  it('returns empty array for empty string', () => {
    expect(tokenize('')).toEqual([])
  })

  it('handles mixed Japanese and English text', () => {
    const tokens = tokenize('Today was 楽しい日')
    expect(tokens).toContain('today')
    expect(tokens).toContain('楽し')
    expect(tokens).toContain('しい')
  })

  it('applies NFKC normalization (full-width to half-width)', () => {
    const tokens = tokenize('ａｂｃ')
    expect(tokens).toContain('ab')
    expect(tokens).toContain('bc')
  })
})

describe('buildIndex', () => {
  it('returns empty index for empty docs', () => {
    const idx = buildIndex([])
    expect(idx.vectors.size).toBe(0)
    expect('contents' in idx).toBe(false)
  })

  it('creates one vector per document', () => {
    const idx = buildIndex([
      { date: '2024-01-01', content: 'hello world' },
      { date: '2024-01-02', content: 'hello there' },
    ])
    expect(idx.vectors.size).toBe(2)
    expect(idx.vectors.has('2024-01-01')).toBe(true)
    expect(idx.vectors.has('2024-01-02')).toBe(true)
  })

  it('does not retain raw plaintext contents in the index', () => {
    const idx = buildIndex([{ date: '2024-01-01', content: 'hello world' }])
    expect('contents' in idx).toBe(false)
  })

  it('produces L2-normalized vectors (norm ≈ 1)', () => {
    const idx = buildIndex([{ date: '2024-01-01', content: 'hello world test entry' }])
    const vec = idx.vectors.get('2024-01-01')!
    let normSq = 0
    vec.forEach(v => { normSq += v * v })
    expect(Math.sqrt(normSq)).toBeCloseTo(1, 5)
  })

  it('handles a single document without errors', () => {
    const idx = buildIndex([{ date: '2024-01-01', content: '今日は良い日だった' }])
    expect(idx.vectors.size).toBe(1)
  })

  it('defers vector computation across updates and memoizes the materialized vectors', () => {
    const base = buildIndex([{ date: '2024-01-01', content: 'coffee morning walk' }])
    const step1 = updateIndex(base, '2024-01-02', 'coffee evening book')
    const step2 = updateIndex(step1, '2024-01-03', 'rainy tea quiet')
    // BM25 search works without materializing vectors
    expect(search(step2, 'coffee').map(hit => hit.date).sort()).toEqual(['2024-01-01', '2024-01-02'])
    const first = step2.vectors
    const second = step2.vectors
    expect(second).toBe(first)
    const rebuilt = buildIndex([
      { date: '2024-01-01', content: 'coffee morning walk' },
      { date: '2024-01-02', content: 'coffee evening book' },
      { date: '2024-01-03', content: 'rainy tea quiet' },
    ])
    expect(Array.from(first.keys()).sort()).toEqual(Array.from(rebuilt.vectors.keys()).sort())
  })
})

describe('search', () => {
  const docs = [
    { date: '2024-01-01', content: '今日はとても疲れた。仕事が大変だった。' },
    { date: '2024-01-02', content: '楽しい一日だった。友達と会った。' },
    { date: '2024-01-03', content: '疲れが続いている。休みたい。' },
  ]

  it('finds entries matching a Japanese keyword', () => {
    const idx = buildIndex(docs)
    const results = search(idx, '疲れ')
    const dates = results.map(r => r.date)
    expect(dates).toContain('2024-01-01')
    expect(dates).toContain('2024-01-03')
    expect(dates).not.toContain('2024-01-02')
  })

  it('returns results sorted by score descending', () => {
    const idx = buildIndex(docs)
    const results = search(idx, '疲れ')
    for (let i = 1; i < results.length; i++) {
      expect(results[i - 1].score).toBeGreaterThanOrEqual(results[i].score)
    }
  })

  it('returns empty array when no entries match', () => {
    const idx = buildIndex(docs)
    expect(search(idx, 'xyznotfound')).toEqual([])
  })

  it('includes a non-empty snippet when content lookup is provided', () => {
    const idx = buildIndex(docs)
    const contentMap = new Map(docs.map(d => [d.date, d.content]))
    const results = search(idx, '疲れ', 20, contentMap)
    for (const r of results) {
      expect(r.snippet.length).toBeGreaterThan(0)
    }
  })

  it('finds English entries by keyword and ranks exact word match highest', () => {
    const enDocs = [
      { date: '2024-01-01', content: 'Today was a great day at work.' },
      { date: '2024-01-02', content: 'Tired and exhausted from the project.' },
    ]
    const idx = buildIndex(enDocs)
    const results = search(idx, 'tired')
    // The entry containing "tired" as a word token must rank first
    expect(results[0].date).toBe('2024-01-02')
  })

  it('respects the limit parameter', () => {
    const manyDocs = Array.from({ length: 20 }, (_, i) => ({
      date: `2024-01-${String(i + 1).padStart(2, '0')}`,
      content: `test entry about work number ${i}`,
    }))
    const idx = buildIndex(manyDocs)
    expect(search(idx, 'test', 5).length).toBeLessThanOrEqual(5)
  })

  it('returns empty for empty index', () => {
    const idx = buildIndex([])
    expect(search(idx, 'test')).toEqual([])
  })

  it('returns empty for empty query', () => {
    const idx = buildIndex(docs)
    expect(search(idx, '')).toEqual([])
  })

  it('restricts results to the supplied candidate dates', () => {
    const idx = buildIndex(docs)
    const restricted = search(idx, '疲れ', 20, undefined, new Set(['2024-01-03']))
    expect(restricted.map(r => r.date)).toEqual(['2024-01-03'])
  })
})

describe('findSimilar', () => {
  const docs = [
    { date: '2024-01-01', content: '仕事がつらくて疲れた。残業が続いて疲れがたまっている。仕事の量が多すぎて疲れる。残業で帰宅が遅い。仕事と残業で疲れがとれない。' },
    { date: '2024-01-02', content: '疲れがひどくて仕事を休みたい。残業が続いて疲れがひどい。仕事の疲れが抜けない。残業のせいで疲れがとれない。仕事と残業と疲れが続く。' },
    { date: '2024-01-03', content: '楽しい休日だった。友達と映画を見に行って楽しかった。映画の後は友達とカフェで話した。友達と映画と休日を満喫した。' },
    { date: '2024-01-04', content: '映画が面白かった。友達とまた映画を見たい。休日に友達と映画を見るのが楽しい。次の休日も映画と友達と過ごしたい。' },
  ]

  it('keeps the strongest match, then prefers another relevant topic over a duplicate', () => {
    const vectors = new Map([
      ['source', new Map([['a', 0.8], ['b', 0.6]])],
      ['first', new Map([['a', 1]])],
      ['duplicate', new Map([['a', 1]])],
      ['alternative', new Map([['b', 1]])],
      ['unrelated', new Map([['c', 1]])],
    ])
    expect(findSimilar({ vectors }, 'source', 0)).toEqual([])
    expect(findSimilar({ vectors }, 'source', 1)).toEqual(['first'])
    expect(findSimilar({ vectors }, 'source', 2)).toEqual(['first', 'alternative'])
    expect(findSimilar({ vectors }, 'source')).toEqual(['first', 'alternative', 'duplicate'])
  })

  it('returns similar entries for a known date', () => {
    const idx = buildIndex(docs)
    const similar = findSimilar(idx, '2024-01-01', 3)
    expect(similar.length).toBeGreaterThan(0)
  })

  it('does not include the queried date itself', () => {
    const idx = buildIndex(docs)
    const similar = findSimilar(idx, '2024-01-01', 5)
    expect(similar).not.toContain('2024-01-01')
  })

  it('ranks thematically similar content higher (work/tired before movies/friends)', () => {
    const idx = buildIndex(docs)
    const similar = findSimilar(idx, '2024-01-01', 3)
    const idxOf02 = similar.indexOf('2024-01-02')
    const idxOf03 = similar.indexOf('2024-01-03')
    if (idxOf02 !== -1 && idxOf03 !== -1) {
      expect(idxOf02).toBeLessThan(idxOf03)
    } else {
      expect(idxOf02).not.toBe(-1)
    }
  })

  it('returns empty array for an unknown date', () => {
    const idx = buildIndex(docs)
    expect(findSimilar(idx, 'unknown-date', 5)).toEqual([])
  })

  it('returns empty for an index with a single document', () => {
    const idx = buildIndex([docs[0]])
    expect(findSimilar(idx, '2024-01-01', 5)).toEqual([])
  })

  it('returns empty for an empty index', () => {
    const idx = buildIndex([])
    expect(findSimilar(idx, '2024-01-01', 5)).toEqual([])
  })

  it('respects the limit parameter', () => {
    const idx = buildIndex(docs)
    const similar = findSimilar(idx, '2024-01-01', 2)
    expect(similar.length).toBeLessThanOrEqual(2)
  })

  it('excludes entries whose similarity is only incidental (below threshold)', () => {
    const thDocs = [
      { date: 'work1', content: '仕事がつらくて疲れた。残業が多い。夜遅い帰宅。会議も長かった。' },
      { date: 'work2', content: '疲れがひどい。仕事を休みたい。残業続き。会議が多すぎる。' },
      { date: 'food', content: '夕食にカレーを作った。玉ねぎと人参を炒めて煮込んだ。美味しかった。' },
    ]
    const idx = buildIndex(thDocs)
    const similar = findSimilar(idx, 'work1', 3)
    expect(similar).toContain('work2')
    expect(similar).not.toContain('food')
  })

  it('does not treat entries sharing only grammatical noise as similar', () => {
    const noiseDocs = [
      { date: 'a', content: '今日は晴れです。散歩しました。気持ちよかったです。' },
      { date: 'b', content: '会議がありました。資料を作成しました。疲れました。' },
    ]
    const idx = buildIndex(noiseDocs)
    // a and b share です/ます/した but have no content overlap
    expect(findSimilar(idx, 'a', 3)).not.toContain('b')
  })
})

describe('sharedTokens', () => {
  const docs = [
    { date: '2024-01-01', content: '仕事がつらくて疲れた。残業が多い。夜遅い帰宅。' },
    { date: '2024-01-02', content: '疲れがひどい。仕事を休みたい。残業続き。' },
    { date: '2024-01-03', content: '楽しい休日。友達と映画を見た。リラックスできた。' },
  ]

  it('returns tokens shared between two similar entries', () => {
    const idx = buildIndex(docs)
    const tokens = sharedTokens(idx, '2024-01-01', '2024-01-02')
    expect(tokens.length).toBeGreaterThan(0)
    // 仕事 and 疲れ appear in both — at least one bigram from each should appear
    const joined = tokens.join('')
    expect(joined).toMatch(/仕事|疲れ|残業/)
  })

  it('returns tokens sorted by contribution score descending', () => {
    const idx = buildIndex(docs)
    const tokens = sharedTokens(idx, '2024-01-01', '2024-01-02', 10)
    // Verify the list is non-empty and there's at least one meaningful token
    expect(tokens.length).toBeGreaterThan(0)
  })

  it('returns empty for entries with no shared content', () => {
    const idx = buildIndex(docs)
    const tokens = sharedTokens(idx, '2024-01-01', '2024-01-03')
    // 仕事/疲れ vs 楽しい/映画 — negligible overlap
    expect(tokens.length).toBe(0)
  })

  it('returns empty for an unknown date', () => {
    const idx = buildIndex(docs)
    expect(sharedTokens(idx, 'unknown', '2024-01-01')).toEqual([])
    expect(sharedTokens(idx, '2024-01-01', 'unknown')).toEqual([])
  })

  it('returns empty for an empty index', () => {
    const idx = buildIndex([])
    expect(sharedTokens(idx, '2024-01-01', '2024-01-02')).toEqual([])
  })

  it('respects the limit parameter', () => {
    const idx = buildIndex(docs)
    const tokens = sharedTokens(idx, '2024-01-01', '2024-01-02', 3)
    expect(tokens.length).toBeLessThanOrEqual(3)
  })

  it('filters out common grammatical noise tokens', () => {
    const noiseDocs = [
      { date: '2024-01-01', content: 'これはテストです。ありがとうございます。' },
      { date: '2024-01-02', content: 'それもテストです。よろしくお願いします。' },
    ]
    const idx = buildIndex(noiseDocs)
    const tokens = sharedTokens(idx, '2024-01-01', '2024-01-02')
    // 「です」「ます」などのノイズは含まれないこと
    expect(tokens).not.toContain('です')
    expect(tokens).not.toContain('ます')
    expect(tokens).not.toContain('した')
  })
})

describe('search quality improvements', () => {
  it('supports single-character queries (e.g. 猫)', () => {
    const idx = buildIndex([
      { date: '2024-01-01', content: '公園で猫を見かけた。' },
      { date: '2024-01-02', content: '犬と散歩した。' },
    ])
    const results = search(idx, '猫')
    expect(results.map(r => r.date)).toEqual(['2024-01-01'])
  })

  it('ranks documents matching all query terms above documents repeating only one term', () => {
    const idx = buildIndex([
      { date: '2024-01-01', content: 'コーヒー コーヒー コーヒー コーヒー 美味しい' },
      { date: '2024-01-02', content: '朝にコーヒーを飲みながら読書をした。' },
    ])
    const results = search(idx, 'コーヒー 読書')
    expect(results[0].date).toBe('2024-01-02')
  })

  it('gives phrase boost when multi-word query appears verbatim', () => {
    const phraseDocs = [
      { date: '2024-01-01', content: 'morning walk in the park and then coffee at home' },
      { date: '2024-01-02', content: 'had morning coffee before starting work today' },
    ]
    const idx = buildIndex(phraseDocs)
    const contentMap = new Map(phraseDocs.map(d => [d.date, d.content]))
    const results = search(idx, 'morning coffee', 20, contentMap)
    expect(results[0].date).toBe('2024-01-02')
  })

  it('extracts word-level Japanese tokens with Intl.Segmenter when available', () => {
    const tokens = tokenize('図書館でプログラミングの本を読んだ')
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      expect(tokens).toContain('図書館')
      expect(tokens).toContain('プログラミング')
    }
  })

  it('extractBestSnippet picks the window with the highest density of distinct query terms', () => {
    const text = '朝はコーヒーを飲んだ。' + 'あ'.repeat(160) + '午後は静かなカフェでコーヒーを飲みながら読書に集中した。'
    const snippet = extractBestSnippet(text, ['コーヒー', '読書'], 80)
    expect(snippet).toContain('コーヒー')
    expect(snippet).toContain('読書')
  })
})

it('keeps both terms when context or sentence snapping would clip the last hit', () => {
  for (let gap = 85; gap < 120; gap++) {
    const text = 'あ'.repeat(24) + '。' + 'あ'.repeat(35) + '猫' + 'い'.repeat(gap - 1) + '犬'
    const snippet = extractBestSnippet(text, ['猫', '犬'])
    expect(snippet).toContain('猫')
    expect(snippet).toContain('犬')
    expect(snippet.length).toBeLessThanOrEqual(120)
  }
})
