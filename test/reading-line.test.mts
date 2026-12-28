/** The line a file is read at, carried between its versions. */

import test from 'node:test'
import assert from 'node:assert/strict'

import { compareBase, mapLine, sameVersion } from '../dist/react/detail/reading-line.js'

const hunk = (oldStart: number, newStart: number, lines: string[]) => ({ oldStart, newStart, lines })
const commit = (rev: string, root = '/repo') => ({ scope: 'commit' as const, rev, root })
const worktree = (root: string) => ({ scope: 'worktree' as const, rev: null, root })

test('a reading line compares only versions the current checkout can read', () => {
  assert.equal(sameVersion(commit('abc', '/one'), commit('abc', '/two')), true, 'a commit is the same from any checkout')
  assert.equal(sameVersion(worktree('/one'), worktree('/two')), false)
  assert.deepEqual(compareBase(commit('abc'), commit('def')), commit('abc'))
  assert.deepEqual(compareBase(worktree('/repo'), commit('def')), worktree('/repo'))
  // Rejected: the same version, and a working tree another checkout or a working tree cannot read.
  assert.equal(compareBase(commit('abc'), commit('abc', '/other')), null)
  assert.equal(compareBase(worktree('/other'), commit('abc')), null)
  assert.equal(compareBase(worktree('/repo'), worktree('/repo')), null)
})

test('mapLine carries a line across one comparison in either direction', () => {
  const hunks = [
    hunk(3, 3, [' c', '-d', '-e', '+D', ' f']),
    hunk(10, 9, [' j', '+k', '+l', ' m']),
  ]
  // Before any hunk, unchanged context, and after each hunk's net change.
  assert.equal(mapLine(hunks, 1, true), 1)
  assert.equal(mapLine(hunks, 3, true), 3)
  assert.equal(mapLine(hunks, 6, true), 5)
  assert.equal(mapLine(hunks, 8, true), 7)
  assert.equal(mapLine(hunks, 11, true), 12)
  assert.equal(mapLine(hunks, 40, true), 41)
  // A removed line lands where the other side's run begins.
  assert.equal(mapLine(hunks, 4, true), 4)
  assert.equal(mapLine(hunks, 5, true), 4)
  // Backward: an added line lands where the old side's run begins.
  assert.equal(mapLine(hunks, 4, false), 4)
  assert.equal(mapLine(hunks, 10, false), 11)
  assert.equal(mapLine(hunks, 11, false), 11)
  assert.equal(mapLine(hunks, 12, false), 11)
  assert.equal(mapLine(hunks, 41, false), 40)
  // A hunk with no old lines follows the line it names.
  assert.equal(mapLine([hunk(5, 6, ['+x', '+y'])], 6, true), 8)
  assert.equal(mapLine([hunk(5, 6, ['+x', '+y'])], 5, true), 5)
  // Rejected: nothing maps below the first line.
  assert.equal(mapLine([hunk(1, 1, ['-a', '-b', ' c'])], 1, true), 1)
})
