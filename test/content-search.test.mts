/**
 * Searching the content of one version: which files count, how a hit reads,
 * and that a query is plain text wherever it goes.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { CONTENT_HIT_MAX, CONTENT_LINE_MAX, contentAnswer, hitText, matchRanges } from '../dist/core/content-search.js'
import { git } from './.helpers/host-harness.mts'
import { HAS_JJ, jjRepository, repository, serve, writeFiles } from './.helpers/working-tree.mts'

/** An answer as `path:line:text` lines. */
const lines = (body: any) => body.files.flatMap((file: any) => file.hits.map((hit: any) => `${file.path}:${hit.line}:${hit.text}`))

test('a query is literal text without case, and a long line keeps what surrounds the match', () => {
  assert.deepEqual(matchRanges('A.b a.B axb', 'a.b'), [{ from: 0, to: 3 }, { from: 4, to: 7 }])
  assert.deepEqual(matchRanges('x[1]-{y}/\\z', ']-{Y}/\\'), [{ from: 3, to: 10 }])
  assert.deepEqual(matchRanges('abc', 'd'), [])
  assert.equal(hitText('\t  value = 1  ', 'VALUE'), 'value = 1')
  const long = `${'a'.repeat(500)}needle${'b'.repeat(500)}`
  const text = hitText(long, 'needle')
  assert.equal(text, `…${'a'.repeat(40)}needle${'b'.repeat(CONTENT_LINE_MAX - 46)}…`)
})

test('an answer groups its hits by file and says when there were more', () => {
  const hits = Array.from({ length: CONTENT_HIT_MAX + 1 }, (_, at) => ({ path: at % 2 === 0 ? 'b' : 'a', line: at + 1, text: 'x' }))
  const full = contentAnswer(hits.slice(0, CONTENT_HIT_MAX), 'x')
  assert.deepEqual([full.truncated, full.files.map(file => [file.path, file.hits.length])], [false, [['a', 250], ['b', 250]]])
  assert.equal(contentAnswer(hits, 'x').truncated, true)
})

test('content search reads the disk, a commit, or a stash, each as its own version', async t => {
  let first = ''
  const { root, get } = serve(t, root => {
    repository({
      '.gitignore': 'cache/\n', 'src/a.ts': 'const Needle = 1\n\n  // a needle\n', 'src/x:3:y.txt': 'needle\r\n',
      'gone.txt': 'needle\n', 'bin.dat': Buffer.from('needle\0'), 'cache/x': 'needle\n',
    })(root)
    first = git(root, ['rev-parse', 'HEAD'])
    // Settings of the user's own must not change what is parsed.
    for (const [key, value] of [['grep.column', 'true'], ['grep.heading', 'true'], ['grep.break', 'true'], ['grep.lineNumber', 'false'], ['color.ui', 'always'], ['grep.patternType', 'perl']]) {
      git(root, ['config', key, value])
    }
  })
  const search = (params: Record<string, string>) => get('contentSearch', { query: 'needle', ...params })
  const committed = ['gone.txt:1:needle', 'src/a.ts:1:const Needle = 1', 'src/a.ts:3:// a needle', 'src/x:3:y.txt:1:needle']
  assert.deepEqual(lines((await search({ scope: 'commit', rev: first })).body), committed)

  rmSync(join(root, 'gone.txt'))
  writeFiles(root, { 'src/a.ts': 'nothing\n', 'new.txt': 'a new needle\n' })
  const disk = (await search({ scope: 'worktree' })).body
  assert.deepEqual([lines(disk), disk.truncated], [['new.txt:1:a new needle', 'src/x:3:y.txt:1:needle'], false])

  git(root, ['stash', 'push', '-qu'])
  const stash = git(root, ['rev-parse', 'refs/stash'])
  assert.deepEqual(lines((await search({ scope: 'stash', rev: stash })).body), ['new.txt:1:a new needle', 'src/x:3:y.txt:1:needle'])
})

test('a query reaches Git as text, and a request that cannot be searched is refused', async t => {
  const { get, root } = serve(t, repository({ 'a.txt': '--help .* $(x)\n-e\n"quoted" \\back\n' }))
  const search = (query: string, params = {}) => get('contentSearch', { scope: 'worktree', query, ...params })
  for (const [query, line] of [['--help', 1], ['.* $(x)', 1], ['-e', 2], ['"quoted" \\', 3]] as const) {
    const { status, body } = await search(query)
    assert.deepEqual([status, body.files?.[0]?.hits.map((hit: any) => hit.line)], [200, [line]], query)
  }
  assert.deepEqual((await search('absent')).body, { files: [], truncated: false })
  for (const query of ['', 'x', ' x ', 'a\nb', 'x'.repeat(201)]) assert.equal((await search(query)).status, 400, JSON.stringify(query))
  assert.equal((await search('back', { scope: 'commit', rev: 'HEAD' })).status, 400)
  assert.equal((await search('back', { scope: 'index' })).status, 400)
  writeFileSync(join(root, '.git/config'), 'broken [')
  assert.notEqual((await search('back')).status, 200)
})

test('Jujutsu searches a commit, telling a path with colons from its line number', { skip: !HAS_JJ }, async t => {
  const { root, get } = serve(t, jjRepository({ 'b:3:c.txt': 'Needle a:4:b\n', 'src/a.ts': 'x\n  "needle" \\n: 1:2:3\n', 'bin.dat': Buffer.from('needle\0') }))
  const search = (query: string, rev = '@') => get('contentSearch', { scope: 'commit', rev, query })
  assert.deepEqual(lines((await search('needle')).body), ['b:3:c.txt:1:Needle a:4:b', 'src/a.ts:2:"needle" \\n: 1:2:3'])
  assert.deepEqual(lines((await search('"NEEDLE" \\')).body), ['src/a.ts:2:"needle" \\n: 1:2:3'])
  assert.deepEqual((await search('absent')).body, { files: [], truncated: false })
  const before = execFileSync('jj', ['--ignore-working-copy', 'log', '--no-graph', '-r', '@', '-T', 'commit_id'], { cwd: root, encoding: 'utf8' })
  execFileSync('jj', ['new', '--quiet'], { cwd: root })
  writeFileSync(join(root, 'src/a.ts'), 'gone\n')
  assert.equal(lines((await search('needle', before)).body).length, 2)
})
