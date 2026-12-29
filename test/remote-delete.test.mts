import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { join } from 'node:path'

import { git, initRepo, postJson } from './.helpers/host-harness.mts'
import { repository, serve } from './.helpers/working-tree.mts'

function fixture(t: TestContext) {
  const { root, routes } = serve(t, repository({ note: 'base' }))
  const bare = join(root, '.git', 'fixture-bare')
  initRepo(bare, { bare: true })
  const run = (...args: string[]) => git(root, args)
  const remoteRef = 'refs/heads/topic'
  const tracking = 'refs/remotes/origin/topic'
  run('remote', 'add', 'origin', bare)
  run('branch', 'topic')
  run('tag', 'topic')
  run('push', '-q', 'origin', `HEAD:${remoteRef}`, 'refs/tags/topic')
  const expectedTip = run('rev-parse', tracking)
  const request = { scopeId: 's', repo: root, action: 'delete-remote', branch: 'origin/topic', remote: 'origin', expectedTip }
  const remove = (fields = {}) => postJson(routes.branchOp, '/api/vcs.branch', { ...request, ...fields })
  const snapshot = () => [run('show-ref'), git(bare, ['show-ref'])]
  return { root, run, bare, tracking, remoteRef, expectedTip, remove, snapshot }
}

for (const state of ['advanced', 'fetched', 'gone']) {
  test(`remote deletion leaves both repositories unchanged when the tip is ${state}`, async t => {
    const { root, run, bare, tracking, remoteRef, expectedTip, remove, snapshot } = fixture(t)
    if (state === 'gone') git(bare, ['update-ref', '-d', remoteRef])
    else {
      run('commit', '--allow-empty', '-qm', 'peer advanced')
      // Fetch from the bare repo so Git does not update root's tracking ref.
      git(bare, ['fetch', '-q', root, `HEAD:${remoteRef}`])
      if (state === 'fetched') run('fetch', '-q', 'origin')
      assert.equal(run('rev-parse', tracking), state === 'fetched' ? run('rev-parse', 'HEAD') : expectedTip)
    }
    const before = snapshot()
    const answer = await remove()
    assert.equal(answer.status, 409)
    assert.equal(answer.body.error.code, 'remote-branch-stale')
    assert.deepEqual(snapshot(), before)
  })
}

test('remote deletion needs a matching remote and complete old tip and only deletes one branch', async t => {
  const { run, bare, expectedTip, remove, snapshot } = fixture(t)
  const before = snapshot()
  for (const fields of [{ remote: undefined }, { expectedTip: undefined }, { expectedTip: expectedTip.slice(0, 8) }]) {
    assert.equal((await remove(fields)).status, 400)
    assert.deepEqual(snapshot(), before)
  }
  assert.equal((await remove({ remote: 'other' })).body.error.code, 'remote-branch-stale')
  assert.deepEqual(snapshot(), before)
  assert.equal((await remove()).status, 200)
  assert.equal(git(bare, ['show-ref']), `${expectedTip} refs/tags/topic`)
  assert.equal(run('rev-parse', 'refs/heads/topic'), expectedTip)
  assert.equal(run('for-each-ref', 'refs/remotes/origin/topic'), '')
})
