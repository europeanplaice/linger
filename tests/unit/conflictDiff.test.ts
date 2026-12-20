import { describe, it, expect } from 'vitest'
import { diffConflictDetailed, diffConflictLines, mergeConflictTexts, reviewConflict } from '../../src/utils/conflictDiff'

describe('diffConflictLines', () => {
  it('marks identical lines as unchanged and differing lines as changed', () => {
    const diff = diffConflictLines('line 1\nlocal 2\nline 3', 'line 1\nremote 2\nline 3')
    expect(diff.localLines).toEqual([
      { text: 'line 1', changed: false },
      { text: 'local 2', changed: true },
      { text: 'line 3', changed: false },
    ])
    expect(diff.remoteLines).toEqual([
      { text: 'line 1', changed: false },
      { text: 'remote 2', changed: true },
      { text: 'line 3', changed: false },
    ])
  })

  it('handles insertions and deletions across different line counts', () => {
    const diff = diffConflictLines('a\nb\nc', 'a\nx\nb\ny\nc')
    expect(diff.localLines).toEqual([
      { text: 'a', changed: false },
      { text: 'b', changed: false },
      { text: 'c', changed: false },
    ])
    expect(diff.remoteLines).toEqual([
      { text: 'a', changed: false },
      { text: 'x', changed: true },
      { text: 'b', changed: false },
      { text: 'y', changed: true },
      { text: 'c', changed: false },
    ])
  })

  it('handles empty strings gracefully', () => {
    expect(diffConflictLines('', 'only remote')).toEqual({
      localLines: [],
      remoteLines: [{ text: 'only remote', changed: true }],
    })
  })
})

describe('diffConflictDetailed', () => {
  it('highlights inline segments within paired changed lines', () => {
    const diff = diffConflictDetailed(
      '今日は公園を散歩した。カフェでコーヒーを飲んだ。',
      '今日は公園を散歩した。カフェで紅茶を飲んだ。',
    )
    expect(diff.localLines).toEqual([{
      text: '今日は公園を散歩した。カフェでコーヒーを飲んだ。',
      changed: true,
      segments: [
        { text: '今日は公園を散歩した。カフェで', changed: false },
        { text: 'コーヒー', changed: true },
        { text: 'を飲んだ。', changed: false },
      ],
    }])
    expect(diff.remoteLines).toEqual([{
      text: '今日は公園を散歩した。カフェで紅茶を飲んだ。',
      changed: true,
      segments: [
        { text: '今日は公園を散歩した。カフェで', changed: false },
        { text: '紅茶', changed: true },
        { text: 'を飲んだ。', changed: false },
      ],
    }])
  })

  it('falls back to whole-line highlighting when changed lines share no common anchor', () => {
    const diff = diffConflictDetailed('abc', 'xyz')
    expect(diff.localLines).toEqual([{ text: 'abc', changed: true }])
    expect(diff.remoteLines).toEqual([{ text: 'xyz', changed: true }])
  })
})

describe('mergeConflictTexts', () => {
  it('auto-merges when both devices only appended after the same base', () => {
    const res = mergeConflictTexts(
      'Morning walk.\nEvening coffee.',
      'Morning walk.\nAfternoon rain.',
      'Morning walk.',
    )
    expect(res.kind).toBe('auto-append')
    expect(res.text).toBe('Morning walk.\nAfternoon rain.\nEvening coffee.')
  })

  it('combines both versions with a separator when edits diverge from base', () => {
    const res = mergeConflictTexts(
      'Edited local paragraph',
      'Edited remote paragraph',
      'Original paragraph',
    )
    expect(res.kind).toBe('combined')
    expect(res.text).toBe('Edited remote paragraph\n\n---\n\nEdited local paragraph')
  })

  it('preserves an intentional clear when the other side is unchanged', () => {
    expect(mergeConflictTexts('', 'Original', 'Original')).toEqual({ text: '', kind: 'three-way' })
    expect(mergeConflictTexts('Original', '', 'Original')).toEqual({ text: '', kind: 'three-way' })
  })

  it('leaves whole-entry clear versus edit and unknown ancestry for review', () => {
    expect(mergeConflictTexts('', 'Changed', 'Original').kind).toBe('combined')
    expect(mergeConflictTexts('Original\nAppended', '', 'Original').kind).toBe('combined')
    expect(mergeConflictTexts('Recovered edit', '', null).kind).toBe('combined')
    expect(mergeConflictTexts('   ', 'New text', '').kind).toBe('combined')
  })

  it('recognizes only whole-line appends and keeps a common new line once', () => {
    expect(mergeConflictTexts('A left', 'A right', 'A').kind).toBe('combined')
    expect(mergeConflictTexts('A\nShared\nLocal', 'A\nShared\nRemote', 'A\n')).toEqual({
      text: 'A\nShared\nRemote\nLocal', kind: 'auto-append',
    })
  })

  it('merges replacements on adjacent lines without changing line endings', () => {
    expect(mergeConflictTexts('A!\r\nB\r\n', 'A\r\nB!\r\n', 'A\r\nB\r\n')).toEqual({
      text: 'A!\r\nB!\r\n', kind: 'three-way',
    })
  })

  it('performs a clean 3-way merge when edits touch different lines', () => {
    const base = 'Morning coffee.\nWorked on project.\nEvening walk.'
    const local = 'Morning coffee.\nWorked on project!\nEvening walk.'
    const remote = 'Morning coffee.\nWorked on project.\nEvening walk.\nRead a book.'
    const res = mergeConflictTexts(local, remote, base)
    expect(res.kind).toBe('three-way')
    expect(res.text).toBe('Morning coffee.\nWorked on project!\nEvening walk.\nRead a book.')
  })

  it('merges non-overlapping insertions and deletions cleanly', () => {
    const base = 'Line 1\nLine 2\nLine 3\nLine 4'
    const local = 'Line 1 edited\nLine 2\nLine 3\nLine 4'
    const remote = 'Line 1\nLine 2\nLine 4\nLine 5'
    const res = mergeConflictTexts(local, remote, base)
    expect(res.kind).toBe('three-way')
    expect(res.text).toBe('Line 1 edited\nLine 2\nLine 4\nLine 5')
  })

  it.each(['\n', '\r\n'])('keeps both versions for review when concurrent moves would duplicate a line (%j)', newline => {
    const base = ['朝食', '散歩', '買い物', '夕食'].join(newline)
    const local = ['散歩', '朝食', '買い物', '夕食'].join(newline)
    const remote = ['散歩', '買い物', '夕食', '朝食'].join(newline)
    expect(mergeConflictTexts(local, remote, base)).toEqual({
      text: `${remote}\n\n---\n\n${local}`, kind: 'combined',
    })
  })

  it.each([
    ['Walk\nBreakfast\nShopping\nDinner', 'Breakfast\nShopping\nDinner\nWalk'],
    ['Shopping\nBreakfast\nWalk\nDinner', 'Breakfast\nShopping\nWalk\nDinner'],
  ])('keeps both versions for review when a merge would silently discard a move (%j, %j)', (local, remote) => {
    const base = 'Breakfast\nWalk\nShopping\nDinner'
    expect(mergeConflictTexts(local, remote, base)).toEqual({
      text: `${remote}\n\n---\n\n${local}`, kind: 'combined',
    })
  })

  it.each(['\n', '\r\n'])('keeps both versions when one version deletes a line that the other moves (%j)', newline => {
    const base = ['Breakfast', 'Walk', 'Shopping', 'Dinner'].join(newline)
    const deleted = ['Walk', 'Shopping', 'Dinner'].join(newline)
    const moved = ['Walk', 'Shopping', 'Dinner', 'Breakfast'].join(newline)
    expect(mergeConflictTexts(deleted, moved, base)).toEqual({
      text: `${moved}\n\n---\n\n${deleted}`, kind: 'combined',
    })
    expect(mergeConflictTexts(moved, deleted, base)).toEqual({
      text: `${deleted}\n\n---\n\n${moved}`, kind: 'combined',
    })
  })

  it('keeps both versions when a deletion would hide an adjacent line move', () => {
    const base = 'Breakfast\nWalk\nShopping\nDinner'
    const deleted = 'Breakfast\nShopping\nDinner'
    const moved = 'Walk\nBreakfast\nShopping\nDinner'
    expect(mergeConflictTexts(deleted, moved, base).kind).toBe('combined')
    expect(mergeConflictTexts(moved, deleted, base).kind).toBe('combined')
  })

  it('keeps both versions when merging would restore a deleted copy of a repeated line', () => {
    const base = 'Note\nNote\nWalk\nDinner'
    const deleted = 'Note\nWalk\nDinner'
    const moved = 'Note\nWalk\nDinner\nNote'
    expect(mergeConflictTexts(deleted, moved, base).kind).toBe('combined')
  })

  it('merges a line move that passes an independently deleted line', () => {
    const base = 'Breakfast\nWalk\nShopping\nDinner\nRead'
    const deleted = 'Breakfast\nWalk\nDinner\nRead'
    const moved = 'Walk\nShopping\nDinner\nBreakfast\nRead'
    expect(mergeConflictTexts(deleted, moved, base)).toEqual({
      text: 'Walk\nDinner\nBreakfast\nRead', kind: 'three-way',
    })
  })

  it('merges a line move with an unrelated edit', () => {
    const base = 'Breakfast\nWalk\nShopping\nDinner'
    const local = 'Walk\nShopping\nDinner\nBreakfast'
    const remote = 'Breakfast\nWalk\nShopping for dinner\nDinner'
    expect(mergeConflictTexts(local, remote, base)).toEqual({
      text: 'Walk\nShopping for dinner\nDinner\nBreakfast', kind: 'three-way',
    })
  })

  it('merges two independent line moves', () => {
    expect(mergeConflictTexts('B\nA\nC\nD\nE', 'A\nB\nC\nE\nD', 'A\nB\nC\nD\nE')).toEqual({
      text: 'B\nA\nC\nE\nD', kind: 'three-way',
    })
  })

  it('combines only the conflicting hunk while preserving clean 3-way edits', () => {
    const base = 'Header\nShared line\nMiddle\nFooter'
    const local = 'Header\nLocal edit\nMiddle\nFooter local'
    const remote = 'Header\nRemote edit\nMiddle\nFooter'
    const res = mergeConflictTexts(local, remote, base)
    expect(res.kind).toBe('combined')
    expect(res.text).toBe('Header\nRemote edit\n\n---\n\nLocal edit\nMiddle\nFooter local')
  })
})

it('merges separate grapheme edits in a Japanese line and defers overlapping or ambiguous edits', () => {
  expect(mergeConflictTexts('夜は☕、昼はパン', '朝は☕、昼はご飯', '朝は☕、昼はパン')).toEqual({
    text: '夜は☕、昼はご飯', kind: 'three-way',
  })
  expect(mergeConflictTexts('👩🏽‍💻日記', '👩🏻‍🎨日記', '👩🏻‍💻日記').kind).toBe('combined')
  expect(mergeConflictTexts('あいう', 'ああいえ', 'ああいう').kind).toBe('combined')
})

it('applies independent choices and preserves clean edits, including deletion versus replacement', () => {
  const base = 'Header\nA\nB\nC\nD\nE'
  const local = 'Edited\nA\nL\nC\nE'
  const remote = 'Header\nA\nR\nC\nX\nE'
  const review = reviewConflict(local, remote, base, ['remote', 'local'])
  expect(review.hunks).toEqual([{ local: 'L', remote: 'R' }, { local: '', remote: 'X' }])
  expect(review.text).toBe('Edited\nA\nR\nC\nE')
})

it('asks before discarding an independent append that looks like a retry', () => {
  const base = '記録'
  const local = '記録\n共通\n水を飲んだ'
  const remote = '記録\n共通\n散歩した\n水を飲んだ'
  const review = reviewConflict(local, remote, base)
  expect(review.kind).toBe('combined')
  expect(review.hunks).toEqual([{ local: '水を飲んだ', remote: '散歩した\n水を飲んだ' }])
  expect(review.text).toBe(remote + '\n水を飲んだ')
  expect(reviewConflict(local, remote, base, ['remote']).text).toBe(remote)
  expect(reviewConflict(local, remote, base, ['local']).text).toBe(local)
  expect(reviewConflict(remote, local, base).kind).toBe('combined')
  expect(mergeConflictTexts('朝\n昼', '朝\n真昼', '朝')).toEqual({ text: '朝\n真昼\n昼', kind: 'auto-append' })
})

it('reviews an interior replay in either direction, matching only complete lines', () => {
  const a = '朝\n薬\n水'
  const b = '朝\n散歩\n薬\n水\n昼食'
  expect(mergeConflictTexts(a, b, '朝').kind).toBe('combined')
  expect(mergeConflictTexts(b, a, '朝').kind).toBe('combined')
  expect(mergeConflictTexts(a, b.replace('薬', '風邪薬'), '朝').kind).toBe('auto-append')
})
