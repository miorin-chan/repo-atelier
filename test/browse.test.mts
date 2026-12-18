import test from 'node:test'
import assert from 'node:assert/strict'

import { ancestorDirs, changeMarks, EMPTY_BROWSE, parentDir, revealPath, sanitizeBrowse } from '../dist/react/detail/browse.js'

const hunk = (oldStart: number, newStart: number, lines: string[]) => ({ oldStart, newStart, lines })

test('sanitizeBrowse keeps repository-relative open paths', () => {
  assert.deepEqual(sanitizeBrowse({
    dirs: ['src/', 'src/', 'src/lib/', '../up/', '/abs/', 'no-slash', 7],
    files: ['src/a.ts', 'src/', 'a/../b', ''],
    cursor: 'src/lib/',
    anchor: { path: 'src/a.ts', line: 12 },
  }), { dirs: ['src/', 'src/lib/'], files: ['src/a.ts'] }, 'a retired cursor and reading line are dropped')
  // Rejected: a stored value of the wrong shape, and paths past the limit.
  assert.deepEqual(sanitizeBrowse([]), EMPTY_BROWSE)
  assert.deepEqual(sanitizeBrowse('src/'), EMPTY_BROWSE)
  assert.deepEqual(sanitizeBrowse({ dirs: Array.from({ length: 600 }, (_, at) => `d${at}/`) }).dirs.length, 500)
})

test('paths name their parents, and revealing one opens every directory above it', () => {
  assert.deepEqual(ancestorDirs('a/b/c.ts'), ['a/', 'a/b/'])
  assert.deepEqual(ancestorDirs('a/b/'), ['a/'])
  assert.deepEqual(ancestorDirs('top.ts'), [])
  assert.equal(parentDir('a/b/c.ts'), 'a/b/')
  assert.equal(parentDir('a/b/'), 'a/')
  assert.equal(parentDir('top.ts'), '')
  assert.deepEqual(revealPath({ ...EMPTY_BROWSE, dirs: ['a/'] }, 'a/b/c.ts', true), { dirs: ['a/', 'a/b/'], files: ['a/b/c.ts'] })
  assert.deepEqual(revealPath(EMPTY_BROWSE, 'a/b/', false), { dirs: ['a/', 'a/b/'], files: [] })
})

test('changeMarks marks added and rewritten lines, and where a pure deletion was', () => {
  const marks = changeMarks([
    hunk(1, 1, [' a', '-b', '+B', ' c', '-d', ' e']),
    hunk(20, 19, [' x', '+y', ' z', '-w']),
  ])
  assert.deepEqual([...marks.changed], [2, 20])
  // A rewrite marks only its new line; a deletion marks the line now below it, or the end.
  assert.deepEqual([...marks.deletedBefore], [4, 22])
  assert.deepEqual(changeMarks([hunk(0, 1, ['+one', '+two'])]), { changed: new Set([1, 2]), deletedBefore: new Set() })
})
