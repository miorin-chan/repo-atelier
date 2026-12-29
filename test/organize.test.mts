/** What a typed name, a drop, and a deletion mean, before the Host is asked. */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createdPath, dropMoves, nameRange, neighborOf, renamedPath, summarizeMove } from '../dist/react/detail/organize.js'

test('a typed name creates below its directory, and anything that is not a path is refused', () => {
  assert.equal(createdPath('src/', ' dark.ts ', false), 'src/dark.ts')
  assert.equal(createdPath('', 'themes/dark.ts', false), 'themes/dark.ts')
  assert.equal(createdPath('src/', 'themes', true), 'src/themes/')
  assert.equal(createdPath('src/', 'themes/', false), 'src/themes/', 'a trailing slash asks for a folder')
  for (const typed of ['', '  ', '/', '/etc/passwd', '../up.ts', 'a//b', './a']) assert.equal(createdPath('src/', typed, false), null, typed)
})

test('a new path renames or moves an entry of the same kind', () => {
  assert.equal(renamedPath('src/a.ts', 'lib/b.ts'), 'lib/b.ts')
  assert.equal(renamedPath('src/a.ts', 'lib/'), 'lib/a.ts', 'a file sent to a folder keeps its name')
  assert.equal(renamedPath('src/', 'lib'), 'lib/')
  for (const typed of ['', '/', '../a.ts', 'lib//a.ts']) assert.equal(renamedPath('src/a.ts', typed), null, typed)
  const selected = (path: string) => {
    const { from, to } = nameRange(path)
    return path.slice(from, to)
  }
  assert.deepEqual(['src/a.test.ts', 'src/Makefile', 'src/.env', 'src/v1.2/'].map(selected), ['a.test', 'Makefile', '.env', 'v1.2'])
  assert.equal(summarizeMove([{ from: 'src/a.ts', to: 'src/b.ts' }]).kind, 'renamed')
  assert.equal(summarizeMove([{ from: 'src/a.ts', to: 'lib/b.ts' }]).kind, 'renamed')
  assert.equal(summarizeMove([{ from: 'src/a.ts', to: 'lib/a.ts' }]).kind, 'moved')
})

test('a drop moves the topmost rows, and never a directory into itself', () => {
  assert.deepEqual(dropMoves(['src/', 'src/a.ts', 'README.md'], 'lib/'), [{ from: 'src/', to: 'lib/src/' }, { from: 'README.md', to: 'lib/README.md' }])
  assert.deepEqual(dropMoves(['src/a.ts'], ''), [{ from: 'src/a.ts', to: 'a.ts' }])
  // What is there already stays; a drop that would only do that is none.
  assert.deepEqual(dropMoves(['lib/a.ts', 'b.ts'], 'lib/'), [{ from: 'b.ts', to: 'lib/b.ts' }])
  assert.deepEqual(dropMoves(['lib/a.ts'], 'lib/'), [])
  assert.deepEqual(dropMoves(['src/', 'b.ts'], 'src/deep/'), [], 'one that cannot go holds the rest back')
})

test('after a deletion the cursor goes to the next row that stays', () => {
  const stops = ['src/', 'src/a.ts', 'src/b.ts', 'z.ts'].map(path => (
    { kind: path.endsWith('/') ? 'dir' as const : 'file' as const, path, name: path, depth: 0, expanded: true, ignored: false }))
  assert.equal(neighborOf(stops, ['src/a.ts']), 'src/b.ts')
  assert.equal(neighborOf(stops, ['src/']), 'z.ts')
  assert.equal(neighborOf(stops, ['z.ts']), 'src/b.ts')
  assert.equal(neighborOf(stops, stops.map(stop => stop.path)), null)
})
