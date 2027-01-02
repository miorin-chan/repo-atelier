import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { GitRunner } from '../dist/node/git/runner.js'
import { createFakeSubprocess, git, GIT_TEST_ENV, initRepo } from './.helpers/host-harness.mts'

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'atelier-git-view-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'repo')
  const global = join(dir, 'global')
  const env = { ...process.env, ...GIT_TEST_ENV, GIT_CONFIG_GLOBAL: global, GIT_ALLOW_PROTOCOL: 'file' }
  initRepo(cwd, { env })
  const run = (...args: string[]) => git(cwd, args, env)
  const write = (path: string, text: string) => writeFileSync(join(cwd, path), text)
  write('story', 'first\n')
  run('add', 'story')
  run('commit', '-qm', 'start')
  const host = { subprocess: createFakeSubprocess({ env }) } as never
  const view = new GitRunner(host, 'git-readonly')
  return { cwd, dir, env, global, run, write, view, ordinary: new GitRunner(host) }
}

test('ordinary status and diff bypass the repository monitor only for the read', async t => {
  const { cwd, run, write, ordinary } = fixture(t)
  const monitor = 'echo monitor >> marker; exit 1 #'
  run('config', 'core.fsmonitor', monitor)
  write('story', 'changed\n')
  const status = await ordinary.ok(['status', '--porcelain=v2', '-z', '--untracked-files=normal'], { cwd })
  assert.match(status.stdout, /\.M .* story\0/u)
  const diff = await ordinary.ok(['--no-pager', 'diff', '--numstat', '-z'], { cwd })
  assert.match(diff.stdout, /1\t1\tstory\0/u)
  assert.equal(existsSync(join(cwd, 'marker')), false)
  assert.equal(run('config', '--get', 'core.fsmonitor'), monitor)
  run('status', '--porcelain')
  assert.match(readFileSync(join(cwd, 'marker'), 'utf8'), /monitor/u)
})

test('the temporary Git view reads raw files without running configured helpers or changing the index', async t => {
  const { cwd, global, run, write, view, ordinary } = fixture(t)
  write('story', 'later version\n')
  write('.gitattributes', 'story filter=Sample diff=Sample\n')
  write('ignored', 'ignored\n')
  write('excludes', 'ignored\n')
  run('config', '--file', global, 'core.excludesFile', join(cwd, 'excludes'))
  run('config', '--file', global, 'filter.Sample.clean', 'echo clean >> marker; cat')
  run('config', '--file', global, 'filter.Sample.required', 'true')
  run('config', 'core.fsmonitor', 'echo monitor >> marker; exit 1')
  run('config', 'diff.Sample.textconv', 'echo textconv >> marker; cat')
  run('config', 'diff.Sample.command', 'echo external >> marker')
  const index = () => readFileSync(join(cwd, '.git/index'))
  const marker = join(cwd, 'marker')
  const before = index()
  const status = await view.ok(['status', '--porcelain=v2', '-z', '--branch'], { cwd })
  assert.match(status.stdout, /\.M .* story\0/u)
  assert.doesNotMatch(status.stdout, /ignored/u)
  const diff = await view.ok(['--no-pager', 'diff', '--', 'story'], { cwd })
  assert.match(diff.stdout, /-first\n\+later version/u)
  // Defining a long-running filter later must also take effect on the same runner.
  run('config', 'filter.Sample.process', 'echo process >> marker; exit 1')
  const hash = await view.ok(['hash-object', '--path=story', '--stdin'], { cwd, stdin: 'later version\n' })
  assert.equal(hash.stdout.trim(), run('hash-object', '--no-filters', '--', 'story'))
  assert.equal(existsSync(marker), false)
  assert.deepEqual(index(), before)
  run('config', '--unset', 'filter.Sample.process')
  await ordinary.ok(['hash-object', '--path=story', '--stdin'], { cwd, stdin: 'later version\n' })
  assert.match(readFileSync(marker, 'utf8'), /clean/u)
})

test('content searches exclude repository metadata before collecting output, including nested paths', async t => {
  const { cwd, run, write, view } = fixture(t)
  mkdirSync(join(cwd, '.jj', 'store'), { recursive: true })
  mkdirSync(join(cwd, 'child', '.JJ'), { recursive: true })
  for (const file of ['.jj/store/entry', 'child/.JJ/secret', 'child/file.jj']) write(file, 'needle\n')
  run('add', '.')
  run('commit', '-qm', 'files')
  write('new', 'needle\n')
  const grep = ['--no-pager', 'grep', '-F', '--no-textconv', '--no-recurse-submodules']
  assert.equal((await view.ok([...grep, '--untracked', '-e', 'needle', '--'], { cwd })).stdout, 'child/file.jj:needle\nnew:needle\n')
  assert.equal((await view.ok([...grep, '-e', 'needle', 'HEAD', '--'], { cwd })).stdout, 'HEAD:child/file.jj:needle\n')
})

test('a submodule contributes its staged gitlink but never its files or nested changes', async t => {
  const { cwd, env, run, write, view } = fixture(t)
  const nested = join(cwd, 'sub')
  initRepo(nested, { env })
  write('sub/story', 'nested file\n')
  git(nested, ['add', 'story'], env)
  git(nested, ['commit', '-qm', 'nested'], env)
  const oid = git(nested, ['rev-parse', 'HEAD'], env)
  run('update-index', '--add', '--cacheinfo', `160000,${oid},sub`)
  run('config', 'status.submoduleSummary', 'true')
  run('config', 'submodule.recurse', 'true')
  write('sub/story', 'nested edit\n')
  const status = await view.ok(['status', '--porcelain=v2', '-z'], { cwd })
  assert.match(status.stdout, /^1 A\. S\.\.\. .* sub\0$/u)
  const staged = await view.run(['diff', '--cached', '--quiet', '--ita-invisible-in-index', '--'], { cwd })
  assert.equal(staged.exitCode, 1)
  const search = await view.run(['grep', '--untracked', '-e', 'nested', '--'], { cwd })
  assert.equal(search.exitCode, 1)
  assert.equal(search.stdout, '')
})

test('an unrepresentable filter key blocks conversions without blocking fixed history', async t => {
  const { cwd, run, view } = fixture(t)
  run('config', 'filter.unusual=name.clean', 'echo unexpected >> marker')
  await assert.rejects(view.run(['diff'], { cwd }), { code: 'worktree-protected' })
  const log = await view.ok(['--no-pager', 'log', '--format=%s', 'HEAD', '--'], { cwd })
  assert.equal(log.stdout, 'start\n')
})

test('a missing promisor blob stays missing even when the caller allows a local transport', async t => {
  const { cwd, dir, env, run, view } = fixture(t)
  const origin = join(dir, 'origin')
  initRepo(origin, { env })
  writeFileSync(join(origin, 'only-there'), 'not local\n')
  git(origin, ['add', 'only-there'], env)
  git(origin, ['commit', '-qm', 'elsewhere'], env)
  const oid = git(origin, ['rev-parse', 'HEAD:only-there'], env)
  run('config', 'remote.origin.url', origin)
  run('config', 'remote.origin.promisor', 'true')
  run('config', 'remote.origin.partialclonefilter', 'blob:none')
  const objects = () => run('count-objects', '-v')
  const before = objects()
  await assert.rejects(view.run(['cat-file', 'blob', oid], { cwd, env: { GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '0' } }),
    { code: 'not-found' })
  assert.equal(objects(), before)
})

test('read helpers reject write and network forms before invoking Git', async () => {
  let started = false
  const view = new GitRunner({ subprocess: createFakeSubprocess({ beforeSpawn: () => { started = true } }) } as never, 'git-readonly')
  for (const args of [['fetch'], ['worktree', 'prune'], ['hash-object', '-w', '--stdin'], ['config', 'user.name', 'change'],
    ['diff', '--output=result'], ['show', '--ext-diff'], ['grep', '--open-files-in-pager'],
    ['symbolic-ref', 'HEAD', 'refs/heads/other'], ['cat-file', '--filters', 'HEAD:story']]) {
    await assert.rejects(view.run(args, { cwd: tmpdir() }), { code: 'forbidden' })
  }
  assert.equal(started, false)
})
