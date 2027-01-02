import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { git, initRepo, postJson } from './.helpers/host-harness.mts'
import { repository, serve, writeFiles } from './.helpers/working-tree.mts'

test('a maintenance release starts at the selected tag and publishes only the chosen branch and new annotation', async t => {
  const { root, routes, get } = serve(t, repository({ 'version.txt': '1.2.0\n' }))
  const run = (...args: string[]) => git(root, args)
  const scope = { scopeId: 's', repo: root }
  const released = run('rev-parse', 'HEAD')
  run('tag', '-a', 'v1.2.0', '-m', 'release')
  run('tag', '-a', 'v1.2.0-rc', '-m', 'candidate')
  run('commit', '--allow-empty', '-qm', 'development')
  const main = run('rev-parse', 'HEAD')
  const bare = (name: string) => join(root, '.git', `${name}.git`)
  for (const remote of ['origin', 'fork']) {
    initRepo(bare(remote), { bare: true })
    run('remote', 'add', remote, bare(remote))
  }
  run('config', 'push.followTags', 'true')
  writeFiles(root, { 'draft.txt': 'staged\n' })
  run('add', 'draft.txt')
  const index = run('write-tree')
  const tags = await get('refs', { kind: 'tag', search: 'v1.2.0' })
  assert.deepEqual(tags.body.entries.map((entry: { name: string }) => entry.name), ['v1.2.0', 'v1.2.0-rc'])
  const { ref, oid, sha } = tags.body.entries[0]
  assert.equal(sha, released)
  assert.notEqual(oid, sha)
  const worktree = join(root, 'maintenance')
  const branch = 'fix/1.2'
  const created = await postJson(routes.worktreeOp, '/api/vcs.worktree', {
    ...scope, action: 'create', mode: 'new', path: 'maintenance', name: branch, revision: sha, source: { ref, oid },
  })
  assert.deepEqual(created, { status: 200, body: { path: worktree } })
  assert.equal(git(worktree, ['rev-parse', 'HEAD']), released)
  writeFiles(worktree, { 'version.txt': '1.2.1\n' })
  git(worktree, ['commit', '-am', 'patch'])
  const tip = git(worktree, ['rev-parse', 'HEAD'])
  const local = (await get('refs', { kind: 'branch', name: branch })).body.entries[0]
  assert.equal(local.oid, tip)
  assert.equal(local.checkout, worktree)
  const published = await postJson(routes.branchOp, '/api/vcs.branch', {
    ...scope, action: 'push-to', branch, remote: 'fork', destination: branch,
    setUpstream: false, expectedUpstream: null, expectedTip: local.oid,
  })
  assert.deepEqual(published, { status: 200, body: { branch, pushed: true, upstream: null } })
  const refs = (name: string) => git(bare(name), ['for-each-ref', '--format=%(refname) %(objectname)'])
  assert.equal(refs('fork'), `refs/heads/${branch} ${tip}`)
  const tag = 'v1.2.1'
  const annotation = await postJson(routes.commitOp, '/api/vcs.commit-op', {
    ...scope, action: 'tag', name: tag, tagType: 'annotated', message: 'Patch\n\nFix #12', sha: tip,
    source: { ref: local.ref, oid: local.oid },
  })
  assert.equal(annotation.status, 200, JSON.stringify(annotation.body))
  assert.notEqual(annotation.body.oid, tip)
  const sent = await postJson(routes.tagOp, '/api/vcs.tag', {
    ...scope, action: 'push', tag, remote: 'fork', expectedTip: annotation.body.oid,
  })
  assert.deepEqual(sent, { status: 200, body: { tag, remote: 'fork', pushed: true } })
  assert.equal(refs('origin'), '')
  assert.equal(refs('fork'), `refs/heads/${branch} ${tip}\nrefs/tags/${tag} ${annotation.body.oid}`)
  const checked = await postJson(routes.remoteTags, '/api/vcs.remote-tags', { ...scope, remote: 'fork' })
  assert.deepEqual(checked.body, { remote: 'fork', tags: [{ name: tag, oid: annotation.body.oid }] })
  assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.equal(run('rev-parse', 'HEAD'), main)
  assert.equal(run('rev-parse', ref), oid)
  assert.equal(run('write-tree'), index)
  assert.equal(run('for-each-ref', '--format=%(upstream)', local.ref), '')
})

test('a replacement annotation invalidates worktree, branch, checkout and tag sources even at the same commit', async t => {
  const { root, routes, get } = serve(t, repository({ a: 'base' }))
  const run = (...args: string[]) => git(root, args)
  run('tag', '-a', 'v1', '-m', 'first')
  const { ref, oid, sha } = (await get('refs', { kind: 'tag', name: 'v1' })).body.entries[0]
  const base = { scopeId: 's', repo: root, source: { ref, oid } }
  run('tag', '-fa', 'v1', '-m', 'replacement')
  const before = run('show-ref')
  const tree = await postJson(routes.worktreeOp, '/api/vcs.worktree', {
    ...base, action: 'create', path: 'stale', mode: 'detach', revision: sha,
  })
  assert.equal(tree.body.error.code, 'ref-stale')
  assert.equal(existsSync(join(root, 'stale')), false)
  for (const action of ['branch', 'checkout', 'tag']) {
    const result = await postJson(routes.commitOp, '/api/vcs.commit-op', { ...base, action, name: 'wrong', sha })
    assert.equal(result.status, 409, JSON.stringify(result.body))
    assert.equal(result.body.error.code, 'ref-stale')
  }
  const secret = await postJson(routes.commitOp, '/api/vcs.commit-op', {
    ...base, action: 'tag', tagType: 'signed', name: 'wrong', sha, key: 'unaccepted',
  })
  assert.equal(secret.body.error.code, 'bad-request')
  assert.equal(run('show-ref'), before)
  assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/main')
})

for (const destination of ['branch', 'worktree']) {
  test(`creating a ${destination} from a tag cannot follow a dangling branch alias or claim another tree's unborn branch`, async t => {
    const { root, routes, get } = serve(t, repository({ a: 'base' }))
    const run = (...args: string[]) => git(root, args)
    run('tag', 'v1')
    const { ref, oid, sha } = (await get('refs', { kind: 'tag', name: 'v1' })).body.entries[0]
    const scope = { scopeId: 's', repo: root, source: { ref, oid } }
    run('symbolic-ref', 'refs/heads/alias', 'refs/heads/unintended')
    run('worktree', 'add', '-q', '--detach', 'other', 'HEAD')
    git(join(root, 'other'), ['switch', '-q', '--orphan', 'reserved'])
    const before = run('for-each-ref', '--format=%(refname) %(objectname)')
    for (const [name, code] of [['alias', 'branch-exists'], ['reserved', 'branch-in-use']]) {
      const result = destination === 'branch'
        ? await postJson(routes.commitOp, '/api/vcs.commit-op', { ...scope, action: 'branch', name, sha, checkout: true })
        : await postJson(routes.worktreeOp, '/api/vcs.worktree', { ...scope, action: 'create', name, mode: 'new', path: 'new', revision: sha })
      assert.equal(result.body.error?.code, code, JSON.stringify(result.body))
      assert.equal(run('for-each-ref', '--format=%(refname) %(objectname)'), before)
      assert.equal(run('symbolic-ref', 'refs/heads/alias'), 'refs/heads/unintended')
      assert.equal(existsSync(join(root, 'new')), false)
      assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/main')
    }
  })
}
