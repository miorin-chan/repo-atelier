import test from 'node:test'
import assert from 'node:assert/strict'

import { ancestorDirs, changeMarks, openTreeDirs, parentDir } from '../dist/react/detail/browse.js'

const hunk = (oldStart: number, newStart: number, lines: string[]) => ({ oldStart, newStart, lines })

test('paths name their parents, and opened directories become the newest', () => {
  assert.deepEqual(ancestorDirs('a/b/c.ts'), ['a/', 'a/b/'])
  assert.deepEqual(ancestorDirs('a/b/'), ['a/'])
  assert.deepEqual(ancestorDirs('top.ts'), [])
  assert.equal(parentDir('a/b/c.ts'), 'a/b/')
  assert.equal(parentDir('a/b/'), 'a/')
  assert.equal(parentDir('top.ts'), '')
  assert.deepEqual(openTreeDirs(['a/', 'b/'], ['a/', 'a/c/']), ['b/', 'a/', 'a/c/'])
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
