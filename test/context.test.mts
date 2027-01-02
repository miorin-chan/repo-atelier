/** Tests for the gaps between hunks, the ranges a reader expands, and the full texts that fill them. */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CONTEXT_FILES_MAX, CONTEXT_STEP, diffGaps, expandRange, knownLineCount, lastHunkLine, layoutGaps, normalizeRanges,
  pieceActions, rangeLines, sameContent, textLines, wholeFileRanges, withContext,
} from '@miorin/workbench-ui/diff'
import {
  cachedContent, canFillGaps, clearContentCache, contentKey, contentTarget, isFileContent, rememberContent,
} from '../dist/react/detail/content.js'

/** One hunk changing line 30 of a 60-line file, with three context lines on each side. */
const MIDDLE = {
  oldStart: 27,
  oldLines: 7,
  newStart: 27,
  newLines: 7,
  lines: [' l27', ' l28', ' l29', '-old', '+new', ' l31', ' l32', ' l33'],
}

test('diffGaps numbers the unchanged runs before, between, and after hunks on both sides', () => {
  assert.deepEqual(diffGaps([MIDDLE], undefined), [{ before: 0, start: 1, end: 26, offset: 0 }],
    'the gap after the last hunk waits for the line count')
  assert.deepEqual(diffGaps([MIDDLE], 60), [
    { before: 0, start: 1, end: 26, offset: 0 },
    { before: 1, start: 34, end: 60, offset: 0 },
  ])

  // An insertion shifts every later old line number by the lines it added.
  const insertion = { oldStart: 5, oldLines: 0, newStart: 6, newLines: 2, lines: ['+x', '+y'] }
  assert.deepEqual(diffGaps([insertion], 10), [
    { before: 0, start: 1, end: 5, offset: 0 },
    { before: 1, start: 8, end: 10, offset: -2 },
  ])

  // A deletion names the line before it on the new side.
  const deletion = { oldStart: 3, oldLines: 2, newStart: 2, newLines: 0, lines: ['-a', '-b'] }
  assert.deepEqual(diffGaps([deletion], 4), [
    { before: 0, start: 1, end: 2, offset: 0 },
    { before: 1, start: 3, end: 4, offset: 2 },
  ])

  const second = { oldStart: 41, oldLines: 3, newStart: 41, newLines: 4, lines: [' a', '+b', ' c', ' d'] }
  assert.deepEqual(diffGaps([MIDDLE, second], 50).map(gap => [gap.start, gap.end, gap.offset]), [[1, 26, 0], [34, 40, 0], [45, 50, -1]])

  // Adjacent hunks and a change at the first line leave no empty gaps.
  const first = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }
  assert.deepEqual(diffGaps([first], 1), [])
  assert.deepEqual(diffGaps([], 10), [], 'a comparison without hunks has nothing to place gaps against')
})

test('knownLineCount reads the end of the file only from a short trailing context', () => {
  assert.equal(knownLineCount([MIDDLE]), undefined, 'three trailing context lines may have more file after them')
  assert.equal(knownLineCount([{ ...MIDDLE, oldLines: 6, newLines: 6, lines: MIDDLE.lines.slice(0, -1) }]), 32)
  assert.equal(knownLineCount([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }]), 1)
  assert.equal(knownLineCount([]), undefined)
  assert.equal(lastHunkLine([MIDDLE]), 33)
  assert.equal(lastHunkLine([]), 0)
})

test('normalizeRanges and expandRange merge ranges and keep only those inside current gaps', () => {
  assert.deepEqual(normalizeRanges([[30, 40], [1, 5], [6, 9], [8, 12]]), [[1, 12], [30, 40]])
  assert.deepEqual(normalizeRanges([[0, 3], [5, 4], [1.5, 2], [2, 2]]), [[2, 2]], 'non-positive, reversed, and fractional ranges drop')

  const gaps = diffGaps([MIDDLE], 60)
  assert.deepEqual(expandRange([], gaps, [7, 26]), [[7, 26]])
  assert.deepEqual(expandRange([[7, 26]], gaps, [34, 53]), [[7, 26], [34, 53]])
  assert.deepEqual(expandRange([[20, 40]], gaps, [1, 2]), [[1, 2], [20, 26], [34, 40]],
    'a range left from an older comparison is clipped to the gaps it still covers')
  assert.deepEqual(expandRange([[27, 33]], gaps, [1, 3]), [[1, 3]], 'lines a hunk now shows are forgotten')
})

test('layoutGaps shows expanded ranges until the line budget runs out', () => {
  const gaps = diffGaps([MIDDLE], 60)
  const { pieces, capped } = layoutGaps(gaps, [[20, 26], [34, 40]], 100)
  assert.equal(capped, false)
  assert.deepEqual(pieces, [
    [{ kind: 'hidden', start: 1, end: 19, offset: 0 }, { kind: 'shown', start: 20, end: 26, offset: 0 }],
    [{ kind: 'shown', start: 34, end: 40, offset: 0 }, { kind: 'hidden', start: 41, end: 60, offset: 0 }],
  ])

  const limited = layoutGaps(gaps, [[20, 26], [34, 40]], 10)
  assert.equal(limited.capped, true)
  assert.deepEqual(limited.pieces[1], [
    { kind: 'shown', start: 34, end: 36, offset: 0 },
    { kind: 'hidden', start: 37, end: 60, offset: 0 },
  ])
  assert.deepEqual(layoutGaps(gaps, [], 0).pieces.map(parts => parts.map(part => part.kind)), [['hidden'], ['hidden']])
})

test('pieceActions offers steps toward the neighbouring hunks and the whole run', () => {
  const piece = (start: number, end: number) => ({ kind: 'hidden' as const, start, end, offset: 0 })
  assert.deepEqual(pieceActions(piece(1, 26), 60), { up: [7, 26], all: [1, 26] }, 'the start of the file only grows up from the hunk')
  assert.deepEqual(pieceActions(piece(34, 60), 60), { down: [34, 53], all: [34, 60] }, 'the end of the file only grows down')
  assert.deepEqual(pieceActions(piece(34, 80), 100), { up: [61, 80], down: [34, 53], all: [34, 80] })
  assert.deepEqual(pieceActions(piece(34, 80), undefined), { up: [61, 80], down: [34, 53], all: [34, 80] })
  assert.deepEqual(pieceActions(piece(34, 34 + CONTEXT_STEP - 1), 100), { all: [34, 53] }, 'one step or less expands at once')
})

test('textLines numbers lines as a comparison does and sameContent matches abbreviated ids', () => {
  assert.deepEqual(textLines('a\nb\n'), ['a', 'b'])
  assert.deepEqual(textLines('a\nb'), ['a', 'b'])
  assert.deepEqual(textLines('a\n\n'), ['a', ''])
  assert.deepEqual(textLines(''), [])

  const oid = 'de980441c3'.padEnd(40, '0')
  assert.equal(sameContent(oid, oid), true)
  assert.equal(sameContent('de980441c3', oid), true, 'Jujutsu names the new side by an abbreviated id')
  assert.equal(sameContent('de98044', oid), true)
  assert.equal(sameContent('de980', oid), false, 'too short to name one object')
  assert.equal(sameContent('7be73ce3c1', oid), false)
  assert.equal(sameContent(undefined, oid), false)
  assert.equal(sameContent(oid, undefined), false)
})

test('wholeFileRanges shows every run the budget allows, smallest first, after what the reader expanded', () => {
  const gaps = diffGaps([MIDDLE], 60)
  assert.deepEqual(wholeFileRanges(gaps, [], 1000), { ranges: [[1, 26], [34, 60]], capped: false })
  assert.equal(rangeLines(wholeFileRanges(gaps, [], 1000).ranges), 53)

  // A budget for one run takes the smaller one; the other stays hidden.
  assert.deepEqual(wholeFileRanges(gaps, [], 30), { ranges: [[1, 26]], capped: true })
  // Expanded lines come first and count against the budget, leaving room for the rest of their gap only.
  assert.deepEqual(wholeFileRanges(gaps, [[50, 60]], 30), { ranges: [[34, 60]], capped: true })
  assert.deepEqual(wholeFileRanges(gaps, [[100, 120], [20, 30]], 1000).ranges, [[1, 26], [34, 60]],
    'ranges outside the current gaps fall away')

  // Rejected: no budget shows nothing new, and expanded lines past it are left for layoutGaps to cap.
  assert.deepEqual(wholeFileRanges(gaps, [], 0), { ranges: [], capped: true })
  assert.deepEqual(wholeFileRanges(gaps, [[1, 26]], 10), { ranges: [[1, 26]], capped: true })
  assert.deepEqual(wholeFileRanges([], [[1, 5]], 100), { ranges: [], capped: false }, 'a file without gaps has nothing to show')
})

test('withContext keeps the most recent files and drops a file without ranges', () => {
  const one = withContext({}, 'commit|a.js', [[1, 2]])
  const two = withContext(one, 'commit|b.js', [[3, 4]])
  assert.deepEqual(Object.keys(withContext(two, 'commit|a.js', [[1, 9]])), ['commit|b.js', 'commit|a.js'])
  assert.deepEqual(withContext(two, 'commit|a.js', []), { 'commit|b.js': [[3, 4]] })
  assert.equal(two['commit|a.js'], one['commit|a.js'], 'an untouched file keeps its ranges by identity')

  const full = Object.fromEntries(Array.from({ length: CONTEXT_FILES_MAX }, (_, at) => [`commit|f${at}.js`, [[1, 2] as const]]))
  const next = withContext(full, 'commit|new.js', [[1, 2]])
  assert.equal(Object.keys(next).length, CONTEXT_FILES_MAX)
  assert.equal('commit|f0.js' in next, false)
})

test('contentTarget names the new side of each comparison scope', () => {
  assert.deepEqual(contentTarget({ scope: 'staged', path: 'a.js' }), { scope: 'index', path: 'a.js' })
  assert.deepEqual(contentTarget({ scope: 'unstaged', path: 'a.js' }), { scope: 'worktree', path: 'a.js' })
  assert.deepEqual(contentTarget({ scope: 'commit', path: 'a.js', rev: 'c'.repeat(40) }), { scope: 'commit', path: 'a.js', rev: 'c'.repeat(40) })
  assert.deepEqual(contentTarget({ scope: 'stash', path: 'a.js', rev: 's'.repeat(40) }), { scope: 'stash', path: 'a.js', rev: 's'.repeat(40) })
  assert.equal(contentTarget({ scope: 'untracked', path: 'a.js' }), null, 'an untracked file is all change')
  assert.equal(contentTarget({ scope: 'stash-untracked', path: 'a.js', rev: 's'.repeat(40) }), null)
})

test('canFillGaps accepts only exact text comparisons of a file present on both sides', () => {
  const oid = 'a'.repeat(40)
  const diff = { kind: 'text' as const, path: 'a.js', before: true, after: true, hunks: [MIDDLE], newOid: oid }
  assert.equal(canFillGaps(diff), true)
  assert.equal(canFillGaps({ ...diff, newOid: undefined }), false)
  assert.equal(canFillGaps({ ...diff, before: false }), false, 'a created file has no unchanged lines')
  assert.equal(canFillGaps({ ...diff, after: false }), false, 'a deleted file has no new side')
  assert.equal(canFillGaps({ ...diff, hunks: [] }), false)
  assert.equal(canFillGaps({ ...diff, coarse: true }), false, 'approximate line numbers cannot place the text')
  assert.equal(canFillGaps({ kind: 'binary', path: 'a.png' }), false)
  assert.equal(canFillGaps(null), false)
})

test('the full-text cache keeps only answers that cannot change under their key', () => {
  clearContentCache()
  const oid = 'a'.repeat(40)
  const worktree = { scope: 'worktree', path: 'a.js' } as const
  const commit = { scope: 'commit', path: 'a.js', rev: 'c'.repeat(40) } as const
  const text = { kind: 'text', path: 'a.js', text: 'x\n', lines: 1, oid } as const
  const keyOf = (target: typeof worktree | typeof commit) => contentKey('/repo', target, oid)

  rememberContent(keyOf(worktree), worktree, oid, text)
  assert.deepEqual(cachedContent(keyOf(worktree)), text)
  rememberContent(keyOf(worktree), worktree, oid, { ...text, oid: 'b'.repeat(40) })
  assert.deepEqual(cachedContent(keyOf(worktree)), text, 'a text of another object never replaces the exact one')

  clearContentCache()
  rememberContent(keyOf(worktree), worktree, oid, { kind: 'binary', path: 'a.js', size: 3 })
  assert.equal(cachedContent(keyOf(worktree)), undefined, 'a working-tree answer without an id may change')
  rememberContent(keyOf(commit), commit, oid, { kind: 'binary', path: 'a.js', size: 3 })
  assert.deepEqual(cachedContent(keyOf(commit)), { kind: 'binary', path: 'a.js', size: 3 })
  assert.notEqual(contentKey('/other', commit, oid), keyOf(commit), 'each checkout has its own texts')
  clearContentCache()
})

test('isFileContent accepts the answers the route gives and rejects malformed ones', () => {
  assert.equal(isFileContent({ kind: 'text', path: 'a', text: '', lines: 0 }), true)
  for (const kind of ['binary', 'oversized', 'symlink', 'submodule', 'missing']) {
    assert.equal(isFileContent({ kind, path: 'a' }), true, kind)
  }
  assert.equal(isFileContent({ kind: 'text', path: 'a', lines: 0 }), false)
  assert.equal(isFileContent({ kind: 'text', text: '', lines: 0 }), false)
  assert.equal(isFileContent({ kind: 'tree', path: 'a' }), false)
  assert.equal(isFileContent('text'), false)
  assert.equal(isFileContent(null), false)
})
