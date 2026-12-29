import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { join } from 'node:path'

import { git, postJson } from './.helpers/host-harness.mts'
import { repository, serve, writeFiles } from './.helpers/working-tree.mts'

function setup(t: TestContext) {
  const { root, routes } = serve(t, repository({ 'base.txt': 'base\n' }))
  const run = (...args: string[]) => git(root, args)
  const add = (name: string) => {
    writeFiles(root, { [name]: name })
    run('add', name)
    run('commit', '-qm', name)
    return run('rev-parse', 'HEAD')
  }
  const expected = () => ({ worktree: root, ref: run('symbolic-ref', 'HEAD'), head: run('rev-parse', 'HEAD') })
  const body = { scopeId: 's', repo: root }
  const commit = (request: object) => postJson(routes.commitOp, '/api/vcs.commit-op', { ...body, ...request })
  const branch = (request: object) => postJson(routes.branchOp, '/api/vcs.branch', { ...body, ...request })
  const snapshot = () => [run('symbolic-ref', 'HEAD'), run('show-ref'), run('ls-files', '-s'), run('status', '--porcelain')]
  return { root, run, add, expected, commit, branch, snapshot }
}

test('a reset prepared on topic cannot move main even when their tips match', async t => {
  const { run, add, expected, commit, snapshot } = setup(t)
  const sha = run('rev-parse', 'HEAD')
  const tip = add('top')
  run('switch', '-qc', 'topic')
  const request = { action: 'reset', sha, mode: 'soft', expected: expected() }
  run('switch', '-q', 'main')
  const before = snapshot()
  const result = await commit(request)
  assert.equal(result.status, 409)
  assert.equal(result.body.error.code, 'checkout-stale')
  assert.equal(result.body.error.currentRef, 'refs/heads/main')
  assert.equal(result.body.error.currentHead, tip)
  assert.deepEqual(snapshot(), before)
  run('switch', '-q', 'topic')
  assert.equal((await commit(request)).status, 200)
  assert.equal(run('rev-parse', 'topic'), sha)
  assert.equal(run('rev-parse', 'main'), tip)
})

test('a history write requires the displayed worktree, full ref, old tip and full destination', async t => {
  const { root, run, add, expected, commit, snapshot } = setup(t)
  const sha = run('rev-parse', 'HEAD')
  add('next')
  const shown = expected()
  add('later')
  const fresh = expected()
  const before = snapshot()
  const reset = { action: 'reset', sha, mode: 'hard' }
  for (const stale of [shown, { ...fresh, worktree: join(root, 'other') }]) {
    const result = await commit({ ...reset, expected: stale })
    assert.equal(result.status, 409)
    assert.equal(result.body.error.code, 'checkout-stale')
    assert.deepEqual(snapshot(), before)
  }
  for (const request of [reset, { ...reset, expected: { ...fresh, ref: 'main' } },
    { ...reset, expected: { ...fresh, head: fresh.head.slice(0, 8) } }, { ...reset, expected: fresh, sha: sha.slice(0, 8) }]) {
    const result = await commit(request)
    assert.equal(result.status, 400)
    assert.equal(result.body.error.code, 'bad-request')
    assert.deepEqual(snapshot(), before)
  }
})

test('a changed receiver blocks both branch and commit operations before integration', async t => {
  const { run, add, expected, branch, commit, snapshot } = setup(t)
  const shown = expected()
  run('switch', '-qc', 'source')
  const sha = add('incoming')
  run('switch', '-qc', 'other', 'main')
  const before = snapshot()
  for (const action of ['rebase', 'merge']) {
    const result = await branch({ action, branch: 'source', expected: shown })
    assert.equal(result.body.error?.code, 'checkout-stale')
    assert.deepEqual(snapshot(), before)
  }
  for (const action of ['cherry-pick', 'revert', 'merge', 'rebase', 'drop']) {
    const result = await commit({ action, sha, expected: shown })
    assert.equal(result.body.error?.code, 'checkout-stale')
    assert.deepEqual(snapshot(), before)
  }
})
