import { useCallback, useEffect, useRef, useState } from 'react'
import { getAllCached, getCachedMany } from '../lib/secureCache'
import { buildIndex, updateIndex, search, findSimilar, sharedTokens, type TfIdfDoc, type TfIdfIndex } from '../utils/tfidf'

export interface LocalSearchResult {
  date: string
  snippet: string
}

interface WorkerBuildResponse {
  generation: number
  index: TfIdfIndex
}

function buildIndexInWorker(
  docs: TfIdfDoc[],
  generation: number,
  isCancelled: () => boolean,
): Promise<TfIdfIndex | null> {
  if (typeof Worker === 'undefined' || import.meta.env.MODE === 'test') {
    return Promise.resolve(buildIndex(docs))
  }

  return new Promise((resolve) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('../utils/tfidf.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      resolve(buildIndex(docs))
      return
    }

    const cleanup = () => {
      worker.onmessage = null
      worker.onerror = null
      worker.terminate()
    }

    worker.onmessage = (event: MessageEvent<WorkerBuildResponse>) => {
      cleanup()
      if (isCancelled() || event.data.generation !== generation) {
        resolve(null)
        return
      }
      resolve(event.data.index)
    }

    worker.onerror = () => {
      cleanup()
      if (isCancelled()) {
        resolve(null)
        return
      }
      resolve(buildIndex(docs))
    }

    worker.postMessage({ generation, docs })
  })
}

export function useTfIdfSearch(owner: string | null = null, folderRevision = 0) {
  const [ready, setReady] = useState(false)
  const [building, setBuilding] = useState(false)
  const [indexVersion, setIndexVersion] = useState(0)
  const indexRef = useRef<TfIdfIndex | null>(null)
  const overridesRef = useRef<Map<string, string>>(new Map())
  const buildingRef = useRef(false)
  const rebuildGenerationRef = useRef(0)

  useEffect(() => {
    let cancelled = false
    const generation = ++rebuildGenerationRef.current

    indexRef.current = null
    overridesRef.current = new Map()
    buildingRef.current = Boolean(owner)
    setBuilding(Boolean(owner))
    setReady(false)
    if (!owner) return () => { cancelled = true; buildingRef.current = false; setBuilding(false); rebuildGenerationRef.current++ }

    const isStale = () => cancelled || generation !== rebuildGenerationRef.current

    getAllCached()
      .then(async (entries) => {
        if (isStale()) return
        const docMap = new Map<string, string>()
        for (const e of entries) {
          if (e.content?.content) docMap.set(e.date, e.content.content)
        }
        // Preserve any updates that arrived while the initial cache load was in flight.
        for (const [date, content] of overridesRef.current) {
          docMap.set(date, content)
        }
        const docs: TfIdfDoc[] = Array.from(docMap, ([date, content]) => ({ date, content }))
        const built = await buildIndexInWorker(docs, generation, isStale)
        if (!built || isStale()) return

        // Merge any updates that arrived while the worker was building the index.
        let merged = built
        for (const [date, content] of overridesRef.current) {
          merged = updateIndex(merged, date, content)
        }
        overridesRef.current.clear()
        buildingRef.current = false
        setBuilding(false)
        indexRef.current = merged
        setReady(true)
        setIndexVersion(v => v + 1)
      })
      .catch(() => {
        if (!isStale()) {
          buildingRef.current = false
          setBuilding(false)
        }
        // IndexedDB unavailable — feature silently disabled
      })

    return () => { cancelled = true; buildingRef.current = false; setBuilding(false); rebuildGenerationRef.current++ }
  }, [owner, folderRevision])

  const updateEntry = useCallback((date: string, content: string) => {
    if (buildingRef.current) overridesRef.current.set(date, content)
    indexRef.current = updateIndex(indexRef.current ?? buildIndex([]), date, content)
    setReady(true)
    setIndexVersion(v => v + 1)
  }, [])

  const searchLocal = useCallback(async (query: string, limit = 20): Promise<LocalSearchResult[]> => {
    const idx = indexRef.current
    if (!idx) return []
    // Two passes: a cheap content-free ranking picks a candidate set, then the
    // candidates' bodies are decrypted on demand for content-aware re-ranking
    // and snippets. The final pass is restricted to that set so a non-candidate
    // cannot re-enter the top results after content-aware scores shift.
    const candidates = search(idx, query, limit * 2)
    if (candidates.length === 0) return []

    const generation = rebuildGenerationRef.current
    const contents = new Map<string, string>()
    const missingDates: string[] = []
    for (const { date } of candidates) {
      const override = overridesRef.current.get(date)
      if (override !== undefined) contents.set(date, override)
      else missingDates.push(date)
    }
    if (missingDates.length > 0) {
      const entries = await getCachedMany(missingDates).catch(() => new Map())
      for (const [date, entry] of entries) {
        if (entry?.content?.content) contents.set(date, entry.content.content)
      }
    }

    if (generation !== rebuildGenerationRef.current || indexRef.current !== idx) {
      return []
    }
    // Restrict the final ranking to the candidate set so a document that lost
    // score in the content-aware pass cannot be replaced by a non-candidate.
    const candidateDates = new Set(candidates.map(candidate => candidate.date))
    return search(idx, query, limit, contents, candidateDates).map(h => ({ date: h.date, snippet: h.snippet }))
  }, [])

  const getSimilar = useCallback((date: string, limit = 3): string[] => {
    const idx = indexRef.current
    if (!idx) return []
    return findSimilar(idx, date, limit)
  }, [])

  const getSharedTokens = useCallback((date1: string, date2: string, limit = 8): string[] => {
    const idx = indexRef.current
    if (!idx) return []
    return sharedTokens(idx, date1, date2, limit)
  }, [])

  const hasEntry = useCallback((date: string): boolean => {
    const idx = indexRef.current
    if (!idx) return false
    return idx.termCounts?.has(date) ?? idx.vectors.has(date)
  }, [])

  return { ready, building, indexVersion, searchLocal, getSimilar, getSharedTokens, updateEntry, hasEntry }
}
