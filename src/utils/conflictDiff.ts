export interface DiffLine {
  text: string
  changed: boolean
}

export interface SideBySideDiff {
  localLines: DiffLine[]
  remoteLines: DiffLine[]
}

const MAX_LCS_CELLS = 250_000

function splitLines(text: string): string[] {
  if (text === '') return []
  return text.replace(/\r\n/g, '\n').split('\n')
}

/**
 * Computes a side-by-side line diff marking lines that differ between
 * `local` and `remote`. Falls back to a simple set/index comparison for
 * very large texts to keep UI rendering instantaneous.
 */
export function diffConflictLines(local: string, remote: string): SideBySideDiff {
  const a = splitLines(local)
  const b = splitLines(remote)
  const m = a.length
  const n = b.length

  if (m === 0 || n === 0) {
    return {
      localLines: a.map(text => ({ text, changed: true })),
      remoteLines: b.map(text => ({ text, changed: true })),
    }
  }

  if (m * n > MAX_LCS_CELLS) {
    const bSet = new Set(b)
    const aSet = new Set(a)
    return {
      localLines: a.map(text => ({ text, changed: !bSet.has(text) })),
      remoteLines: b.map(text => ({ text, changed: !aSet.has(text) })),
    }
  }

  // Standard LCS DP table using a flat Uint32Array for speed and low GC pressure.
  const stride = n + 1
  const dp = new Uint32Array((m + 1) * stride)
  for (let i = m - 1; i >= 0; i--) {
    const row = i * stride
    const nextRow = (i + 1) * stride
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1
      } else {
        const down = dp[nextRow + j]
        const right = dp[row + j + 1]
        dp[row + j] = down >= right ? down : right
      }
    }
  }

  const localLines: DiffLine[] = []
  const remoteLines: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      localLines.push({ text: a[i], changed: false })
      remoteLines.push({ text: b[j], changed: false })
      i++
      j++
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      localLines.push({ text: a[i], changed: true })
      i++
    } else {
      remoteLines.push({ text: b[j], changed: true })
      j++
    }
  }
  while (i < m) {
    localLines.push({ text: a[i], changed: true })
    i++
  }
  while (j < n) {
    remoteLines.push({ text: b[j], changed: true })
    j++
  }

  return { localLines, remoteLines }
}

export interface MergeConflictResult {
  text: string
  kind: 'auto-append' | 'three-way' | 'combined'
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Computes matched line indices from `base` to `target` using LCS.
 * Returns an array of length `base.length` where `matches[i]` is the
 * matched index in `target`, or `-1` if `base[i]` was deleted/modified.
 */
function matchBaseLines(base: string[], target: string[]): number[] {
  const m = base.length
  const n = target.length
  const matches = new Array<number>(m).fill(-1)
  if (m === 0 || n === 0) return matches

  const stride = n + 1
  const dp = new Uint32Array((m + 1) * stride)
  for (let i = m - 1; i >= 0; i--) {
    const row = i * stride
    const nextRow = (i + 1) * stride
    for (let j = n - 1; j >= 0; j--) {
      if (base[i] === target[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1
      } else {
        const down = dp[nextRow + j]
        const right = dp[row + j + 1]
        dp[row + j] = down >= right ? down : right
      }
    }
  }

  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (base[i] === target[j]) {
      matches[i] = j
      i++
      j++
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      i++
    } else {
      j++
    }
  }
  return matches
}

function joinSegments(first: string, second: string): string {
  if (!first) return second
  if (!second) return first
  if (first.endsWith('\n') || second.startsWith('\n')) return first + second
  return `${first}\n${second}`
}

/**
 * Combines `local` and `remote` texts without losing content.
 *
 * - When both devices only appended text after the same non-empty `base`,
 *   merges cleanly (`kind: 'auto-append'`).
 * - When `base` is available and edits touch non-overlapping lines, performs a
 *   line-level 3-way merge (`kind: 'three-way'`).
 * - When the same lines conflict, merges non-conflicting regions cleanly and
 *   keeps both conflicting versions separated (`kind: 'combined'`).
 */
export function mergeConflictTexts(
  local: string,
  remote: string,
  base: string | null | undefined,
  separator = '\n\n---\n\n',
): MergeConflictResult {
  if (local === remote) return { text: local, kind: 'auto-append' }
  if (!local.trim()) return { text: remote, kind: 'auto-append' }
  if (!remote.trim()) return { text: local, kind: 'auto-append' }

  if (base && local.startsWith(base) && remote.startsWith(base)) {
    const localAdded = local.slice(base.length)
    const remoteAdded = remote.slice(base.length)
    if (!localAdded) return { text: remote, kind: 'auto-append' }
    if (!remoteAdded) return { text: local, kind: 'auto-append' }
    if (localAdded === remoteAdded) return { text: local, kind: 'auto-append' }
    return {
      text: joinSegments(remote, localAdded.replace(/^\n+/, '')),
      kind: 'auto-append',
    }
  }

  if (base) {
    const b = splitLines(base)
    const l = splitLines(local)
    const r = splitLines(remote)
    if (b.length * l.length <= MAX_LCS_CELLS && b.length * r.length <= MAX_LCS_CELLS) {
      const lMatches = matchBaseLines(b, l)
      const rMatches = matchBaseLines(b, r)

      // Collect anchor indices where a base line survived in both local and remote.
      const anchors: Array<{ bi: number; li: number; ri: number }> = []
      for (let bi = 0; bi < b.length; bi++) {
        if (lMatches[bi] !== -1 && rMatches[bi] !== -1) {
          anchors.push({ bi, li: lMatches[bi], ri: rMatches[bi] })
        }
      }
      anchors.push({ bi: b.length, li: l.length, ri: r.length })

      const out: string[] = []
      let prevB = -1
      let prevL = -1
      let prevR = -1
      let hasConflict = false

      for (const anchor of anchors) {
        const bSeg = b.slice(prevB + 1, anchor.bi)
        const lSeg = l.slice(prevL + 1, anchor.li)
        const rSeg = r.slice(prevR + 1, anchor.ri)

        const lSame = arraysEqual(lSeg, bSeg)
        const rSame = arraysEqual(rSeg, bSeg)
        const lrSame = arraysEqual(lSeg, rSeg)

        if (lSame && rSame) {
          out.push(...bSeg)
        } else if (lSame) {
          out.push(...rSeg)
        } else if (rSame) {
          out.push(...lSeg)
        } else if (lrSame) {
          out.push(...lSeg)
        } else if (bSeg.length === 0 && anchor.bi === b.length) {
          // Both devices appended different lines at the end.
          out.push(...rSeg, ...lSeg)
        } else {
          hasConflict = true
          const rText = rSeg.join('\n').trimEnd()
          const lText = lSeg.join('\n').trimStart()
          if (rText && lText) {
            out.push(`${rText}${separator}${lText}`)
          } else if (rText) {
            out.push(rText)
          } else if (lText) {
            out.push(lText)
          }
        }

        if (anchor.bi < b.length) {
          out.push(b[anchor.bi])
        }
        prevB = anchor.bi
        prevL = anchor.li
        prevR = anchor.ri
      }

      return {
        text: out.join('\n'),
        kind: hasConflict ? 'combined' : 'three-way',
      }
    }
  }

  return {
    text: `${remote.trimEnd()}${separator}${local.trimStart()}`,
    kind: 'combined',
  }
}
