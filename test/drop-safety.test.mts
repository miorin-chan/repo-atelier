import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'

import { git, postJson } from './.helpers/host-harness.mts'
import { repository, serve, writeFiles } from './.helpers/working-tree.mts'

/** The resolution exists only in the merge, so replaying just the two sides would lose it. */
function mergedHistory(t: TestContext) {
  const { root, routes } = serve(t, repository({ 'base.txt': 'base\n' }))
  const run = (...args: string[]) => git(root, args)
  const add = (path: string) => {
    writeFiles(root, { [path]: path })
    run('add', path)
    run('commit', '-qm', path)
    return run('rev-parse', 'HEAD')
  }
  const beforeMerge = add('before')
  run('switch', '-qc', 'side')
  const side = add('side')
  run('switch', '-q', 'main')
  const main = add('main')
  run('merge', '--no-ff', '-qm', 'merge', 'side')
  writeFiles(root, { resolution: 'manual merge edit' })
  run('add', 'resolution')
  run('commit', '--amend', '-qm', 'merge with edit')
  const merge = run('rev-parse', 'HEAD')
  const drop = (sha: string) => postJson(routes.commitOp, '/api/vcs.commit-op', {
    scopeId: 's', repo: root, action: 'drop', sha,
    expected: { worktree: root, ref: 'refs/heads/main', head: run('rev-parse', 'HEAD') },
  })
  return { run, add, drop, beforeMerge, merge, main, side }
}

for (const at of ['HEAD', 'HEAD^']) {
  test(`drop refuses to flatten a later merge at ${at} and preserves its manual resolution`, async t => {
    const { run, add, drop, beforeMerge, merge, main, side } = mergedHistory(t)
    const tip = at === 'HEAD' ? merge : add('later')
    const tree = run('rev-parse', 'HEAD^{tree}')
    const result = await drop(beforeMerge)
    assert.equal(result.status, 409)
    assert.equal(result.body.error.code, 'commit-drop-nonlinear')
    assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/main')
    assert.equal(run('rev-parse', 'refs/heads/main'), tip)
    assert.equal(run('rev-parse', 'refs/heads/side'), side)
    assert.equal(run('rev-parse', 'HEAD^{tree}'), tree)
    assert.equal(run('show', '-s', '--format=%H %P', at), `${merge} ${main} ${side}`)
    assert.equal(run('show', 'HEAD:resolution'), 'manual merge edit')
    assert.equal(run('status', '--porcelain'), '')
  })
}

test('drop permits a linear suffix whose base is a merge', async t => {
  const { run, add, drop, merge } = mergedHistory(t)
  const sha = add('unwanted')
  add('keep')
  const result = await drop(sha)
  assert.equal(result.status, 200)
  assert.equal(run('show', '-s', '--format=%P', 'HEAD'), merge)
  assert.equal(run('diff', '--name-status', merge, 'HEAD'), 'A\tkeep')
  assert.equal(run('status', '--porcelain'), '')
})
