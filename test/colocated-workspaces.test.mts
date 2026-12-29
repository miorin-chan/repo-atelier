import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gitRaw, postJson } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

const options = { skip: !HAS_JJ }
const path = '/api/vcs.worktree'

function fixture(t: TestContext, kind: 'colocated' | 'linked' = 'colocated') {
  let inject: ((cwd: string, argv: string[]) => void) | undefined
  const writes: string[][] = []
  const { repo, home, jj, run, env, field, op, routes } = jujutsuFixture(t, kind, ({ cwd, argv }) => {
    if (argv.includes('workspace') && !argv.includes('list') && !argv.includes('-h')) writes.push(argv)
    inject?.(cwd, argv)
  })
  const post = routes.find(endpoint => endpoint.path === path)!.fetch
  const target = join(home, 'review')
  const git = (cwd: string, ...args: string[]) => gitRaw(cwd, args, env)
  const put = (cwd: string, text: string) => writeFileSync(join(cwd, 'story'), text)
  put(repo, '10')
  jj('describe', '-m', 'base')
  jj('new')
  put(repo, '20')
  jj('describe', '-m', 'source')
  const add = () => jj('workspace', 'add', '--colocate', '--name=review', '-r', '@-', target)
  const stage = (cwd: string) => {
    put(cwd, '30')
    git(cwd, 'add', 'story')
    const blob = git(cwd, 'rev-parse', ':story').trim()
    git(cwd, 'update-index', '--add', '--cacheinfo', `100644,${blob},staged-only`)
    put(cwd, '60')
  }
  const tree = (cwd: string) => ({
    head: git(cwd, 'rev-parse', 'HEAD'), index: git(cwd, 'ls-files', '--stage', '-z'), disk: readFileSync(join(cwd, 'story')),
    at: run(cwd, '--ignore-working-copy', '--at-op=@', 'log', '-G', '-r', '@', '-T', 'commit_id'),
  })
  const state = () => ({ source: tree(repo), linked: existsSync(target) ? tree(target) : null, op: op(), refs: git(repo, 'show-ref') })
  const apply = (action: 'create' | 'remove' | 'forget') => postJson(post, path, {
    scopeId: 'session', repo, action, ...(action === 'create' ? { path: '../review', revision: field('commit_id', '@-') }
      : { worktree: target, expectedName: 'review' }),
  })
  return { repo, target, jj, run, git, add, apply, stage, state, tree, writes, inject: (fn: typeof inject) => { inject = fn } }
}

for (const action of ['create', 'remove', 'forget'] as const) {
  test(`workspace ${action} refuses a stale linked source with staged versions`, options, async t => {
    const f = fixture(t, 'linked')
    if (action !== 'create') f.add()
    f.jj('--ignore-working-copy', 'new')
    f.stage(f.repo)
    const before = f.state()
    const { status, body } = await f.apply(action)
    assert.equal(status, 409, JSON.stringify(body))
    assert.equal(body.error.code, action === 'forget' ? 'worktree-stale' : 'worktree-dirty')
    assert.deepEqual(f.writes, [])
    assert.deepEqual(f.state(), before)
  })
}

test('forget uses no source checkout and preserves staged versions on the current workspace', options, async t => {
  const f = fixture(t)
  f.add()
  f.stage(f.repo)
  const before = f.tree(f.repo)
  const { status, body } = await f.apply('forget')
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(f.writes.length, 1)
  assert.ok(f.writes[0].includes('--ignore-working-copy') && f.writes[0].includes('--at-op=@'))
  assert.deepEqual(f.tree(f.repo), before)
  assert.equal(existsSync(join(f.target, '.git')), false)
  assert.equal(readFileSync(join(f.target, 'story'), 'utf8'), '10')
})

test('forget checks the actual target checkout, even when its first parent has not changed', options, async t => {
  const f = fixture(t)
  f.add()
  f.run(f.target, '--ignore-working-copy', 'describe', '-m', 'new revision with the same parent')
  const before = f.state()
  const { status, body } = await f.apply('forget')
  assert.equal(status, 409)
  assert.equal(body.error.code, 'worktree-stale')
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.state(), before)
})

test('forget respects the linked target index lock, including on an otherwise clean target', options, async t => {
  const f = fixture(t)
  f.add()
  const dir = f.git(f.target, 'rev-parse', '--absolute-git-dir').trim()
  writeFileSync(join(dir, 'index.lock'), 'busy', { flag: 'wx' })
  const before = f.state()
  const { status, body } = await f.apply('forget')
  assert.equal(status, 409)
  assert.equal(body.error.code, 'worktree-dirty')
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.state(), before)
  assert.equal(readFileSync(join(dir, 'index.lock'), 'utf8'), 'busy')
})

test('remove rechecks the target index after the source snapshot', options, async t => {
  const f = fixture(t)
  f.add()
  let staged: ReturnType<typeof f.state> | undefined
  let snapshot = false
  f.inject((cwd, argv) => {
    if (!snapshot) {
      snapshot = cwd === f.repo && argv.includes('log') && !argv.includes('--ignore-working-copy')
      return
    }
    f.inject(undefined)
    f.stage(f.target)
    staged = f.state()
  })
  const { status, body } = await f.apply('remove')
  assert.ok(staged)
  assert.equal(status, 409)
  assert.equal(body.error.code, 'worktree-dirty')
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.state(), staged)
})

test('a source index change after workspace creation suspends the result without repeating the command', options, async t => {
  const f = fixture(t)
  let staged: ReturnType<typeof f.state> | undefined
  f.inject(() => {
    if (!existsSync(f.target)) return
    f.inject(undefined)
    f.stage(f.repo)
    staged = f.state()
  })
  const { status, body } = await f.apply('create')
  assert.ok(staged)
  assert.equal(status, 409)
  assert.equal(body.error.code, 'worktree-partial')
  assert.equal(f.writes.length, 1)
  assert.deepEqual(f.state(), staged)
})
