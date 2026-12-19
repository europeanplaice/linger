export interface DiffSegment {
  text: string
  changed: boolean
}

export interface DiffLine {
  text: string
  changed: boolean
}

export interface DetailedDiffLine extends DiffLine {
  segments?: DiffSegment[]
}

export interface SideBySideDiff {
  localLines: DiffLine[]
  remoteLines: DiffLine[]
}

export interface DetailedSideBySideDiff {
  localLines: DetailedDiffLine[]
  remoteLines: DetailedDiffLine[]
}

const MAX_LCS_CELLS = 250_000
const MAX_INLINE_LCS_CELLS = 40_000
const INLINE_TOKEN_RE = /[A-Za-z0-9_]+|\s+|./gu

function splitLines(text: string): string[] {
  if (text === '') return []
  return text.replace(/\r\n/g, '\n').split('\n')
}

/**
 * Computes a side-by-side line diff marking lines that differ between
 * `local` and `remote`. For very large texts, preserves a common prefix and
 * suffix and marks the remaining lines as changed without computing an LCS.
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
    let prefix = 0
    while (prefix < m && prefix < n && a[prefix] === b[prefix]) prefix++
    let suffix = 0
    while (suffix < m - prefix && suffix < n - prefix && a[m - 1 - suffix] === b[n - 1 - suffix]) suffix++
    return {
      localLines: a.map((text, i) => ({ text, changed: i >= prefix && i < m - suffix })),
      remoteLines: b.map((text, i) => ({ text, changed: i >= prefix && i < n - suffix })),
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

function pushDiffSegment(out: DiffSegment[], text: string, changed: boolean): void {
  if (!text) return
  const prev = out.at(-1)
  if (prev && prev.changed === changed) prev.text += text
  else out.push({ text, changed })
}

function diffInlineLinePair(localLine: string, remoteLine: string): { local: DiffSegment[]; remote: DiffSegment[] } | null {
  if (!localLine || !remoteLine || localLine === remoteLine) return null
  const a = localLine.match(INLINE_TOKEN_RE) ?? []
  const b = remoteLine.match(INLINE_TOKEN_RE) ?? []
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) suffix++

  const aMid = a.slice(prefix, a.length - suffix)
  const bMid = b.slice(prefix, b.length - suffix)
  if (aMid.length * bMid.length > MAX_INLINE_LCS_CELLS) return null

  const prefixText = a.slice(0, prefix).join('')
  const suffixText = suffix > 0 ? a.slice(a.length - suffix).join('') : ''
  const local: DiffSegment[] = []
  const remote: DiffSegment[] = []
  pushDiffSegment(local, prefixText, false)
  pushDiffSegment(remote, prefixText, false)

  if (aMid.length === 0 || bMid.length === 0) {
    pushDiffSegment(local, aMid.join(''), true)
    pushDiffSegment(remote, bMid.join(''), true)
  } else {
    const { stride, dp } = buildLcsTable(aMid, bMid)
    let i = 0
    let j = 0
    while (i < aMid.length && j < bMid.length) {
      if (aMid[i] === bMid[j]) {
        pushDiffSegment(local, aMid[i], false)
        pushDiffSegment(remote, bMid[j], false)
        i++
        j++
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        pushDiffSegment(local, aMid[i], true)
        i++
      } else {
        pushDiffSegment(remote, bMid[j], true)
        j++
      }
    }
    while (i < aMid.length) pushDiffSegment(local, aMid[i++], true)
    while (j < bMid.length) pushDiffSegment(remote, bMid[j++], true)
  }

  pushDiffSegment(local, suffixText, false)
  pushDiffSegment(remote, suffixText, false)
  // Only use inline segments when at least some unchanged text helps anchor the diff.
  if (!local.some(s => !s.changed) && !remote.some(s => !s.changed)) return null
  return { local, remote }
}

/**
 * Extends `diffConflictLines` with segment-level inline diff markers for
 * paired changed lines inside each hunk.
 */
export function diffConflictDetailed(local: string, remote: string): DetailedSideBySideDiff {
  const base = diffConflictLines(local, remote)
  const localLines: DetailedDiffLine[] = base.localLines.map(line => ({ ...line }))
  const remoteLines: DetailedDiffLine[] = base.remoteLines.map(line => ({ ...line }))
  let li = 0
  let ri = 0

  while (li < localLines.length && ri < remoteLines.length) {
    if (!localLines[li].changed && !remoteLines[ri].changed) {
      li++
      ri++
      continue
    }
    const localStart = li
    const remoteStart = ri
    while (li < localLines.length && localLines[li].changed) li++
    while (ri < remoteLines.length && remoteLines[ri].changed) ri++
    const pairs = Math.min(li - localStart, ri - remoteStart)
    for (let k = 0; k < pairs; k++) {
      const inline = diffInlineLinePair(localLines[localStart + k].text, remoteLines[remoteStart + k].text)
      if (inline) {
        localLines[localStart + k].segments = inline.local
        remoteLines[remoteStart + k].segments = inline.remote
      }
    }
  }

  return { localLines, remoteLines }
}

export interface MergeConflictResult {
  text: string
  kind: 'auto-append' | 'three-way' | 'combined'
}

function buildLcsTable(base: string[], target: string[]) {
  const m = base.length
  const n = target.length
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
  return { stride, dp }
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
  const { stride, dp } = buildLcsTable(base, target)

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

interface LineEdit {
  start: number
  end: number
  lines: string[]
}

function lineEdits(base: string[], target: string[]): LineEdit[] {
  const matches = matchBaseLines(base, target)
  const edits: LineEdit[] = []
  let start = 0
  let targetStart = 0
  for (let end = 0; end <= base.length; end++) {
    const targetEnd = end === base.length ? target.length : matches[end]
    if (targetEnd === -1) continue
    if (start !== end || targetStart !== targetEnd) {
      edits.push({ start, end, lines: target.slice(targetStart, targetEnd) })
    }
    start = end + 1
    targetStart = targetEnd + 1
  }
  return edits
}

// An insertion at either boundary of a replacement is independent. Two
// insertions at the same boundary need a common ordering or a review.
function comesBefore(a: LineEdit, b: LineEdit): boolean {
  return a.end <= b.start && !(a.start === b.start && b.start === b.end)
}

function appendLines(out: string[], lines: string[]) {
  for (const line of lines) out.push(line)
}

function applyEdits(base: string[], start: number, end: number, edits: LineEdit[]): string[] {
  const out: string[] = []
  for (const edit of edits) {
    appendLines(out, base.slice(start, edit.start))
    appendLines(out, edit.lines)
    start = edit.end
  }
  appendLines(out, base.slice(start, end))
  return out
}

type LineIndex = Map<string, { position: number; count: number }>

function indexLines(lines: string[]): LineIndex {
  const index: LineIndex = new Map()
  for (const [position, line] of lines.entries()) {
    // Moving a CRLF line to the end can remove its trailing carriage return.
    const text = line.endsWith('\r') ? line.slice(0, -1) : line
    const existing = index.get(text)
    if (existing) existing.count++
    else index.set(text, { position, count: 1 })
  }
  return index
}

function hasMoveAgainstDeletion(base: LineIndex, moving: LineIndex, deleting: LineIndex): boolean {
  // Only unique lines common to the base and the moving version identify a
  // change of order. Replacements and insertions alone cannot move these lines.
  const baseOrder = [...base.keys()].filter(line => base.get(line)?.count === 1 && moving.get(line)?.count === 1)
  const deleted = new Set(baseOrder.filter(line => !deleting.has(line)))
  if (deleted.size === 0) return false
  const common = new Set(baseOrder)
  const movingOrder = [...moving.keys()].filter(line => common.has(line))
  if (baseOrder.every((line, position) => line === movingOrder.at(position))) return false

  const { stride, dp } = buildLcsTable(baseOrder, movingOrder)
  const reachable = new Uint8Array(dp.length)
  reachable[0] = 1
  // Any optimal alignment can explain the edits. If one skips a line that
  // the other side deleted, the two edits may be moving and deleting it.
  for (const [i, line] of baseOrder.entries()) {
    for (let j = 0; j < stride; j++) {
      const cell = i * stride + j
      if (!reachable.at(cell)) continue
      const score = dp.at(cell)
      if (score === dp[cell + stride]) {
        if (deleted.has(line)) return true
        reachable[cell + stride] = 1
      }
      if (j === movingOrder.length) continue
      if (score === dp[cell + 1]) reachable[cell + 1] = 1
      if (line === movingOrder.at(j)) reachable[cell + stride + 1] = 1
    }
  }
  return false
}

function preservesLineMoves(base: string[], local: string[], remote: string[], merged: string[]): boolean {
  const baseIndex = indexLines(base)
  const localIndex = indexLines(local)
  const remoteIndex = indexLines(remote)
  const mergedIndex = indexLines(merged)
  const retained: { local: number; remote: number; merged: number }[] = []
  for (const [line, { count }] of baseIndex) {
    const left = localIndex.get(line)
    const right = remoteIndex.get(line)
    const result = mergedIndex.get(line)
    const fewestCopies = Math.min(left?.count ?? 0, right?.count ?? 0)
    const addedCopies = Math.max(0, Math.max(left?.count ?? 0, right?.count ?? 0) - count)
    // Preserve the deletion when the other side reinserts a moved copy.
    if (fewestCopies < count && (result?.count ?? 0) > fewestCopies + addedCopies) return false
    if (left?.count !== count || right?.count !== count) continue
    // LCS describes moves as separate deletes and inserts. Both versions can
    // keep the same number of copies while the merged edits duplicate a line.
    if (result?.count !== count) return false
    if (count === 1) retained.push({ local: left.position, remote: right.position, merged: result.position })
  }
  if (hasMoveAgainstDeletion(baseIndex, localIndex, remoteIndex) || hasMoveAgainstDeletion(baseIndex, remoteIndex, localIndex)) return false

  // For lines that can be matched unambiguously, honor every change in
  // relative order. An adjacent swap can otherwise hide a competing move.
  let hasLocalReorder = false
  let hasRemoteReorder = false
  let ordersDiffer = false
  let moveCandidates: number[] | undefined
  for (const [j, second] of retained.entries()) {
    for (const [i, first] of retained.entries()) {
      if (i === j) break
      const localReordered = first.local > second.local
      const remoteReordered = first.remote > second.remote
      const reordered = localReordered || remoteReordered
      if ((first.merged > second.merged) !== reordered) return false
      if (!reordered) continue
      hasLocalReorder ||= localReordered
      hasRemoteReorder ||= remoteReordered
      ordersDiffer ||= localReordered !== remoteReordered
      if (moveCandidates?.length !== 0) {
        moveCandidates = moveCandidates?.filter(line => line === i || line === j) ?? [i, j]
      }
    }
  }
  // If one line accounts for both reorders, the versions can disagree on its
  // destination even when the longer move crosses every line the shorter one did.
  return !(hasLocalReorder && hasRemoteReorder && ordersDiffer && moveCandidates?.length)
}

// Preserve the journal's ordering for concurrent additions on new lines at EOF.
function mergeAppends(
  local: string, remote: string, base: string,
  choose?: (hunk: ConflictHunk) => ConflictChoice,
): MergeConflictResult | null {
  if (!base) return null
  const prefix = base.endsWith('\n') ? base : `${base}\n`
  if (!local.startsWith(prefix) || !remote.startsWith(prefix)) return null
  const localAdded = local.slice(prefix.length)
  const remoteAdded = remote.slice(prefix.length)
  if (!localAdded) return { text: remote, kind: 'auto-append' }
  if (!remoteAdded) return { text: local, kind: 'auto-append' }
  const localLines = localAdded.split('\n')
  const remoteLines = remoteAdded.split('\n')
  let shared = 0
  while (shared < localLines.length && localLines[shared] === remoteLines[shared]) shared++
  if (shared === localLines.length) return { text: remote, kind: 'auto-append' }
  if (shared === remoteLines.length) return { text: local, kind: 'auto-append' }
  const left = localLines.slice(shared)
  const right = remoteLines.slice(shared)
  const endsWithLines = (lines: string[], suffix: string[]) =>
    lines.length > suffix.length && suffix.every((line, i) => line === lines[lines.length - suffix.length + i])

  // Text alone cannot distinguish a replay from independent identical notes.
  // Keep both in the preview and require review before writing either version.
  const localTail = left.join('\n')
  const both = remote + (remote.endsWith('\n') ? '' : '\n') + localTail
  if (endsWithLines(right, left) || endsWithLines(left, right)) {
    const choice = choose?.({ local: localTail, remote: right.join('\n') })
    return { kind: 'combined', text: choice === 'local' ? local : choice === 'remote' ? remote : both }
  }
  return { kind: 'auto-append', text: both }
}

export type ConflictChoice = 'local' | 'remote' | 'both'
export interface ConflictHunk { local: string; remote: string }

const graphemes = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null

// Use one conservative range per side. Require an untouched gap, and refuse
// ambiguous placements in repeated text (e.g. deleting one of two identical letters).
function mergeLine(base: string, local: string, remote: string): string | null {
  if (!graphemes || !base || !local || !remote || Math.max(base.length, local.length, remote.length) > 4096) return null
  const split = (text: string) => Array.from(graphemes!.segment(text), part => part.segment)
  const original = split(base)
  const edit = (text: string) => {
    const next = split(text)
    const length = Math.min(original.length, next.length)
    let prefix = 0
    let suffix = 0
    while (prefix < length && original[prefix] === next[prefix]) prefix++
    while (suffix < length && original[original.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++
    if (prefix + suffix > length) return null
    return { start: prefix, end: original.length - suffix, content: next.slice(prefix, next.length - suffix) }
  }
  const left = edit(local)
  const right = edit(remote)
  if (!left || !right) return null
  const [first, second] = left.start < right.start ? [left, right] : [right, left]
  if (first.end >= second.start) return null
  return [...original.slice(0, first.start), ...first.content, ...original.slice(first.end, second.start),
    ...second.content, ...original.slice(second.end)].join('')
}

export function reviewConflict(local: string, remote: string, base: string | null, choices: readonly ConflictChoice[] = []) {
  const hunks: ConflictHunk[] = []
  const result = mergeConflictTexts(local, remote, base, undefined, hunk => {
    const index = hunks.push(hunk) - 1
    return choices[index] ?? 'both'
  })
  return { ...result, hunks }
}

/** A combined result is a preview for review. Only clean results can be saved automatically. */
export function mergeConflictTexts(
  local: string,
  remote: string,
  base: string | null | undefined,
  separator = '\n\n---\n\n',
  choose?: (hunk: ConflictHunk) => ConflictChoice,
): MergeConflictResult {
  if (local === remote || remote === base) return { text: local, kind: 'three-way' }
  if (local === base) return { text: remote, kind: 'three-way' }
  const wholeTextReview: MergeConflictResult = {
    text: local && remote ? `${remote}${separator}${local}` : remote || local,
    kind: 'combined',
  }
  if (base == null || !local || !remote) return wholeTextReview

  const appends = mergeAppends(local, remote, base, choose)
  if (appends !== null) return appends

  // Unlike the visual diff, the merge must preserve whitespace and line endings.
  const baseLines = base === '' ? [] : base.split('\n')
  const localLines = local.split('\n')
  const remoteLines = remote.split('\n')
  if (baseLines.length * Math.max(localLines.length, remoteLines.length) > MAX_LCS_CELLS) return wholeTextReview
  const localEdits = lineEdits(baseLines, localLines)
  const remoteEdits = lineEdits(baseLines, remoteLines)
  const out: string[] = []
  let start = 0
  let li = 0
  let ri = 0
  let kind: MergeConflictResult['kind'] = 'three-way'

  while (li < localEdits.length || ri < remoteEdits.length) {
    const left = localEdits[li]
    const right = remoteEdits[ri]
    if (!right || (left && comesBefore(left, right))) {
      appendLines(out, baseLines.slice(start, left.start))
      appendLines(out, left.lines)
      start = left.end
      li++
      continue
    }
    if (!left || comesBefore(right, left)) {
      appendLines(out, baseLines.slice(start, right.start))
      appendLines(out, right.lines)
      start = right.end
      ri++
      continue
    }

    const groupStart = Math.min(left.start, right.start)
    let groupEnd = Math.max(left.end, right.end)
    const localStart = li++
    const remoteStart = ri++
    // Extend across any replacement transitively overlapped by the other side.
    while (localEdits[li]?.start < groupEnd || remoteEdits[ri]?.start < groupEnd) {
      if (localEdits[li]?.start < groupEnd) groupEnd = Math.max(groupEnd, localEdits[li++].end)
      if (remoteEdits[ri]?.start < groupEnd) groupEnd = Math.max(groupEnd, remoteEdits[ri++].end)
    }
    const leftLines = applyEdits(baseLines, groupStart, groupEnd, localEdits.slice(localStart, li))
    const rightLines = applyEdits(baseLines, groupStart, groupEnd, remoteEdits.slice(remoteStart, ri))
    const leftText = leftLines.join('\n')
    const rightText = rightLines.join('\n')
    appendLines(out, baseLines.slice(start, groupStart))
    if (leftLines.length === rightLines.length && leftText === rightText) {
      appendLines(out, leftLines)
    } else {
      const inline = groupEnd === groupStart + 1 && leftLines.length === 1 && rightLines.length === 1
        ? mergeLine(baseLines[groupStart], leftText, rightText) : null
      if (inline !== null) {
        out.push(inline)
        start = groupEnd
        continue
      }
      kind = 'combined'
      const choice = choose?.({ local: leftText, remote: rightText })
      if (choice === 'local') appendLines(out, leftLines)
      else if (choice === 'remote') appendLines(out, rightLines)
      else if (leftLines.length && rightLines.length) out.push(`${rightText}${separator}${leftText}`)
      else appendLines(out, rightLines.length ? rightLines : leftLines)
    }
    start = groupEnd
  }

  appendLines(out, baseLines.slice(start))
  if (kind === 'three-way' && !preservesLineMoves(baseLines, localLines, remoteLines, out)) return wholeTextReview
  return { text: out.join('\n'), kind }
}
