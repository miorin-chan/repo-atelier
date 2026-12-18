/**
 * Following one file along the timeline: the stored follow, the line carried
 * between versions, the card it reads in, and the row the tree adds for it.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { compareBase, followKey, mapLine, sameVersion, sanitizeFollow } from '../dist/react/detail/follow.js'
import { buildNodeRows, UNCHANGED_GROUP } from '../dist/react/detail/tree.js'
import { applyReadingSnapshot, extractReadingSnapshot } from '../dist/react/handoff.js'
import { defaultState, nodePatch, sanitizeState } from '../dist/react/state.js'

const hunk = (oldStart: number, newStart: number, lines: string[]) => ({ oldStart, newStart, lines })
const commit = (rev: string, root = '/repo') => ({ scope: 'commit' as const, rev, root })
const worktree = (root: string) => ({ scope: 'worktree' as const, rev: null, root })

test('sanitizeFollow keeps a file path, its reading, and a positive line with a well-formed version', () => {
  assert.deepEqual(sanitizeFollow({ path: 'src/a.ts', reading: 'source', anchor: { line: 12, version: commit('abc') } }),
    { path: 'src/a.ts', reading: 'source', anchor: { line: 12, version: commit('abc') } })
  assert.deepEqual(sanitizeFollow({ path: 'a.ts' }), { path: 'a.ts', reading: 'diff', anchor: null })
  const version = (value: unknown) => sanitizeFollow({ path: 'a.ts', anchor: { line: 3, version: value } })?.anchor?.version
  assert.deepEqual(version(worktree('/repo')), worktree('/repo'))
  assert.deepEqual(version({ scope: 'stash', rev: 'abc', root: '/repo', extra: 1 }), { scope: 'stash', rev: 'abc', root: '/repo' })
  // Rejected versions keep the line but compare nothing: a working tree with a
  // revision, a commit without one, no root, an unknown scope, or another shape.
  for (const value of [
    { scope: 'worktree', rev: 'abc', root: '/repo' }, { scope: 'commit', rev: null, root: '/repo' },
    { scope: 'commit', rev: 'abc' }, { scope: 'index', rev: 'abc', root: '/repo' }, 'abc', undefined,
  ]) assert.equal(version(value), null, JSON.stringify(value))
  // Rejected: an unknown reading reads the diff, and a line below one drops the line.
  assert.equal(sanitizeFollow({ path: 'a.ts', reading: 'SOURCE' })?.reading, 'diff')
  for (const line of [0, -1, 1.5, '3', Number.NaN]) assert.equal(sanitizeFollow({ path: 'a.ts', anchor: { line } })?.anchor, null)
  // Rejected: a directory, a path that climbs or is absolute, and values of the wrong shape follow nothing.
  for (const path of ['src/', '../a.ts', '/abs.ts', 'a/../b.ts', '', 7]) assert.equal(sanitizeFollow({ path }), null, String(path))
  for (const value of [null, 'a.ts', ['a.ts'], 3]) assert.equal(sanitizeFollow(value), null)
})

test('a reading line compares only versions the current checkout can read', () => {
  assert.equal(sameVersion(commit('abc', '/one'), commit('abc', '/two')), true, 'a commit is the same from any checkout')
  assert.equal(sameVersion(worktree('/one'), worktree('/two')), false)
  assert.deepEqual(compareBase(commit('abc'), commit('def')), commit('abc'))
  assert.deepEqual(compareBase(worktree('/repo'), commit('def')), worktree('/repo'))
  // Rejected: the same version, an unknown one, and a working tree another checkout or a working tree cannot read.
  assert.equal(compareBase(commit('abc'), commit('abc', '/other')), null)
  assert.equal(compareBase(null, commit('abc')), null)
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

test('the reading line of a followed path belongs to its working-tree card', () => {
  const file = (group: string, path: string) => ({ kind: 'file', group, key: `${group}|${path}`, depth: 0, name: path, path, entry: { path, status: 'M' } })
  assert.equal(followKey([file('staged', 'a.ts'), file('unstaged', 'a.ts')], 'a.ts'), 'unstaged|a.ts')
  assert.equal(followKey([file('staged', 'a.ts')], 'a.ts'), 'staged|a.ts', 'a staged card reads when it is the only one')
  assert.equal(followKey([file('tree', 'a.ts')], 'a.ts'), 'tree|a.ts')
  // Rejected: another path, and a directory with the same name.
  assert.equal(followKey([file('commit', 'b.ts'), { kind: 'dir', group: 'commit', key: 'commit|a.ts', path: 'a.ts/' }], 'a.ts'), null)
})

test('a followed path the node left alone joins its tree as an unchanged row, in either scope', () => {
  const groups = [{ id: 'commit', entries: [{ path: 'src/a.js', status: 'M', added: 1, deleted: 1 }] }]
  const followed = (path: string, open: string[] = []) => ({ group: 'commit', path, open: new Set(open) })
  const shape = rows => rows.map(row => [row.kind, row.key, row.depth, row.kind === 'dir' ? row.expanded : undefined])

  // Beside the changes, by name, even while only the changes are listed.
  assert.deepEqual(shape(buildNodeRows(groups, { followed: followed('src/b.js') })), [
    ['dir', 'commit|src', 0, true],
    ['file', 'commit|src/a.js', 1, undefined],
    ['file', `${UNCHANGED_GROUP}|src/b.js`, 1, undefined],
  ])
  const unchanged = buildNodeRows(groups, { followed: followed('src/b.js') }).find(row => row.key === `${UNCHANGED_GROUP}|src/b.js`)
  assert.equal(unchanged.entry.unchanged, true)
  assert.deepEqual(buildNodeRows(groups, { followed: followed('src/b.js') })[0].entries.map(entry => entry.path), ['src/a.js'],
    'staging the directory never reaches the followed file')

  // Its unchanged directories open by path, as in "All files", and need no listing to draw it.
  assert.deepEqual(shape(buildNodeRows(groups, { followed: followed('docs/guide/x.md') })).slice(0, 1),
    [['dir', `${UNCHANGED_GROUP}|docs`, 0, false]])
  const open = buildNodeRows(groups, { followed: followed('docs/guide/x.md', ['docs/', 'docs/guide/']) })
  assert.deepEqual(shape(open).slice(0, 3), [
    ['dir', `${UNCHANGED_GROUP}|docs`, 0, true],
    ['dir', `${UNCHANGED_GROUP}|docs/guide`, 1, true],
    ['file', `${UNCHANGED_GROUP}|docs/guide/x.md`, 2, undefined],
  ])

  // A version with no changes draws the followed path alone.
  assert.deepEqual(shape(buildNodeRows([], { followed: followed('a.txt') })), [['file', `${UNCHANGED_GROUP}|a.txt`, 0, undefined]])

  // In "All files" the listing adds the rest, and the followed file is not drawn twice.
  const listings = new Map([['', [{ name: 'src', path: 'src/', type: 'dir' }]], ['src/', [{ name: 'b.js', path: 'src/b.js', type: 'file' }]]])
  const both = buildNodeRows(groups, { listed: { group: 'commit', listings, open: new Set() }, followed: followed('src/b.js') })
  assert.deepEqual(both.filter(row => row.path === 'src/b.js').map(row => row.key), [`${UNCHANGED_GROUP}|src/b.js`])

  // Rejected: a path the node changed keeps its changed row alone, a path under a directory Git
  // reported whole waits for that directory's own listing, and another group's follow adds nothing here.
  assert.deepEqual(buildNodeRows(groups, { followed: followed('src/a.js') }).map(row => row.key), ['commit|src', 'commit|src/a.js'])
  const untracked = [{ id: 'unstaged', entries: [{ path: 'notes/', status: '?', untracked: true, directory: true }] }]
  assert.equal(buildNodeRows(untracked, { followed: { group: 'unstaged', path: 'notes/a.md', open: new Set(['notes/']) } })
    .some(row => row.path === 'notes/a.md'), false)
  const inside = { group: 'unstaged', path: 'notes/a.md', open: new Set(['notes/']) }
  const loaded = entries => buildNodeRows(untracked, {
    followed: inside, dirs: { 'unstaged|notes': true }, dirChildren: { 'unstaged|notes': entries },
  }).filter(row => row.kind === 'file' && row.path === inside.path).map(row => row.key)
  assert.deepEqual(loaded([]), ['tree|notes/a.md'], 'a missing path joins the directory after its own listing arrives')
  assert.deepEqual(loaded([{ path: 'notes/a.md', name: 'a.md', type: 'file' }]), ['unstaged|notes/a.md'])
  assert.deepEqual(buildNodeRows(groups, { followed: { group: 'merged', path: 'src/b.js', open: new Set() } })
    .filter(row => row.group === 'commit').map(row => row.key), ['commit|src', 'commit|src/a.js'])
})

test('the follow is stored with the Session, survives a node change, and travels in a handoff', () => {
  const follow = { path: 'src/a.ts', reading: 'source', anchor: { line: 9, version: commit('abc') } }
  assert.deepEqual(sanitizeState({ follow }).follow, follow)
  assert.equal(sanitizeState({}).follow, null, 'a new Session follows nothing')
  // Rejected: a stored follow of the wrong shape follows nothing.
  assert.equal(sanitizeState({ follow: { path: 'src/' } }).follow, null)

  const state = { ...defaultState(), repo: '/repo', node: 'abc1234', follow }
  assert.equal('follow' in nodePatch(state, 'def5678', true), false, 'moving along the timeline keeps the follow')
  const moved = applyReadingSnapshot({ ...defaultState(), repo: '/other' }, extractReadingSnapshot(state))
  assert.deepEqual(moved.follow, follow)
})
