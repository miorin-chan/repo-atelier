import assert from 'node:assert/strict'
import { readFileSync, readlinkSync, renameSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import { git, postJson } from './.helpers/host-harness.mts'
import { repository, serve, writeFiles } from './.helpers/working-tree.mts'

function fixture(t: TestContext, initial: Record<string, string>) {
  const { root, routes } = serve(t, repository(initial))
  const run = (...args: string[]) => git(root, args)
  const read = (path: string) => readFileSync(join(root, path), 'utf8')
  const state = () => ({ head: run('symbolic-ref', 'HEAD'), refs: run('show-ref'), index: run('ls-files', '--stage') })
  const expected = () => ({ worktree: root, ref: run('symbolic-ref', 'HEAD'), head: run('rev-parse', 'HEAD') })
  const post = (key: keyof typeof routes, path: string, body: object) => (
    postJson(routes[key], `/api/vcs.${path}`, { scopeId: 's', repo: root, ...body })
  )
  const sha = run('rev-parse', 'HEAD')
  const reset = (target = sha) => post('commitOp', 'commit-op', { action: 'reset', mode: 'hard', sha: target, expected: expected() })
  const blocked = async (path: string) => {
    const original = state()
    const answer = await reset()
    assert.equal(answer.status, 409)
    assert.equal(answer.body.error.code, 'checkout-obstructed')
    assert.equal(answer.body.error.path, path)
    assert.deepEqual(state(), original)
  }
  return { root, run, read, post, state, expected, reset, blocked }
}

test('hard reset preserves an untracked file in the target and allows unrelated files', async t => {
  const { root, run, read, blocked, reset } = fixture(t, { 'base.txt': 'base' })
  run('rm', '-q', 'base.txt')
  run('commit', '-qm', 'remove')
  writeFiles(root, { 'base.txt': 'unsaved local version', 'other.txt': 'control' })
  await blocked('base.txt')
  assert.equal(read('base.txt'), 'unsaved local version')
  run('add', 'base.txt')
  assert.equal((await reset()).status, 200)
  assert.equal(read('base.txt'), 'base')
  assert.equal(read('other.txt'), 'control')
})

for (const kind of ['file', 'symlink']) {
  test(`hard reset refuses an ignored ${kind} blocking a target directory`, async t => {
    const { root, run, read, blocked } = fixture(t, { 'dir/file': 'tracked' })
    run('rm', '-qr', 'dir')
    writeFiles(root, { '.gitignore': 'dir\n' })
    run('add', '.gitignore')
    run('commit', '-qm', 'ignore dir')
    if (kind === 'file') writeFiles(root, { dir: 'local' })
    else symlinkSync('elsewhere', join(root, 'dir'))
    await blocked('dir')
    if (kind === 'file') assert.equal(read('dir'), 'local')
    else assert.equal(readlinkSync(join(root, 'dir')), 'elsewhere')
  })
}

test('hard reset can replace a tracked directory with a file only when no local children would be lost', async t => {
  const { root, run, read, blocked, reset } = fixture(t, { config: 'flat', '.gitignore': 'config/local\n' })
  run('rm', '-q', 'config')
  writeFiles(root, { 'config/tracked': 'tracked' })
  run('add', 'config/tracked')
  run('commit', '-qm', 'track child')
  writeFiles(root, { 'config/local': 'ignored' })
  await blocked('config')
  assert.equal(read('config/tracked'), 'tracked')
  assert.equal(read('config/local'), 'ignored')
  run('add', '-f', 'config/local')
  assert.equal((await reset()).status, 200)
  assert.equal(read('config'), 'flat')
})

test('hard reset protects a local directory even when the same file is tracked in both trees', async t => {
  const { root, run, read, blocked } = fixture(t, { config: 'flat' })
  run('commit', '-qm', 'next', '--allow-empty')
  run('rm', '-q', 'config')
  run('restore', '--staged', '--', 'config')
  writeFiles(root, { 'config/notes': 'local' })
  await blocked('config')
  assert.equal(read('config/notes'), 'local')
})

test('hard reset checks the exact destination under an ignored directory', async t => {
  const { root, run, read, blocked } = fixture(t, { 'dir/config': 'tracked' })
  run('rm', '-qr', 'dir')
  writeFiles(root, { '.gitignore': 'dir/\n' })
  run('add', '.gitignore')
  run('commit', '-qm', 'ignore directory')
  writeFiles(root, { 'dir/config': 'ignored' })
  await blocked('dir/config')
  assert.equal(read('dir/config'), 'ignored')
})

test('hard reset keeps ignored siblings of an incoming file and allows a tracked file to become a directory', async t => {
  const { root, run, read, reset } = fixture(t, { 'a/b': 'tracked', 'dir/file': 'tracked' })
  run('rm', '-qr', 'a', 'dir')
  writeFiles(root, { a: 'tracked', '.gitignore': 'dir/\n' })
  run('add', '-A')
  run('commit', '-qm', 'replace and ignore')
  writeFiles(root, { 'dir/unrelated': 'ignored' })
  assert.equal((await reset()).status, 200)
  assert.equal(read('a/b'), 'tracked')
  assert.equal(read('dir/file'), 'tracked')
  assert.equal(read('dir/unrelated'), 'ignored')
})

function submoduleFixture(t: TestContext) {
  const { root, run, read, reset, post } = fixture(t, { a: 'base' })
  const child = join(root, 'child')
  repository({ '.gitignore': 'config\n' })(child)
  const base = git(child, ['rev-parse', 'HEAD'])
  run('submodule', 'add', '-q', './child', 'child')
  run('commit', '-qm', 'track child')
  run('switch', '-qc', 'topic')
  writeFiles(child, { config: 'tracked' })
  git(child, ['add', '-f', 'config'])
  git(child, ['commit', '-qm', 'track config'])
  run('add', 'child')
  run('commit', '-qm', 'update child')
  const target = run('rev-parse', 'HEAD')
  run('switch', '-q', 'main')
  git(child, ['switch', '-q', '--detach', base])
  writeFiles(child, { config: 'local' })
  run('config', 'submodule.recurse', 'true')
  return { run, read, reset, post, child, base, target }
}

for (const operation of ['hard reset', 'switch']) {
  test(`${operation} updates the gitlink without resetting the submodule working tree`, async t => {
    const { run, read, reset, post, child, base, target } = submoduleFixture(t)
    const answer = operation === 'hard reset' ? await reset(target) : await post('switchBranch', 'switch', { branch: 'topic' })
    assert.equal(answer.status, 200)
    assert.equal(run('rev-parse', 'HEAD'), target)
    assert.equal(run('rev-parse', ':child'), run('rev-parse', 'topic:child'))
    assert.equal(git(child, ['rev-parse', 'HEAD']), base)
    assert.equal(read('child/config'), 'local')
  })
}

test('switch, checkout and fast-forward protect an ignored file tracked at the destination', async t => {
  const { root, run, read, state, expected, post } = fixture(t, { '.gitignore': 'local.data\n', a: 'base' })
  run('switch', '-qc', 'topic')
  writeFiles(root, { 'local.data': 'tracked' })
  run('add', '-f', 'local.data')
  run('commit', '-qm', 'track')
  const sha = run('rev-parse', 'HEAD')
  run('switch', '-q', 'main')
  run('branch', 'behind')
  run('remote', 'add', 'origin', '.')
  run('update-ref', 'refs/remotes/origin/topic', sha)
  run('branch', '--set-upstream-to=topic', 'main')
  writeFiles(root, { 'local.data': 'ignored work' })
  const original = state()
  const remote = { action: 'checkout-remote', branch: 'origin/topic' }
  const attempts = [
    ['switchBranch', 'switch', { branch: 'topic' }, 'switch-blocked'],
    ['commitOp', 'commit-op', { action: 'checkout', sha }, 'checkout-blocked'],
    ['commitOp', 'commit-op', { action: 'branch', name: 'new', checkout: true, sha }, 'checkout-blocked'],
    ['branchOp', 'branch', { ...remote, local: 'new' }, 'switch-blocked'],
    ['branchOp', 'branch', { ...remote, local: 'main', fastForward: true, localTip: expected().head, localCurrent: true }, 'switch-blocked'],
    ['branchOp', 'branch', { ...remote, local: 'behind', fastForward: true, localTip: expected().head, localCurrent: false }, 'switch-blocked'],
    ['branchOp', 'branch', { ...remote, local: 'topic', fastForward: true, localTip: sha, localCurrent: false }, 'switch-blocked'],
    ['branchOp', 'branch', { action: 'merge', branch: 'topic', expected: expected() }, 'merge-blocked'],
    ['sync', 'sync', { mode: 'pull' }, 'pull-blocked'],
  ] as const
  for (const [handler, path, request, code] of attempts) {
    const answer = await post(handler, path, request)
    assert.equal(answer.status, 409, JSON.stringify(request))
    assert.equal(answer.body.error.code, code, JSON.stringify(request))
    assert.deepEqual(state(), original)
    assert.equal(read('local.data'), 'ignored work')
  }
})

test('a two-parent merge protects ignored files and allows unrelated files in the same directory', async t => {
  const { root, run, read, state, expected, post } = fixture(t, { '.gitignore': 'cache/\n', old: 'base' })
  run('switch', '-qc', 'topic')
  writeFiles(root, { 'cache/config': 'tracked' })
  run('add', '-f', 'cache/config')
  run('commit', '-qm', 'track config')
  run('switch', '-q', 'main')
  run('rm', '-q', 'old')
  run('commit', '-qm', 'delete old on main')
  // The source still tracks old, but the merge result must leave it deleted.
  writeFiles(root, { old: 'local', 'cache/config': 'ignored work' })
  const original = state()
  const request = { action: 'merge', branch: 'topic', expected: expected() }
  const refused = await post('branchOp', 'branch', request)
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error.code, 'merge-blocked')
  assert.equal(refused.body.error.path, 'cache/config')
  assert.deepEqual(state(), original)
  assert.equal(read('cache/config'), 'ignored work')
  renameSync(join(root, 'cache/config'), join(root, 'cache/backup'))
  const merged = await post('branchOp', 'branch', request)
  assert.equal(merged.status, 200)
  assert.equal(merged.body.result, 'merged')
  assert.equal(read('cache/config'), 'tracked')
  assert.equal(read('cache/backup'), 'ignored work')
  assert.equal(read('old'), 'local')
})

test('a commit merge checks the destination after Git redirects additions into a renamed directory', async t => {
  const { root, run, read, state, expected, post } = fixture(t, { '.gitignore': 'current/local.data\n', 'old/a': 'base' })
  run('config', 'merge.directoryRenames', 'true')
  run('switch', '-qc', 'topic')
  writeFiles(root, { 'old/local.data': 'tracked' })
  run('add', 'old/local.data')
  run('commit', '-qm', 'add under old name')
  const sha = run('rev-parse', 'HEAD')
  run('switch', '-q', 'main')
  run('mv', 'old', 'current')
  run('commit', '-qm', 'rename directory')
  writeFiles(root, { 'current/local.data': 'local' })
  const original = state()
  const refused = await post('commitOp', 'commit-op', { action: 'merge', sha, expected: expected() })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error.code, 'merge-blocked')
  assert.equal(refused.body.error.path, 'current/local.data')
  assert.deepEqual(state(), original)
  assert.equal(read('current/local.data'), 'local')
})
