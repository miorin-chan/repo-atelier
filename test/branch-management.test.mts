import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import type { BranchManagementRequest } from '../src/core/refs.ts'
import { runGitBranchManagement } from '../dist/node/git/branch-management.js'
import { GitRunner } from '../dist/node/git/runner.js'
import { createFakeFs, createFakeSubprocess, git, GIT_TEST_ENV, initRepo } from './.helpers/host-harness.mts'

/** Two local bare remotes, a topic at the first commit, and a newer main checkout. */
function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'atelier-branch-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { ...process.env, ...GIT_TEST_ENV, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '0' }
  const root = join(dir, 'repo')
  const bare = (name: string) => join(dir, `${name}.git`)
  const run = (...args: string[]) => git(root, args, env)
  const onBare = (name: string, ...args: string[]) => git(bare(name), args, env)
  const remoteRefs = (name = 'fork') => onBare(name, 'for-each-ref', '--format=%(refname) %(objectname)')
  const upstream = (branch = 'topic') => run('for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`)
  const state = () => ({
    head: run('symbolic-ref', 'HEAD'), index: run('ls-files', '--stage'), files: run('status', '--porcelain'),
    note: readFileSync(join(root, 'note'), 'utf8'),
  })
  initRepo(root, { env })
  for (const name of ['origin', 'fork']) {
    initRepo(bare(name), { bare: true, env })
    run('remote', 'add', name, bare(name))
  }
  writeFileSync(join(root, 'note'), 'base')
  run('add', 'note')
  run('commit', '-qm', 'base')
  const base = run('rev-parse', 'HEAD')
  run('branch', 'topic')
  writeFileSync(join(root, 'incoming'), 'upstream')
  run('add', 'incoming')
  run('commit', '-qm', 'next')
  const tip = run('rev-parse', 'HEAD')
  run('update-ref', 'refs/remotes/origin/main', tip)
  const dirty = () => {
    writeFileSync(join(root, 'note'), 'staged')
    run('add', 'note')
    writeFileSync(join(root, 'note'), 'unstaged')
  }
  const signal = new AbortController().signal
  const invoke = (request: BranchManagementRequest, before?: (argv: string[]) => void) => {
    const subprocess = createFakeSubprocess({ env, beforeSpawn: spec => before?.(spec.argv) })
    return runGitBranchManagement(new GitRunner({ fs: createFakeFs(), subprocess } as never), root, request, signal)
  }
  const push = {
    action: 'push-to', branch: 'topic', expectedTip: base, remote: 'fork', destination: 'fix/one',
    setUpstream: false, expectedUpstream: null,
  } as const
  const create = { action: 'create-local', branch: 'origin/main', expectedTip: tip, local: 'new', track: false, checkout: false } as const
  const advance = { action: 'fast-forward', branch: 'origin/main', expectedTip: tip, local: 'topic', localTip: base } as const
  return { root, dir, run, invoke, bare, onBare, remoteRefs, upstream, state, dirty, base, tip, push, create, advance }
}

test('push-to sends the confirmed commit alone, without checking out or changing the original upstream', async t => {
  const { run, invoke, push, state, dirty, upstream, base, remoteRefs } = fixture(t)
  run('branch', '-u', 'origin/main', 'topic')
  run('config', 'push.followTags', 'true')
  run('config', 'push.autoSetupRemote', 'true')
  run('config', 'push.recurseSubmodules', 'only')
  run('config', 'remote.fork.push', '+refs/heads/*:refs/heads/*')
  run('config', 'branch.topic.pushRemote', 'origin')
  run('tag', '-a', 'private', '-m', 'local', base)
  run('tag', 'topic', 'main')
  run('branch', base, 'main')
  dirty()
  const before = state()
  const request = { ...push, expectedUpstream: 'origin/main' }
  const checked: string[] = []
  const result = await invoke(request, argv => {
    if (argv.includes('check-ref-format')) checked.push(argv.at(-1)!)
  })
  assert.deepEqual(result, { branch: 'topic', pushed: true, upstream: 'origin/main' })
  assert.equal(checked.length, 2)
  assert.ok(checked.includes('refs/heads/fix/one'))
  assert.ok(checked.some(ref => ref.startsWith('refs/remotes/fork/')))
  assert.equal(remoteRefs(), `refs/heads/fix/one ${base}`)
  assert.equal(remoteRefs('origin'), '')
  assert.equal(upstream(), 'refs/remotes/origin/main')
  assert.deepEqual(state(), before)

  assert.deepEqual(await invoke({ ...request, setUpstream: true }), { branch: 'topic', pushed: false, upstream: 'fork/fix/one' })
  assert.equal(upstream(), 'refs/remotes/fork/fix/one')
  assert.equal(run('config', 'branch.topic.pushRemote'), 'origin')
})

test('first publication to a slash-named remote can opt into tracking a different branch name', async t => {
  const { run, invoke, push, upstream, base, remoteRefs } = fixture(t)
  run('remote', 'rename', 'fork', 'team/fork')
  run('config', 'push.autoSetupRemote', 'true')
  const request = { ...push, remote: 'team/fork' }
  await invoke(request)
  assert.equal(upstream(), '')
  await invoke({ ...request, destination: 'release', setUpstream: true })
  assert.equal(upstream(), 'refs/remotes/team/fork/release')
  assert.equal(run('config', 'branch.topic.remote'), 'team/fork')
  assert.equal(run('config', 'branch.topic.merge'), 'refs/heads/release')
  assert.equal(remoteRefs(), `refs/heads/fix/one ${base}\nrefs/heads/release ${base}`)
})

test('a refused or stale push changes neither the selected remote nor the local upstream', async t => {
  const { run, invoke, push, upstream, tip, remoteRefs } = fixture(t)
  run('push', '-q', 'fork', 'refs/heads/main:refs/heads/fix/one')
  const before = run('show-ref')
  const request = { ...push, setUpstream: true }
  await assert.rejects(invoke(request), { code: 'remote-failed' })
  await assert.rejects(invoke({ ...request, expectedTip: tip }), { code: 'ref-stale' })
  await assert.rejects(invoke({ ...request, expectedUpstream: 'origin/main' }), { code: 'ref-stale' })
  await assert.rejects(invoke({ ...request, remote: 'missing' }), { code: 'remote-missing' })
  for (const destination of ['HEAD', 'refs/heads/other', 'topic:extra', '@{-1}', '-f']) {
    await assert.rejects(invoke({ ...request, destination }), { code: 'branch-invalid' })
  }
  assert.equal(upstream(), '')
  assert.equal(run('show-ref'), before)
  assert.equal(remoteRefs(), `refs/heads/fix/one ${tip}`)
  assert.equal(remoteRefs('origin'), '')
})

test('a config lock after publication reports upstream-failed and leaves a separate local retry', async t => {
  const { root, run, invoke, push, upstream, base, remoteRefs } = fixture(t)
  run('branch', '-u', 'origin/main', 'topic')
  const lock = join(root, '.git', 'config.lock')
  writeFileSync(lock, 'held')
  assert.deepEqual(await invoke({ ...push, expectedUpstream: 'origin/main', setUpstream: true }), {
    branch: 'topic', pushed: true, result: 'upstream-failed',
  })
  assert.equal(remoteRefs(), `refs/heads/fix/one ${base}`)
  assert.equal(upstream(), 'refs/remotes/origin/main')
  rmSync(lock)
  await invoke({ action: 'set-upstream', branch: 'topic', expectedTip: base, expectedUpstream: 'origin/main', upstream: 'fork/fix/one' })
  assert.equal(upstream(), 'refs/remotes/fork/fix/one')
})

test('a concurrent local tracking choice during push wins over the old confirmation', async t => {
  const { run, invoke, push, upstream, base, remoteRefs } = fixture(t)
  const answer = await invoke({ ...push, setUpstream: true }, argv => {
    if (argv.includes('push')) run('branch', '-u', 'origin/main', 'topic')
  })
  assert.equal(answer.result, 'upstream-failed')
  assert.equal(remoteRefs(), `refs/heads/fix/one ${base}`)
  assert.equal(upstream(), 'refs/remotes/origin/main')
})

test('a destination or source changed during the remote query stops the push before the write', async t => {
  const { run, invoke, push, bare, remoteRefs, tip } = fixture(t)
  await assert.rejects(invoke(push, argv => {
    if (argv.includes('--symref')) run('config', 'remote.fork.pushurl', bare('origin'))
  }), { code: 'remote-unsafe' })
  run('config', '--unset', 'remote.fork.pushurl')
  await assert.rejects(invoke(push, argv => {
    if (argv.includes('--symref')) run('update-ref', 'refs/heads/topic', tip)
  }), { code: 'ref-stale' })
  assert.equal(remoteRefs('origin'), '')
  assert.equal(remoteRefs(), '')
  assert.equal(run('rev-parse', 'refs/heads/topic'), tip)
})

test('setting and clearing a gone upstream checks the old name and never requires a fetch', async t => {
  const { run, invoke, upstream, base, state, remoteRefs } = fixture(t)
  run('config', 'branch.topic.remote', 'fork')
  run('config', 'branch.topic.merge', 'refs/heads/gone')
  run('tag', 'fork/gone')
  run('tag', 'origin/main')
  run('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  const request = { action: 'set-upstream', branch: 'topic', expectedTip: base, expectedUpstream: 'fork/gone', upstream: 'origin/main' } as const
  const before = state()
  await assert.rejects(invoke({ ...request, expectedUpstream: null }), { code: 'ref-stale' })
  await assert.rejects(invoke({ ...request, upstream: 'origin/HEAD' }), { code: 'remote-branch-missing' })
  await assert.rejects(invoke({ ...request, upstream: 'origin/absent' }), { code: 'remote-branch-missing' })
  assert.equal(upstream(), 'refs/remotes/fork/gone')
  assert.deepEqual(await invoke(request), { branch: 'topic', upstream: 'origin/main' })
  assert.equal(upstream(), 'refs/remotes/origin/main')
  run('update-ref', '-d', 'refs/remotes/origin/main')
  assert.deepEqual(await invoke({ ...request, upstream: null, expectedUpstream: 'origin/main' }), { branch: 'topic', upstream: null })
  assert.equal(upstream(), '')
  assert.deepEqual(state(), before)
  assert.equal(remoteRefs('origin'), '')
  assert.equal(remoteRefs(), '')
})

test('a fetch alias cannot turn a confirmed upstream name into a different remote branch', async t => {
  const { run, invoke, base, create, upstream } = fixture(t)
  run('config', 'remote.origin.fetch', '+refs/heads/other:refs/remotes/origin/main')
  run('config', '--add', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main')
  const refs = run('show-ref')
  await assert.rejects(invoke({
    action: 'set-upstream', branch: 'topic', expectedTip: base, expectedUpstream: null, upstream: 'origin/main',
  }), { code: 'upstream-failed' })
  assert.equal(upstream(), '')
  await assert.rejects(invoke({ ...create, track: true }), { code: 'upstream-failed' })
  assert.equal(run('show-ref'), refs)
})

test('mirror and multiple effective push URLs fail before any push, but one explicit push URL is valid', async t => {
  const { run, invoke, push, bare, base, remoteRefs } = fixture(t)
  const reject = async () => {
    await assert.rejects(invoke(push, argv => assert.ok(!argv.includes('push'))), { code: 'remote-unsafe' })
    assert.equal(remoteRefs(), '')
    assert.equal(remoteRefs('origin'), '')
  }
  run('config', 'remote.fork.mirror', 'yes')
  await reject()
  run('config', 'remote.fork.mirror', 'false')
  run('config', '--add', 'remote.fork.url', bare('origin'))
  await reject()
  run('config', '--add', 'remote.fork.pushurl', bare('origin'))
  run('config', '--add', 'remote.fork.pushurl', bare('fork'))
  await reject()
  run('config', '--replace-all', 'remote.fork.pushurl', bare('origin'))
  await invoke(push)
  assert.equal(remoteRefs(), '')
  assert.equal(remoteRefs('origin'), `refs/heads/fix/one ${base}`)
})

test('a matching fetch mapping or symbolic tracking ref cannot redirect a push into another local ref', async t => {
  const { run, invoke, push, remoteRefs } = fixture(t)
  const before = run('show-ref')
  for (const spec of ['+refs/heads/*:refs/heads/*', '+refs/heads/fix/*:refs/remotes/origin/*', 'refs/heads/fix/one:refs/tags/private']) {
    run('config', 'remote.fork.fetch', spec)
    await assert.rejects(invoke(push), { code: 'remote-unsafe' })
  }
  assert.equal(run('show-ref'), before)
  run('config', 'remote.fork.fetch', '+refs/heads/*:refs/remotes/fork/*')
  run('symbolic-ref', 'refs/remotes/fork/fix/one', 'refs/heads/main')
  const refs = run('show-ref')
  await assert.rejects(invoke(push), { code: 'remote-unsafe' })
  assert.equal(run('show-ref'), refs)
  assert.equal(remoteRefs(), '')
})

test('the separate push URL is checked for remote symbolic branches without passing the URL on argv', async t => {
  const { run, invoke, push, bare, onBare, tip, remoteRefs } = fixture(t)
  run('push', '-q', 'origin', 'refs/heads/topic:refs/heads/real')
  onBare('origin', 'symbolic-ref', 'refs/heads/fix/one', 'refs/heads/real')
  run('config', 'protocol.version', '0')
  run('config', 'remote.fork.pushurl', bare('origin'))
  const refs = remoteRefs('origin')
  const config = run('config', '--local', '--list')
  await assert.rejects(invoke({ ...push, branch: 'main', expectedTip: tip }, argv => {
    assert.ok(!argv.join(' ').includes(bare('origin')))
  }), { code: 'remote-unsafe' })
  assert.equal(remoteRefs('origin'), refs)
  assert.equal(remoteRefs(), '')
  assert.equal(run('config', '--local', '--list'), config)
})

test('fast-forward updates an idle branch only, preserving its previous upstream, index and files', async t => {
  const { run, invoke, advance, dirty, state, tip, upstream } = fixture(t)
  run('config', 'branch.topic.remote', 'fork')
  run('config', 'branch.topic.merge', 'refs/heads/previous')
  dirty()
  const before = state()
  assert.deepEqual(await invoke(advance), { branch: 'topic', result: 'fast-forward' })
  assert.equal(run('rev-parse', 'refs/heads/topic'), tip)
  assert.equal(upstream(), 'refs/remotes/fork/previous')
  assert.deepEqual(await invoke({ ...advance, localTip: tip }), { branch: 'topic', result: 'up-to-date' })
  assert.deepEqual(state(), before)
})

test('fast-forward rejects stale, diverged and checked-out branches including linked worktrees', async t => {
  const { dir, run, invoke, advance, tip, base, state } = fixture(t)
  run('switch', '-qc', 'diverged', base)
  run('commit', '-qm', 'other', '--allow-empty')
  const other = run('rev-parse', 'HEAD')
  run('switch', '-q', 'main')
  run('worktree', 'add', '-q', '-b', 'busy', join(dir, 'linked'), base)
  const before = state()
  const refs = run('show-ref')
  await assert.rejects(invoke({ ...advance, localTip: tip }), { code: 'ref-stale' })
  await assert.rejects(invoke({ ...advance, expectedTip: base }), { code: 'ref-stale' })
  await assert.rejects(invoke({ ...advance, local: 'diverged', localTip: other }), { code: 'branch-not-fast-forward' })
  await assert.rejects(invoke({ ...advance, local: 'main', localTip: tip }), { code: 'branch-in-use' })
  await assert.rejects(invoke({ ...advance, local: 'busy' }), { code: 'branch-in-use' })
  assert.deepEqual(state(), before)
  assert.equal(run('show-ref'), refs)
})

test('checking out the branch during ancestry comparison prevents a ref-only fast-forward', async t => {
  const { run, invoke, advance, base } = fixture(t)
  await assert.rejects(invoke(advance, argv => {
    if (argv.includes('--is-ancestor')) run('switch', '-q', 'topic')
  }), { code: 'branch-in-use' })
  assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/topic')
  assert.equal(run('rev-parse', 'HEAD'), base)
  assert.equal(run('status', '--porcelain'), '')
})

test('a competing write to either confirmed ref aborts the ref transaction without a second update', async t => {
  const { run, invoke, advance, create, base, tip } = fixture(t)
  const competingWrite = (ref: string, value: string) => (argv: string[]) => {
    if (argv.includes('update-ref') && argv.includes('--stdin')) run('update-ref', ref, value)
  }
  const tracking = 'refs/remotes/origin/main'
  await assert.rejects(invoke(advance, competingWrite(tracking, base)), { code: 'ref-stale' })
  assert.equal(run('rev-parse', 'refs/heads/topic'), base)
  run('update-ref', tracking, tip)
  await assert.rejects(invoke(create, competingWrite('refs/heads/new', base)), { code: 'ref-stale' })
  assert.equal(run('rev-parse', 'refs/heads/new'), base)
  run('commit', '--allow-empty', '-qm', 'competing update')
  const newer = run('rev-parse', 'HEAD')
  await assert.rejects(invoke(advance, competingWrite('refs/heads/topic', newer)), { code: 'ref-stale' })
  assert.equal(run('rev-parse', 'refs/heads/topic'), newer)
})

test('creation and checkout honor tracking independently even with branch.autoSetupMerge enabled', async t => {
  const { run, invoke, create, tip, base, state, upstream } = fixture(t)
  run('config', 'branch.autoSetupMerge', 'always')
  const before = state()
  await assert.rejects(invoke({ ...create, local: 'topic' }), { code: 'branch-exists' })
  await assert.rejects(invoke({ ...create, expectedTip: base }), { code: 'ref-stale' })
  await assert.rejects(invoke({ ...create, local: 'bad..name' }), { code: 'branch-invalid' })
  assert.equal(run('rev-parse', 'refs/heads/topic'), base)
  for (const checkout of [false, true]) {
    for (const track of [true, false]) {
      const local = `create-${checkout}-${track}`
      run('tag', local, base)
      assert.deepEqual(await invoke({ ...create, local, track, checkout }), {
        branch: local, upstream: track ? 'origin/main' : null, switched: checkout,
      })
      assert.equal(run('rev-parse', `refs/heads/${local}`), tip)
      assert.equal(upstream(local), track ? 'refs/remotes/origin/main' : '')
      if (checkout) assert.equal(run('symbolic-ref', 'HEAD'), `refs/heads/${local}`)
      else assert.deepEqual(state(), before)
    }
  }
})

test('creation rejects a name held by an unborn checkout, a dangling symbolic ref or existing tracking config', async t => {
  const { run, invoke, create } = fixture(t)
  run('symbolic-ref', 'refs/heads/dangling', 'refs/heads/missing')
  run('config', 'branch.reserved.remote', 'fork')
  run('switch', '-q', '--orphan', 'new')
  const refs = run('show-ref')
  await assert.rejects(invoke(create), { code: 'branch-in-use' })
  await assert.rejects(invoke({ ...create, local: 'dangling' }), { code: 'branch-exists' })
  await assert.rejects(invoke({ ...create, local: 'reserved', track: true }), { code: 'branch-exists' })
  assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/new')
  assert.equal(run('symbolic-ref', 'refs/heads/dangling'), 'refs/heads/missing')
  assert.equal(run('config', 'branch.reserved.remote'), 'fork')
  assert.equal(run('show-ref'), refs)
})

test('blocked checkout preserves the ignored file and leaves no new branch or tracking configuration', async t => {
  const { root, run, invoke, create, state } = fixture(t)
  run('switch', '-q', 'topic')
  writeFileSync(join(root, '.gitignore'), 'incoming\n')
  writeFileSync(join(root, 'incoming'), 'local only')
  const before = state()
  const refs = run('show-ref')
  const config = run('config', '--local', '--list')
  await assert.rejects(invoke({ ...create, checkout: true, track: true }), { code: 'switch-blocked' })
  assert.equal(readFileSync(join(root, 'incoming'), 'utf8'), 'local only')
  assert.equal(run('show-ref'), refs)
  assert.equal(run('config', '--local', '--list'), config)
  assert.deepEqual(state(), before)
})
