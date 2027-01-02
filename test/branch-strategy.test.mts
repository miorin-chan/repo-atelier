import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { VcsError } from '../dist/core/errors.js'
import { runGitBranchOp, type GitBranchOpResult, type GitBranchRequest } from '../dist/node/git/branch-ops.js'
import { GitRunner } from '../dist/node/git/runner.js'
import { applyGitTestEnv, createFakeFs, createFakeSubprocess, git, initRepo } from './.helpers/host-harness.mts'

applyGitTestEnv()
process.env.GIT_ALLOW_PROTOCOL = 'file'
process.env.GIT_CONFIG_COUNT = '0'

function fixture(t: TestContext, incoming = 'incoming') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'atelier-branch-strategy-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'repo')
  const bare = join(dir, 'origin.git')
  const linked = join(dir, 'linked')
  initRepo(root)
  initRepo(bare, { bare: true })
  const run = (...args: string[]) => git(root, args)
  const write = (path: string, text: string) => writeFileSync(join(root, path), text)
  const read = (path: string) => readFileSync(join(root, path), 'utf8')
  const oid = (name: string) => run('rev-parse', '--verify', name)
  const add = (path: string, text = path) => {
    write(path, text)
    run('add', '-f', path)
    run('commit', '-qm', text)
    return oid('HEAD')
  }
  const snapshot = () => [run('symbolic-ref', 'HEAD'), run('show-ref'), run('ls-files', '-s'), run('status', '--porcelain', '-uall')]
  const expected = () => ({ worktree: root, ref: run('symbolic-ref', 'HEAD') as `refs/heads/${string}`, head: oid('HEAD') })
  const op = (request: GitBranchRequest, beforeSpawn?: (argv: string[]) => void) => {
    const runner = new GitRunner({
      fs: createFakeFs(), subprocess: createFakeSubprocess({ beforeSpawn: ({ argv }) => beforeSpawn?.(argv) }),
    } as never)
    return runGitBranchOp(runner, root, request, new AbortController().signal)
  }
  run('remote', 'add', 'origin', bare)
  write('.gitignore', 'ignored\n')
  run('add', '.gitignore')
  const start = add('shared', 'base')
  run('switch', '-qc', 'topic')
  const tip = add(incoming, 'topic work')
  run('switch', '-q', 'main')
  run('update-ref', 'refs/remotes/origin/topic', tip)
  const local = { branch: 'topic', expectedTip: tip }
  const remote = { branch: 'origin/topic', expectedTip: tip }
  const receive = { action: 'checkout-remote', ...remote, local: 'receive', fastForward: true, localTip: start, localCurrent: false } as const
  const deletion = { action: 'delete', ...local, base: { ref: 'refs/heads/main', oid: start } } as const
  return { dir, root, bare, linked, run, write, read, oid, add, snapshot, expected, op, start, tip, local, remote, receive, deletion }
}

test('every confirmed branch action checks the exact source before any write or fetch', async t => {
  const { run, snapshot, expected, op, local, remote, start, deletion } = fixture(t)
  const before = snapshot()
  const requests: GitBranchRequest[] = [
    { action: 'rename', ...local, name: 'renamed' }, { ...deletion, force: true }, { action: 'push', ...local },
    { action: 'merge', ...local, expected: expected() }, { action: 'rebase', ...local, expected: expected() },
    { action: 'checkout-remote', ...remote, local: 'new' }, { action: 'merge-remote', ...remote, expected: expected() },
    { action: 'pull-remote', ...remote, expected: expected() },
  ]
  for (const request of requests) {
    await assert.rejects(op({ ...request, expectedTip: start }), { code: 'ref-stale' }, request.action)
  }
  assert.deepEqual(snapshot(), before)
  run('symbolic-ref', 'refs/heads/topic', 'refs/remotes/origin/topic')
  await assert.rejects(op({ action: 'rename', ...local, name: 'renamed' }), { code: 'ref-stale' })
  run('tag', '-a', 'same-target', '-m', 'annotation', 'refs/remotes/origin/topic')
  run('update-ref', 'refs/remotes/origin/topic', 'refs/tags/same-target')
  await assert.rejects(op({ action: 'merge-remote', ...remote, expected: expected() }), { code: 'ref-stale' })
  assert.equal(run('rev-parse', 'HEAD'), start)
})

test('a fast-forward requires the displayed local tip and checkout state, even when already up to date', async t => {
  const { op, run, tip, remote, snapshot, start } = fixture(t)
  const request = { action: 'checkout-remote', ...remote, local: 'topic', fastForward: true } as const
  const before = snapshot()
  for (const incomplete of [{ localTip: tip }, { localCurrent: false }, { localTip: 'abc', localCurrent: false }]) {
    await assert.rejects(op({ ...request, ...incomplete } as GitBranchRequest), { code: 'bad-request' })
  }
  await assert.rejects(op({ ...request, localTip: start, localCurrent: false }), { code: 'ref-stale' })
  await assert.rejects(op({ ...request, localTip: tip, localCurrent: true }), { code: 'ref-stale' })
  await assert.rejects(op({ ...request, local: 'main', localTip: start, localCurrent: false }), { code: 'ref-stale' })
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(await op({ ...request, localTip: tip, localCurrent: false }),
    { branch: remote.branch, local: 'topic', result: 'up-to-date', switched: true })
  assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/topic')
})

test('a vanished fast-forward receiver stays absent until explicitly created', async t => {
  const { op, run, remote, start, snapshot } = fixture(t)
  const request = { action: 'checkout-remote', ...remote, local: 'receive' } as const
  run('branch', 'receive')
  run('branch', '-D', 'receive')
  const before = snapshot()
  await assert.rejects(op({ ...request, fastForward: true, localTip: start, localCurrent: false }), { code: 'ref-stale' })
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(await op({ ...request, fastForward: false }), { branch: remote.branch, local: 'receive' })
  assert.equal(run('config', 'branch.receive.merge'), 'refs/heads/topic')
  await assert.rejects(op(request), { code: 'branch-exists' })
  await assert.rejects(op({ ...request, fastForward: false }), { code: 'branch-exists' })
})

test('checkout and rename refuse names reserved by a dangling symbolic ref or an unborn checkout', async t => {
  const { op, run, remote, local, linked, snapshot } = fixture(t)
  run('symbolic-ref', 'refs/heads/alias', 'refs/heads/victim')
  run('worktree', 'add', '-q', '--detach', linked, 'main')
  git(linked, ['switch', '-q', '--orphan', 'reserved'])
  const before = snapshot()
  for (const [name, code] of [['alias', 'branch-exists'], ['reserved', 'branch-in-use']]) {
    await assert.rejects(op({ action: 'checkout-remote', ...remote, local: name }), { code })
    await assert.rejects(op({ action: 'rename', ...local, name }), { code })
  }
  assert.deepEqual(snapshot(), before)
  assert.equal(run('symbolic-ref', 'refs/heads/alias'), 'refs/heads/victim')
  assert.equal(git(linked, ['symbolic-ref', 'HEAD']), 'refs/heads/reserved')
})

const concurrentChanges = ['the receiver disappears', 'the receiver advances', 'the tracking ref moves', 'the receiver becomes current']
for (const phase of ['ancestry walk', 'ref transaction']) {
  const changes = phase === 'ancestry walk' ? [...concurrentChanges, 'another worktree checks out the receiver'] : concurrentChanges
  for (const change of changes) {
    test(`remote checkout stops if ${change} during the ${phase}`, async t => {
      const { op, run, receive, start, tip, linked, snapshot } = fixture(t)
      run('branch', 'receive')
      let afterChange: ReturnType<typeof snapshot> | undefined
      await assert.rejects(op(receive, argv => {
        const trigger = phase === 'ancestry walk' ? argv.includes('merge-base') : argv.includes('update-ref') || argv.includes('switch')
        if (!trigger || afterChange) return
        if (change === 'the receiver disappears') run('branch', '-D', 'receive')
        if (change === 'the receiver advances') run('update-ref', 'refs/heads/receive', tip, start)
        if (change === 'the tracking ref moves') run('update-ref', 'refs/remotes/origin/topic', start, tip)
        if (change === 'the receiver becomes current') run('switch', '-q', 'receive')
        if (change === 'another worktree checks out the receiver') run('worktree', 'add', '-q', linked, 'receive')
        afterChange = snapshot()
      }), { code: change === 'another worktree checks out the receiver' ? 'branch-in-use' : 'ref-stale' })
      assert.deepEqual(snapshot(), afterChange)
    })
  }
}

test('a blocked fast-forward restores its idle receiver and a retry checks out the actual commit with its upstream intact', async t => {
  const { op, run, receive, start, tip, snapshot, write, read, oid } = fixture(t, 'shared')
  run('branch', 'receive')
  run('tag', 'receive', start)
  run('config', 'branch.receive.remote', 'origin')
  run('config', 'branch.receive.merge', 'refs/heads/stable')
  const before = snapshot()
  await assert.rejects(op(receive, argv => {
    if (argv.includes('switch')) write('shared', 'local change')
  }), { code: 'switch-blocked' })
  assert.equal(read('shared'), 'local change')
  write('shared', 'base')
  assert.deepEqual(snapshot(), before)
  run('replace', tip, start)
  assert.deepEqual(await op(receive), { branch: receive.branch, local: 'receive', result: 'fast-forward', switched: true })
  assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/receive')
  assert.equal(oid('HEAD'), tip)
  assert.equal(oid('refs/tags/receive'), start)
  assert.equal(read('shared'), 'topic work')
  assert.equal(run('config', 'branch.receive.merge'), 'refs/heads/stable')
  assert.equal(run('config', 'branch.receive.remote'), 'origin')
})

test('a failed switch preserves an ignored file and a concurrent advance during rollback', async t => {
  const { op, run, receive, tip, write, read, oid, add } = fixture(t, 'ignored')
  run('branch', 'receive')
  const later = add('extra')
  let switching = false
  await assert.rejects(op(receive, argv => {
    if (argv.includes('switch')) {
      switching = true
      write('ignored', 'personal settings')
    } else if (switching && argv.includes('update-ref')) {
      run('update-ref', 'refs/heads/receive', later, tip)
    }
  }), { code: 'switch-blocked' })
  assert.equal(read('ignored'), 'personal settings')
  assert.equal(oid('refs/heads/receive'), later)
  assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.equal(run('status', '--porcelain'), '')
})

test('a current fast-forward cannot follow an early switch to another branch at the same commit', async t => {
  const { op, run, remote, start, oid } = fixture(t)
  run('branch', 'other')
  const request = { action: 'checkout-remote', ...remote, local: 'main', fastForward: true, localTip: start, localCurrent: true } as const
  await assert.rejects(op(request, argv => {
    if (argv.includes('merge-base')) run('switch', '-q', 'other')
  }), { code: 'ref-stale' })
  assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/other')
  assert.equal(oid('refs/heads/main'), start)
  assert.equal(oid('HEAD'), start)
})

test('a replacement parent cannot authorize a fast-forward of divergent history', async t => {
  const { op, run, remote, add, tip, snapshot, expected } = fixture(t)
  const localTip = add('other')
  run('replace', '--graft', tip, localTip)
  run('merge-base', '--is-ancestor', localTip, tip)
  const before = snapshot()
  await assert.rejects(op({ action: 'checkout-remote', ...remote, local: 'main', fastForward: true, localTip, localCurrent: true }),
    { code: 'branch-not-fast-forward' })
  await assert.rejects(op({ action: 'merge-remote', ...remote, expected: expected(), strategy: 'ff-only' }),
    { code: 'merge-blocked' })
  assert.deepEqual(snapshot(), before)
})

test('squash computes the original merge tree even when a replacement hides our side', async t => {
  const { op, run, local, add, tip, expected, read } = fixture(t)
  run('replace', '--graft', tip, add('other'))
  await op({ action: 'merge', ...local, expected: expected(), strategy: 'squash' })
  assert.equal(run('diff', '--cached', '--name-only'), 'incoming')
  assert.equal(read('other'), 'other')
})

test('a configured squash cannot leave a confirmed fast-forward staged instead of advancing the branch', async t => {
  const { op, run, remote, start, tip, oid } = fixture(t)
  run('config', 'branch.main.mergeOptions', '--squash')
  assert.deepEqual(await op({ action: 'checkout-remote', ...remote, local: 'main', fastForward: true, localTip: start, localCurrent: true }),
    { branch: remote.branch, local: 'main', result: 'fast-forward', switched: false })
  assert.equal(oid('HEAD'), tip)
  assert.equal(run('status', '--porcelain'), '')
})

test('rename leaves another checkout and its branch configuration intact, including during a detached rebase', async t => {
  const { op, run, linked, local, start, tip, add, oid } = fixture(t, 'shared')
  run('config', 'branch.topic.description', 'keep me')
  run('worktree', 'add', '-q', linked, 'topic')
  const request = { action: 'rename', ...local, name: 'renamed' } as const
  await assert.rejects(op(request), { code: 'branch-in-use' })
  assert.equal(git(linked, ['symbolic-ref', 'HEAD']), 'refs/heads/topic')
  assert.deepEqual(await op({ action: 'rename', branch: 'main', expectedTip: start, name: 'trunk' }),
    { from: 'main', branch: 'trunk' })
  add('shared', 'main work')
  assert.throws(() => execFileSync('git', ['rebase', 'trunk'], { cwd: linked, stdio: 'ignore' }))
  await assert.rejects(op(request), { code: 'branch-in-use' })
  assert.equal(oid('refs/heads/topic'), tip)
  assert.equal(run('config', 'branch.topic.description'), 'keep me')
  assert.equal(git(linked, ['status', '--porcelain']), 'UU shared')
})

test('rename blocks a branch checked out here and also forced into another worktree', async t => {
  const { op, run, linked, start } = fixture(t)
  run('worktree', 'add', '-q', '--force', linked, 'main')
  await assert.rejects(op({ action: 'rename', branch: 'main', expectedTip: start, name: 'new-name' }), { code: 'branch-in-use' })
  assert.equal(git(linked, ['symbolic-ref', 'HEAD']), 'refs/heads/main')
  assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/main')
})

test('pull validates the displayed tracking tip before fetching and merges the newly fetched commit', async t => {
  const { run, op, expected, remote, start, tip, oid } = fixture(t)
  run('push', '-q', 'origin', 'refs/heads/topic:refs/heads/topic')
  run('update-ref', 'refs/remotes/origin/topic', start)
  run('config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/shadow/*')
  await assert.rejects(op({ action: 'pull-remote', ...remote, expected: expected() }), { code: 'ref-stale' })
  assert.equal(oid('refs/remotes/origin/topic'), start)
  assert.deepEqual(await op({ action: 'pull-remote', ...remote, expectedTip: start, expected: expected() }),
    { branch: 'origin/topic', current: 'main', result: 'fast-forward', fetched: tip })
  assert.equal(oid('HEAD'), tip)
  assert.equal(run('for-each-ref', 'refs/heads/shadow'), '')
})

test('pull keeps a successful fetch when the receiver switches branches at the same commit', async t => {
  const { run, op, expected, remote, start, tip, oid } = fixture(t)
  run('push', '-q', 'origin', 'topic')
  run('update-ref', 'refs/remotes/origin/topic', start)
  await assert.rejects(op({ action: 'pull-remote', ...remote, expectedTip: start, expected: expected() }, argv => {
    if (argv.includes('fetch')) run('switch', '-qc', 'other')
  }), { code: 'checkout-stale', fields: { fetched: tip, currentRef: 'refs/heads/other', currentHead: start } })
  assert.equal(oid('refs/remotes/origin/topic'), tip)
  assert.equal(oid('main'), start)
  assert.equal(oid('other'), start)
  assert.equal(run('status', '--porcelain'), '')
})

test('pull checks the tracking tip Git actually replaced during the fetch', async t => {
  const { run, op, expected, remote, start, tip, oid } = fixture(t)
  run('push', '-q', 'origin', 'topic')
  await assert.rejects(op({ action: 'pull-remote', ...remote, expected: expected() }, argv => {
    if (argv.includes('fetch')) run('update-ref', 'refs/remotes/origin/topic', start)
  }), { code: 'ref-stale', fields: { fetched: tip } })
  assert.equal(oid('HEAD'), start)
  assert.equal(oid('refs/remotes/origin/topic'), tip)
})

test('pull never merges a replacement tracking tip, even on a no-op fetch', async t => {
  const { run, op, expected, remote, start, tip, oid } = fixture(t)
  run('push', '-q', 'origin', 'topic')
  let fetching = false
  await assert.rejects(op({ action: 'pull-remote', ...remote, expected: expected() }, argv => {
    if (fetching) run('update-ref', 'refs/remotes/origin/topic', start)
    fetching = argv.includes('fetch')
  }), { code: 'ref-stale', fields: { fetched: tip } })
  assert.equal(oid('HEAD'), start)
  assert.equal(oid('refs/remotes/origin/topic'), start)
})

const mergeResult = (res: GitBranchOpResult) => ('result' in res ? res.result : undefined)

test('a failed fetch has no partial merge outcome and leaves the checkout untouched', async t => {
  const { op, expected, remote, snapshot } = fixture(t)
  const before = snapshot()
  await assert.rejects(op({ action: 'pull-remote', ...remote, expected: expected() }),
    error => error instanceof VcsError && error.code === 'remote-failed'
      && (!error.fields || !('fetched' in error.fields) || error.fields.fetched === undefined))
  assert.deepEqual(snapshot(), before)
})

test('a push uses the confirmed commit even if a different branch is named after its object ID', async t => {
  const { run, op, bare, local, start, tip } = fixture(t)
  run('branch', '--set-upstream-to=origin/topic', 'topic')
  run('branch', tip, start)
  assert.deepEqual(await op({ action: 'push', ...local }), { branch: 'topic', upstream: 'origin/topic', pushed: true })
  assert.equal(git(bare, ['show-ref']), `${tip} refs/heads/topic`)
})

test('a changed or removed push upstream blocks both remote queries and writes at an unchanged tip', async t => {
  const { dir, run, op, bare, local, oid, tip } = fixture(t)
  const fork = join(dir, 'fork.git')
  initRepo(fork, { bare: true })
  run('remote', 'add', 'fork', fork)
  run('branch', '--set-upstream-to=origin/topic', 'topic')
  const request = { action: 'push', ...local, expectedUpstream: 'origin/topic' } as const
  const remoteCommands: string[][] = []
  const refused = async () => {
    await assert.rejects(op(request, argv => {
      if (argv.includes('ls-remote') || argv.includes('push')) remoteCommands.push(argv)
    }), { code: 'ref-stale' })
    assert.deepEqual(remoteCommands, [])
    assert.equal(oid('refs/heads/topic'), tip)
    for (const repo of [bare, fork]) assert.equal(git(repo, ['for-each-ref']), '')
  }
  run('config', 'branch.topic.remote', 'fork')
  await refused()
  run('config', 'branch.topic.remote', 'origin')
  run('config', 'branch.topic.merge', 'refs/heads/other')
  await refused()
  run('config', '--unset', 'branch.topic.merge')
  await refused()
  run('config', 'branch.topic.merge', 'refs/heads/topic')
  assert.deepEqual(await op(request), { branch: 'topic', upstream: 'origin/topic', pushed: true })
  assert.equal(git(bare, ['show-ref']), `${tip} refs/heads/topic`)
  assert.equal(git(fork, ['for-each-ref']), '')
})

function overlappingRemotes(t: TestContext) {
  const { dir, run, op, bare, local, tip } = fixture(t)
  const fork = join(dir, 'fork.git')
  initRepo(fork, { bare: true })
  run('remote', 'rename', 'origin', 'team')
  // Recent Git refuses to create overlapping names via remote add, but still reads existing configurations.
  const addFork = () => {
    run('config', 'remote.team/fork.url', fork)
    run('config', 'remote.team/fork.fetch', '+refs/heads/*:refs/remotes/team/fork/*')
  }
  const request = { action: 'push', ...local, expectedUpstream: 'team/fork/x' } as const
  return { run, op, bare, fork, addFork, request, tip }
}

test('a confirmed push rejects both splits of an ambiguous upstream before querying either remote', async t => {
  const { run, op, bare, fork, addFork, request, tip } = overlappingRemotes(t)
  addFork()
  for (const [remote, branch] of [['team', 'fork/x'], ['team/fork', 'x']]) {
    run('config', 'branch.topic.remote', remote)
    run('config', 'branch.topic.merge', `refs/heads/${branch}`)
    const commands: string[][] = []
    await assert.rejects(op(request, argv => {
      if (argv.includes('ls-remote') || argv.includes('push')) commands.push(argv)
    }), { code: 'remote-unsafe' })
    assert.deepEqual(commands, [])
    for (const repo of [bare, fork]) assert.equal(git(repo, ['for-each-ref']), '')
  }
  run('config', 'branch.topic.remote', 'team')
  run('config', 'branch.topic.merge', 'refs/heads/forked/x')
  const upstream = 'team/forked/x'
  assert.deepEqual(await op({ ...request, expectedUpstream: upstream }), { branch: 'topic', upstream, pushed: true })
  assert.equal(git(bare, ['show-ref']), `${tip} refs/heads/forked/x`)
  assert.equal(git(fork, ['for-each-ref']), '')
})

test('a matching remote added during the upstream query prevents the confirmed push', async t => {
  const { run, op, bare, fork, addFork, request } = overlappingRemotes(t)
  run('config', 'branch.topic.remote', 'team')
  run('config', 'branch.topic.merge', 'refs/heads/fork/x')
  const pushes: string[][] = []
  await assert.rejects(op(request, argv => {
    if (argv.includes('ls-remote') && argv.includes('--symref')) addFork()
    if (argv.includes('push')) pushes.push(argv)
  }), { code: 'remote-unsafe' })
  assert.deepEqual(pushes, [])
  assert.equal(run('remote', 'get-url', 'team/fork'), fork)
  for (const repo of [bare, fork]) assert.equal(git(repo, ['for-each-ref']), '')
})

test('a matching lease cannot authorize deletion through a remote symbolic branch', async t => {
  const { run, op, bare, remote, snapshot } = fixture(t)
  run('push', '-q', 'origin', 'refs/heads/topic:refs/heads/side')
  git(bare, ['symbolic-ref', 'refs/heads/topic', 'refs/heads/side'])
  const refs = () => git(bare, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)'])
  const before = [snapshot(), refs()]
  await assert.rejects(op({ action: 'delete-remote', ...remote, remote: 'origin' }), { code: 'remote-unsafe' })
  assert.deepEqual([snapshot(), refs()], before)
})

for (const action of ['push', 'delete-remote'] as const) {
  test(`${action} refuses a source changed during the remote query`, async t => {
    const { run, op, bare, local, remote, start, tip, oid } = fixture(t)
    run('push', '-q', 'origin', 'refs/heads/topic:refs/heads/topic')
    run('branch', '--set-upstream-to=origin/topic', 'topic')
    const request = action === 'push' ? { action, ...local } : { action, ...remote, remote: 'origin' }
    const source = action === 'push' ? 'refs/heads/topic' : 'refs/remotes/origin/topic'
    await assert.rejects(op(request, argv => {
      if (argv.includes('ls-remote') && argv.includes('--symref')) run('update-ref', source, start, tip)
    }), { code: action === 'push' ? 'ref-stale' : 'remote-branch-stale' })
    assert.equal(oid(source), start)
    assert.equal(git(bare, ['show-ref']), `${tip} refs/heads/topic`)
  })
}

test('delete compares against the chosen mainline even when topic was pushed, then removes only its config', async t => {
  const { run, op, snapshot, deletion, tip, oid } = fixture(t)
  run('branch', '--set-upstream-to=origin/topic', 'topic')
  run('config', 'branch.topic.description', 'private note')
  run('config', 'branch.main.description', 'keep me')
  run('tag', 'topic', tip)
  const before = snapshot()
  await assert.rejects(op(deletion), { code: 'branch-unmerged' })
  assert.deepEqual(snapshot(), before)
  assert.equal(run('config', 'branch.topic.remote'), 'origin')
  assert.deepEqual(await op({ ...deletion, force: true }), { branch: 'topic' })
  assert.equal(run('for-each-ref', '--format=%(refname)', 'refs/heads/topic'), '')
  assert.doesNotMatch(run('config', '--local', '--list'), /^branch\.topic\./mu)
  assert.equal(run('config', 'branch.main.description'), 'keep me')
  assert.equal(oid('refs/tags/topic'), tip)
  assert.equal(oid('refs/remotes/origin/topic'), tip)
})

test('delete accepts a remote mainline and rejects missing, self, tag or stale bases even with force', async t => {
  const { run, op, snapshot, deletion, tip, start } = fixture(t)
  run('tag', 'mainline', tip)
  run('update-ref', 'refs/remotes/origin/main', tip)
  run('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  const before = snapshot()
  const base = { ref: 'refs/remotes/origin/main', oid: tip }
  for (const invalid of [undefined, { ref: 'refs/heads/topic', oid: tip }, { ref: 'refs/tags/mainline', oid: tip }]) {
    await assert.rejects(op({ ...deletion, base: invalid!, force: true }), { code: 'bad-request' })
  }
  for (const stale of [{ ...base, oid: start }, { ...base, ref: 'refs/remotes/origin/HEAD' }, { ...base, ref: 'refs/heads/gone' }]) {
    await assert.rejects(op({ ...deletion, base: stale, force: true }), { code: 'ref-stale' })
  }
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(await op({ ...deletion, base }), { branch: 'topic' })
})

for (const moved of ['refs/heads/topic', 'refs/remotes/origin/topic']) {
  test(`delete verifies both refs atomically when ${moved} moves just before the transaction`, async t => {
    const { run, op, deletion, tip, start, oid } = fixture(t)
    run('config', 'branch.topic.description', 'keep me')
    const base = { ref: 'refs/remotes/origin/topic', oid: tip }
    await assert.rejects(op({ ...deletion, base }, argv => {
      if (argv.includes('update-ref')) run('update-ref', moved, start, tip)
    }), { code: 'ref-stale' })
    assert.equal(oid(moved), start)
    assert.equal(oid('refs/heads/topic'), moved === base.ref ? tip : start)
    assert.equal(run('config', 'branch.topic.description'), 'keep me')
  })
}

test('force cannot delete a branch in another worktree, including during a detached rebase', async t => {
  const { run, op, deletion, tip, oid, add, linked } = fixture(t, 'shared')
  const base = { ref: 'refs/heads/main', oid: add('shared', 'main work') }
  run('worktree', 'add', '-q', linked, 'topic')
  const request = { ...deletion, base, force: true }
  await assert.rejects(op(request), { code: 'branch-in-use' })
  assert.throws(() => execFileSync('git', ['rebase', 'main'], { cwd: linked, stdio: 'ignore' }))
  assert.equal(git(linked, ['rev-parse', 'REBASE_HEAD']), tip)
  await assert.rejects(op(request), { code: 'branch-in-use' })
  assert.equal(oid('refs/heads/topic'), tip)
  assert.equal(git(linked, ['status', '--porcelain']), 'UU shared')
})

test('delete rechecks worktree occupancy after the ancestry walk, even if the tip is unchanged', async t => {
  const { run, op, deletion, tip, linked, oid } = fixture(t)
  const base = { ref: 'refs/remotes/origin/topic', oid: tip }
  await assert.rejects(op({ ...deletion, base }, argv => {
    if (argv.includes('merge-base')) run('worktree', 'add', '-q', linked, 'topic')
  }), { code: 'branch-in-use' })
  assert.equal(oid('refs/heads/topic'), tip)
  assert.equal(git(linked, ['symbolic-ref', 'HEAD']), 'refs/heads/topic')
})

test('default honors merge.ff and explicit no-ff overrides it even on a fast-forwardable branch', async t => {
  const { run, op, expected, start, tip, local } = fixture(t)
  run('config', 'merge.ff', 'only')
  run('config', 'branch.main.mergeOptions', '--squash')
  assert.deepEqual(await op({ action: 'merge', ...local, expected: expected(), strategy: 'no-ff' }),
    { branch: 'topic', current: 'main', result: 'merged' })
  assert.equal(run('show', '-s', '--format=%P', 'HEAD'), `${start} ${tip}`)
  run('switch', '-qc', 'other', start)
  run('config', 'merge.ff', 'false')
  assert.deepEqual(await op({ action: 'merge', ...local, expected: expected(), strategy: 'default' }),
    { branch: 'topic', current: 'other', result: 'merged' })
  assert.equal(run('show', '-s', '--format=%P', 'HEAD'), `${start} ${tip}`)
})

test('pausing keeps both parents even when fast-forward is possible and never starts a second merge', async t => {
  const { run, op, expected, local, start, tip, oid, root, snapshot } = fixture(t)
  run('config', 'merge.ff', 'only')
  run('config', 'branch.main.mergeOptions', '--squash')
  const merge = () => op({ action: 'merge', ...local, expected: expected(), strategy: 'no-ff-pause' })
  assert.deepEqual(await merge(), { branch: 'topic', current: 'main', result: 'merge-pending' })
  assert.equal(oid('HEAD'), start)
  assert.equal(oid('MERGE_HEAD'), tip)
  assert.equal(run('diff', '--cached', '--name-only'), 'incoming')
  const pending = snapshot()
  await assert.rejects(merge(), { code: 'merge-blocked' })
  assert.deepEqual(snapshot(), pending)
  run('commit', '-qm', 'reviewed')
  assert.equal(run('show', '-s', '--format=%P', 'HEAD'), `${start} ${tip}`)
  assert.deepEqual(await merge(), { branch: 'topic', current: 'main', result: 'up-to-date' })
  assert.ok(!existsSync(join(root, '.git', 'MERGE_HEAD')))
})

for (const during of ['ls-files', 'merge']) {
  test(`a user merge started at ${during} survives a refused panel merge`, async t => {
    const { run, op, expected, local, start, oid, add } = fixture(t)
    run('switch', '-qc', 'other')
    const other = add('other')
    run('switch', '-q', 'main')
    let started = false
    await assert.rejects(op({ action: 'merge', ...local, expected: expected(), strategy: 'no-ff-pause' }, argv => {
      if (during === 'ls-files' && argv.includes('merge')) assert.fail('the new operation must block the merge before launch')
      if (!started && argv.includes(during)) {
        started = true
        run('merge', '--no-ff', '--no-commit', 'other')
      }
    }), { code: 'merge-blocked' })
    assert.equal(oid('HEAD'), start)
    assert.equal(oid('MERGE_HEAD'), other)
    assert.equal(run('diff', '--cached', '--name-only'), 'other')
  })
}

test('default reports a merge awaiting a configured manual commit without advancing HEAD', async t => {
  const { run, op, expected, local, start, tip, oid } = fixture(t)
  run('config', 'branch.main.mergeOptions', '--no-ff --no-commit')
  const result = await op({ action: 'merge', ...local, expected: expected(), strategy: 'default' })
  assert.equal(oid('HEAD'), start)
  assert.equal(oid('MERGE_HEAD'), tip)
  assert.equal(run('diff', '--cached', '--name-only'), 'incoming')
  assert.deepEqual(result, { branch: 'topic', current: 'main', result: 'merge-pending' })
})

test('ff-only overrides configured merge commits for remote branches and refuses divergent histories', async t => {
  const { run, op, expected, remote, tip, oid, snapshot, add, start } = fixture(t)
  run('config', 'merge.ff', 'false')
  const request = { action: 'merge-remote', ...remote, strategy: 'ff-only' } as const
  assert.deepEqual(await op({ ...request, expected: expected() }), { branch: 'origin/topic', current: 'main', result: 'fast-forward' })
  assert.equal(oid('HEAD'), tip)
  run('switch', '-qc', 'other', start)
  add('other')
  const before = snapshot()
  await assert.rejects(op({ ...request, expected: expected() }), { code: 'merge-blocked' })
  assert.deepEqual(snapshot(), before)
})

for (const [option, path] of [['--strategy=ours', 'incoming'], ['-Xours', 'shared']] as const) {
  test(`configured squash honors ${option} on diverged branches`, async t => {
    const { run, op, expected, local, add, snapshot } = fixture(t, path)
    add('shared', 'local work')
    run('config', 'branch.main.mergeOptions', `--squash ${option}`)
    const before = snapshot()
    assert.equal(mergeResult(await op({ action: 'merge', ...local, expected: expected() })), 'up-to-date')
    assert.deepEqual(snapshot(), before)
  })
}

test('configured -Xours keeps nonconflicting additions and applies only the resulting paths', async t => {
  const { run, op, expected, local, add, write, read, oid } = fixture(t, 'shared')
  run('switch', '-q', 'topic')
  const expectedTip = add('incoming')
  run('switch', '-q', 'main')
  const head = add('shared', 'local work')
  run('config', 'branch.main.mergeOptions', '"--squash" -X ours')
  write('ignored', 'private')
  assert.equal(mergeResult(await op({ action: 'merge', ...local, expectedTip, expected: expected() })), 'squashed')
  assert.equal(oid('HEAD'), head)
  assert.equal(run('status', '--porcelain'), 'A  incoming')
  assert.equal(read('shared'), 'local work')
  assert.equal(read('ignored'), 'private')
})

test('default squash honors the fast-forward policy without constraining an explicit squash', async t => {
  const { run, op, expected, local, add, snapshot } = fixture(t)
  add('local')
  run('config', 'merge.ff', 'only')
  run('config', 'branch.main.mergeOptions', '--squash')
  const before = snapshot()
  const request = { action: 'merge', ...local, expected: expected() } as const
  await assert.rejects(op(request), { code: 'merge-blocked', fields: { mergeReason: 'ff-only' } })
  assert.deepEqual(snapshot(), before)
  run('config', 'branch.main.mergeOptions', '--squash --ff')
  assert.equal(mergeResult(await op(request)), 'squashed')
  assert.equal(run('diff', '--cached', '--name-only'), 'incoming')
})

test('configured squash succeeds without ambient git identity when useConfigOnly is set', async t => {
  const { run, op, expected, local, add } = fixture(t)
  add('local')
  run('config', 'user.useConfigOnly', 'true')
  run('config', '--unset', 'user.name')
  run('config', '--unset', 'user.email')
  run('config', 'branch.main.mergeOptions', '--squash')
  assert.equal(mergeResult(await op({ action: 'merge', ...local, expected: expected() })), 'squashed')
  assert.equal(run('diff', '--cached', '--name-only'), 'incoming')
})

test('squash refuses settings that require a signed source or an immediate commit before staging', async t => {
  const { run, op, expected, local, snapshot } = fixture(t)
  const request = { action: 'merge', ...local, expected: expected() } as const
  const before = snapshot()
  for (const option of ['--verify-signatures', '--commit']) {
    run('config', 'branch.main.mergeOptions', `--squash ${option}`)
    await assert.rejects(op(request), { code: 'merge-blocked' })
    assert.deepEqual(snapshot(), before)
  }
  run('config', 'branch.main.mergeOptions', '--squash')
  run('config', 'merge.verifySignatures', 'true')
  await assert.rejects(op({ ...request, strategy: 'squash' }), { code: 'merge-blocked', fields: { mergeReason: 'verify-signatures' } })
  assert.deepEqual(snapshot(), before)
})

test('squash distinguishes an empty verification setting from a valueless switch', async t => {
  const { run, op, expected, local, read, write, snapshot } = fixture(t)
  const request = { action: 'merge', ...local, expected: expected(), strategy: 'squash' } as const
  write('.git/config', `${read('.git/config')}\n[merge]\n\tverifySignatures\n`)
  const before = snapshot()
  await assert.rejects(op(request), { code: 'merge-blocked', fields: { mergeReason: 'verify-signatures' } })
  assert.deepEqual(snapshot(), before)
  run('config', 'merge.verifySignatures', '')
  assert.equal(mergeResult(await op(request)), 'squashed')
  assert.equal(run('diff', '--cached', '--name-only'), 'incoming')
})

test('an unrelated ignored file does not turn ff-only divergence into a merge conflict', async t => {
  const { op, expected, local, add, write, read, snapshot } = fixture(t, 'shared')
  add('shared', 'local work')
  write('ignored', 'private')
  const before = snapshot()
  const calls: string[][] = []
  await assert.rejects(op({ action: 'merge', ...local, expected: expected(), strategy: 'ff-only' }, argv => calls.push(argv)),
    { code: 'merge-blocked', fields: { mergeReason: 'ff-only' } })
  assert.ok(!calls.some(argv => argv.includes('merge-tree')))
  assert.deepEqual(snapshot(), before)
  assert.equal(read('ignored'), 'private')
})

test('a clean remote squash stages only the merged tree and keeps the receiving branch and ignored files', async t => {
  const { run, op, expected, remote, add, write, read, oid, root } = fixture(t)
  const head = add('local')
  write('ignored', 'local secrets')
  run('config', 'merge.ff', 'only')
  let previews = 0
  const result = await op({ action: 'merge-remote', ...remote, expected: expected(), strategy: 'squash' }, argv => {
    if (argv.includes('merge-tree')) previews++
  })
  assert.equal(previews, 1, 'the ignored-file check must use the same tree as the squash')
  assert.deepEqual(result, { branch: 'origin/topic', current: 'main', result: 'squashed' })
  assert.equal(oid('HEAD'), head)
  assert.equal(run('status', '--porcelain'), 'A  incoming')
  assert.equal(run('show', ':incoming'), 'topic work')
  assert.equal(read('local'), 'local')
  assert.equal(read('ignored'), 'local secrets')
  assert.equal(existsSync(join(root, '.git', 'MERGE_HEAD')), false)
  run('commit', '-qm', 'record squash')
  assert.equal(run('show', '-s', '--format=%P', 'HEAD'), head)
  const before = oid('HEAD')
  assert.deepEqual(await op({ action: 'merge-remote', ...remote, expected: expected(), strategy: 'squash' }),
    { branch: 'origin/topic', current: 'main', result: 'up-to-date' })
  assert.equal(oid('HEAD'), before)
  assert.equal(run('status', '--porcelain'), '')
})

for (const kind of ['unstaged', 'staged', 'untracked', 'ignored obstruction']) {
  test(`squash refuses ${kind} work without discarding files or index entries`, async t => {
    const { run, op, expected, local, write, read, snapshot } = fixture(t, kind === 'ignored obstruction' ? 'ignored' : 'incoming')
    run('config', 'status.showUntrackedFiles', 'no')
    const path = kind === 'ignored obstruction' ? 'ignored' : kind === 'untracked' ? 'new' : 'shared'
    write(path, 'keep me')
    if (kind === 'staged') run('add', path)
    const before = snapshot()
    await assert.rejects(op({ action: 'merge', ...local, expected: expected(), strategy: 'squash' }), { code: 'merge-blocked' })
    assert.deepEqual(snapshot(), before)
    assert.equal(read(path), 'keep me')
  })
}

for (const strategy of ['squash', 'default'] as const) {
  const mode = strategy === 'squash' ? 'explicit' : 'configured'
  test(`a conflict during ${mode} squash leaves no index stages, conflict markers or partial additions`, async t => {
    const { run, op, expected, local, add, read, snapshot, root } = fixture(t, 'shared')
    run('switch', '-q', 'topic')
    const expectedTip = add('incoming')
    run('switch', '-q', 'main')
    add('shared', 'main work')
    if (strategy === 'default') run('config', 'branch.main.mergeOptions', '--squash')
    const before = snapshot()
    await assert.rejects(op({ action: 'merge', ...local, expectedTip, expected: expected(), strategy }),
      { code: 'merge-blocked', fields: { mergeReason: 'conflict' } })
    assert.deepEqual(snapshot(), before)
    assert.equal(read('shared'), 'main work')
    assert.equal(existsSync(join(root, 'incoming')), false)
  })
}

test('squash preserves an unrelated change staged while Git computes the merge tree', async t => {
  const { run, op, expected, local, write, root } = fixture(t)
  await assert.rejects(op({ action: 'merge', ...local, expected: expected(), strategy: 'squash' }, argv => {
    if (argv.includes('merge-tree')) {
      write('shared', 'new edit')
      run('add', 'shared')
    }
  }), { code: 'merge-blocked' })
  assert.equal(run('show', ':shared'), 'new edit')
  assert.equal(existsSync(join(root, 'incoming')), false)
})

test('squash rechecks the selected ref after computing the tree and before writing the index', async t => {
  const { run, op, expected, local, tip, start, oid, root } = fixture(t)
  await assert.rejects(op({ action: 'merge', ...local, expected: expected(), strategy: 'squash' }, argv => {
    if (argv.includes('merge-tree')) run('update-ref', 'refs/heads/topic', start, tip)
  }), { code: 'ref-stale' })
  assert.equal(oid('HEAD'), start)
  assert.equal(run('status', '--porcelain'), '')
  assert.equal(existsSync(join(root, 'incoming')), false)
})

test('rebase uses the exact branch commit despite a same-name tag and leaves other branches in place', async t => {
  const { run, op, expected, local, add, tip, start, oid } = fixture(t)
  run('tag', 'topic', start)
  const saved = add('first')
  run('branch', 'saved')
  add('second')
  run('config', 'rebase.updateRefs', 'true')
  assert.deepEqual(await op({ action: 'rebase', ...local, expected: expected() }), { branch: 'topic', current: 'main' })
  assert.equal(oid('HEAD~2'), tip)
  assert.equal(oid('refs/heads/saved'), saved)
  assert.equal(oid('refs/tags/topic'), start)
  assert.equal(oid('refs/heads/topic'), tip)
  assert.equal(run('config', '--get', 'rebase.updateRefs'), 'true')
})
