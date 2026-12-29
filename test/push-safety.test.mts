import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { callJson, git, initRepo, postJson, route } from './.helpers/host-harness.mts'
import { repository, serve } from './.helpers/working-tree.mts'

/** Only local bare destinations, removed with the fixture even after a failed push. */
function fixture(t: TestContext, remotes = ['origin']) {
  const { root, routes } = serve(t, repository({ 'base.txt': 'base\n' }))
  const run = (...args: string[]) => git(root, args)
  const bare = (name: string) => join(root, '.git', `fixture-${name}`)
  for (const name of remotes) {
    initRepo(bare(name), { bare: true })
    run('remote', 'add', name, bare(name))
  }
  const refs = (name = 'origin') => git(bare(name), ['for-each-ref', '--format=%(refname) %(objectname)'])
  const request = { scopeId: 's', repo: root }
  const sync = (mode: 'push' | 'sync', publish?: object) => postJson(routes.sync, '/api/vcs.sync', { ...request, mode, publish })
  const preview = () => callJson(routes.remotes, route('/api/vcs.remotes', { ...request, publish: '1' }))
  return { run, routes, refs, request, sync, preview }
}

test('tag push sends only the selected tag even when push.followTags is enabled', async t => {
  const { run, routes, refs, request } = fixture(t)
  run('config', 'push.followTags', 'true')
  run('tag', '-a', 'companion', '-m', 'local')
  run('tag', '-a', 'chosen', '-m', 'chosen')
  run('tag', 'lightweight')
  const push = (tag: string) => postJson(routes.tagOp, '/api/vcs.tag', {
    ...request, action: 'push', tag, remote: 'origin', expectedTip: run('rev-parse', `refs/tags/${tag}`),
  })
  assert.equal((await push('chosen')).status, 200)
  const chosen = `refs/tags/chosen ${run('rev-parse', 'refs/tags/chosen')}`
  assert.equal(refs(), chosen)
  assert.equal((await push('lightweight')).status, 200)
  assert.equal(refs(), `${chosen}\nrefs/tags/lightweight ${run('rev-parse', 'HEAD')}`)
})

test('publish, branch push and sync leave reachable local tags private', async t => {
  const { run, routes, refs, request, sync } = fixture(t)
  run('config', 'push.followTags', 'true')
  run('tag', '-a', 'extra', '-m', 'local')
  run('tag', 'lightweight')
  const main = () => `refs/heads/main ${run('rev-parse', 'HEAD')}`
  assert.equal((await sync('push', { branch: 'main', remote: 'origin' })).status, 200)
  assert.equal(refs(), main())
  run('commit', '--allow-empty', '-qm', 'branch push')
  run('tag', '-a', 'companion', '-m', 'local')
  const pushed = await postJson(routes.branchOp, '/api/vcs.branch', { ...request, action: 'push', branch: 'main' })
  assert.equal(pushed.status, 200)
  assert.equal(refs(), main())
  run('commit', '--allow-empty', '-qm', 'sync')
  assert.equal((await sync('sync')).status, 200)
  assert.equal(refs(), main())
})

test('first push prefers branch.pushRemote and sets its upstream, then follows the established upstream', async t => {
  const { run, refs, sync, preview } = fixture(t, ['origin', 'fork'])
  run('config', 'remote.pushDefault', 'origin')
  run('config', 'branch.main.pushRemote', 'fork')
  const target = await preview()
  assert.equal(target.status, 200)
  assert.deepEqual(target.body, { branch: 'main', remote: 'fork' })
  const published = await sync('push', target.body)
  assert.equal(published.status, 200)
  assert.equal(refs('origin'), '')
  assert.equal(refs('fork'), `refs/heads/main ${run('rev-parse', 'HEAD')}`)
  assert.equal(published.body.upstream, 'fork/main')
  assert.equal(run('config', '--get', 'branch.main.remote'), 'fork')
  assert.equal(run('config', '--get', 'branch.main.merge'), 'refs/heads/main')

  run('config', 'branch.main.pushRemote', 'origin')
  run('commit', '--allow-empty', '-qm', 'ahead')
  assert.equal((await sync('push')).status, 200)
  assert.equal(refs('origin'), '')
  assert.equal(refs('fork'), `refs/heads/main ${run('rev-parse', 'HEAD')}`)
})

test('a tag with the branch name cannot change the publish ref or its config key', async t => {
  const { run, refs, sync } = fixture(t, ['origin', 'fork'])
  run('tag', 'main')
  run('config', 'branch.main.pushRemote', 'fork')
  run('config', 'branch.heads/main.pushRemote', 'origin')
  assert.equal((await sync('push', { branch: 'main', remote: 'fork' })).status, 200)
  assert.equal(refs('origin'), '')
  assert.equal(refs('fork'), `refs/heads/main ${run('rev-parse', 'HEAD')}`)
})

test('a first push refuses missing, malformed or outdated confirmation without sending any ref', async t => {
  const { run, refs, sync, preview } = fixture(t, ['origin', 'fork'])
  run('config', 'remote.pushDefault', 'origin')
  const { body: target } = await preview()
  assert.deepEqual(target, { branch: 'main', remote: 'origin' })
  assert.equal((await sync('push')).body.error.code, 'publish-stale')
  assert.equal((await sync('push', { remote: 'origin' })).status, 400)
  assert.equal((await sync('sync', target)).status, 400)
  run('config', 'branch.main.pushRemote', 'fork')
  assert.equal((await sync('push', target)).body.error.code, 'publish-stale')
  run('switch', '-qc', 'other')
  assert.equal((await sync('push', target)).body.error.code, 'publish-stale')
  run('switch', '-q', 'main')
  run('config', 'branch.main.remote', 'origin')
  run('config', 'branch.main.merge', 'refs/heads/main')
  assert.equal((await preview()).body.error.code, 'publish-stale')
  assert.equal((await sync('push', target)).body.error.code, 'publish-stale')
  assert.equal(refs('origin'), '')
  assert.equal(refs('fork'), '')
})

test('an invalid publish destination cannot fall back to a default or the only remote', async t => {
  const { run, refs, sync } = fixture(t)
  run('config', 'checkout.defaultRemote', 'origin')
  run('config', 'remote.pushDefault', 'origin')
  for (const [key, value] of [
    ['branch.main.pushRemote', 'missing'], ['branch.main.pushRemote', ''], ['branch.main.pushRemote', ' origin '],
    ['remote.pushDefault', 'missing'], ['checkout.defaultRemote', 'missing'],
  ]) {
    run('config', key, value)
    const answer = await sync('push')
    assert.equal(answer.status, 409, `${key}=${value}`)
    assert.equal(answer.body.error.code, 'remote-missing')
    assert.equal(refs(), '')
    assert.equal(run('for-each-ref', '--format=%(upstream)', 'refs/heads/main'), '')
    run('config', '--unset', key)
  }
})
