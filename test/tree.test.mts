import test from 'node:test'
import assert from 'node:assert/strict'

import { validateRelPath } from '../dist/node/paths.js'
import {
  foldChains, listFromFiles, parseTreeDir, SEARCH_RESULT_MAX, searchPaths, TREE_CHAIN_MAX, TREE_ENTRY_MAX,
} from '../dist/core/tree.js'

test('parseTreeDir takes the root or one repository-relative directory with its slash', () => {
  assert.equal(parseTreeDir('', validateRelPath), '')
  assert.equal(parseTreeDir('src/', validateRelPath), 'src')
  assert.equal(parseTreeDir('src/client/', validateRelPath), 'src/client')
  for (const rejected of ['src', '/', '/src/', '../', 'src//', 'a/./b/', '-n/', null, 3]) {
    assert.equal(parseTreeDir(rejected, validateRelPath), undefined, String(rejected))
  }
})

test('listFromFiles folds a recursive file list into direct children and chains', () => {
  const files = [
    { path: 'README.md', type: 'file' as const },
    { path: 'run.sh', type: 'file' as const, executable: true },
    { path: 'pkg/only/deep/x.txt', type: 'file' as const },
    { path: 'src/a.ts', type: 'file' as const, conflict: true },
    { path: 'src/lib/b.ts', type: 'file' as const },
    { path: 'link', type: 'symlink' as const },
    { path: 'vendor', type: 'submodule' as const, commit: 'c'.repeat(40) },
  ]
  assert.deepEqual(listFromFiles('', files), {
    kind: 'dir',
    path: '',
    entries: [
      { name: 'pkg/only/deep', path: 'pkg/only/deep/', type: 'dir' },
      { name: 'src', path: 'src/', type: 'dir' },
      { name: 'README.md', path: 'README.md', type: 'file' },
      { name: 'link', path: 'link', type: 'symlink' },
      { name: 'run.sh', path: 'run.sh', type: 'file', executable: true },
      { name: 'vendor', path: 'vendor', type: 'submodule', commit: 'c'.repeat(40) },
    ],
    total: 6,
    truncated: false,
  })
  assert.deepEqual(listFromFiles('src', files), {
    kind: 'dir',
    path: 'src/',
    entries: [
      { name: 'lib', path: 'src/lib/', type: 'dir' },
      { name: 'a.ts', path: 'src/a.ts', type: 'file', conflict: true },
    ],
    total: 2,
    truncated: false,
  })
  // Rejected: a prefix that is only a name prefix, or a file, is no directory.
  assert.deepEqual(listFromFiles('sr', files), { kind: 'missing', path: 'sr/' })
  assert.deepEqual(listFromFiles('README.md', files), { kind: 'missing', path: 'README.md/' })
})

test('listFromFiles stops a chain at the depth limit and cuts a long listing', () => {
  const deep = Array.from({ length: TREE_CHAIN_MAX + 4 }, (_, at) => `d${at}`).join('/')
  const [chain] = (listFromFiles('', [{ path: `${deep}/leaf.txt`, type: 'file' }]) as { entries: { name: string }[] }).entries
  assert.equal(chain.name.split('/').length, TREE_CHAIN_MAX)

  const many = Array.from({ length: TREE_ENTRY_MAX + 5 }, (_, at) => ({ path: `f${String(at).padStart(5, '0')}`, type: 'file' as const }))
  const listing = listFromFiles('', many)
  assert.equal(listing.kind, 'dir')
  if (listing.kind !== 'dir') return
  assert.equal(listing.entries.length, TREE_ENTRY_MAX)
  assert.equal(listing.total, TREE_ENTRY_MAX + 5)
  assert.equal(listing.truncated, true)
})

test('foldChains reads one level per round for the chains still open', async () => {
  const levels: Record<string, { name: string, path: string, type: 'dir' | 'file' }[]> = {
    'a/': [{ name: 'b', path: 'a/b/', type: 'dir' }],
    'a/b/': [{ name: 'c', path: 'a/b/c/', type: 'dir' }],
    'a/b/c/': [{ name: 'x', path: 'a/b/c/x', type: 'file' }, { name: 'y', path: 'a/b/c/y', type: 'file' }],
    'e/': [{ name: 'f', path: 'e/f', type: 'file' }],
  }
  const rounds: string[][] = []
  const folded = await foldChains([
    { name: 'a', path: 'a/', type: 'dir' },
    { name: 'e', path: 'e/', type: 'dir' },
    { name: 'g', path: 'g', type: 'file' },
  ], async dirs => {
    rounds.push([...dirs])
    return new Map(dirs.map(dir => [dir, levels[dir] ?? []]))
  })
  assert.deepEqual(folded, [
    { name: 'a/b/c', path: 'a/b/c/', type: 'dir' },
    { name: 'e', path: 'e/', type: 'dir' },
    { name: 'g', path: 'g', type: 'file' },
  ])
  assert.deepEqual(rounds, [['a/', 'e/'], ['a/b/'], ['a/b/c/']])

  // Rejected: a read that gives up leaves every chain as listed.
  assert.deepEqual(await foldChains([{ name: 'a', path: 'a/', type: 'dir' }], async () => null), [{ name: 'a', path: 'a/', type: 'dir' }])
})

test('searchPaths ranks file-name matches before path matches, ignoring case', () => {
  const paths = ['src/Deep/x.txt', 'notes/deep.md', 'a/DEEPER.txt', 'z.txt', 'deep/inner/deep.ts']
  assert.deepEqual(searchPaths(paths, 'deep'), {
    matches: ['a/DEEPER.txt', 'deep/inner/deep.ts', 'notes/deep.md', 'src/Deep/x.txt'],
    scanned: 5,
    truncated: false,
  })
  assert.deepEqual(searchPaths(paths, 'nothing'), { matches: [], scanned: 5, truncated: false })

  const answer = searchPaths(Array.from({ length: 500 }, (_, at) => `file${at}.txt`), 'file', 300)
  assert.equal(answer.matches.length, SEARCH_RESULT_MAX)
  assert.equal(answer.scanned, 300)
  assert.equal(answer.truncated, true)
})
