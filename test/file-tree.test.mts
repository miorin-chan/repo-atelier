/** The rows of the file layer's tree, one directory at a time. */

import test from 'node:test'
import assert from 'node:assert/strict'

import { fileTreeRows, stopIndex } from '../dist/react/detail/file-tree.js'

const ready = (path: string, entries: [string, string][], total = entries.length) => ({
  status: 'ready' as const,
  listing: {
    kind: 'dir' as const, path, total, truncated: total > entries.length,
    entries: entries.map(([entryPath, name]) => ({ path: entryPath, name, type: entryPath.endsWith('/') ? 'dir' as const : 'file' as const })),
  },
})

test('open directories list their children in place, and only the ones in view are asked for', () => {
  const listings = new Map<string, ReturnType<typeof ready> | { status: 'error' }>([
    ['', ready('', [['docs/guide/', 'docs/guide'], ['src/', 'src'], ['README.md', 'README.md']])],
    ['src/', ready('src/', [['src/deep/', 'deep'], ['src/a.js', 'a.js']], 5)],
  ])
  const { rows, needed } = fileTreeRows(listings, new Set(['src/', 'docs/guide/', 'src/deep/']))
  assert.deepEqual(rows.map(row => [row.kind, row.path, row.depth]), [
    ['dir', 'docs/guide/', 0], ['loading', 'docs/guide/', 1],
    ['dir', 'src/', 0], ['dir', 'src/deep/', 1], ['loading', 'src/deep/', 2], ['file', 'src/a.js', 1], ['more', 'src/', 1],
    ['file', 'README.md', 0],
  ])
  assert.equal(rows.find(row => row.kind === 'more')!.count, 3)
  assert.deepEqual(needed, ['', 'docs/guide/', 'src/', 'src/deep/'])

  // Rejected: an open directory under a closed one is neither drawn nor read.
  assert.deepEqual(fileTreeRows(listings, new Set(['src/deep/'])).needed, [''])
  // A listing that failed says so in its own place.
  assert.deepEqual(fileTreeRows(new Map([...listings, ['src/', { status: 'error' as const }]]), new Set(['src/'])).rows[2],
    { kind: 'error', path: 'src/', depth: 1 })
})

test('a cursor whose row is gone stands on the closest row', () => {
  const dir = (path: string) => ({ kind: 'dir' as const, path, name: path, depth: 0, expanded: false, ignored: false })
  const file = (path: string) => ({ kind: 'file' as const, path, name: path, depth: 0, ignored: false })
  const stops = [dir('docs/guide/'), dir('src/'), dir('src/deep/'), file('src/a.js'), file('README.md')]
  assert.deepEqual(['src/a.js', 'src/deep/gone.js', 'src/gone.js', 'docs/', 'gone.js', null].map(path => stopIndex(stops, path)), [3, 2, 1, 0, 0, 0])
})
