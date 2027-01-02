import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { callJson, gitRaw, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

function files(t: TestContext) {
  const { repo, routes, env, jj, field } = jujutsuFixture(t, 'colocated')
  async function get(name: string, params: Record<string, string>) {
    const endpoint = routes.find(r => r.path === '/api/vcs.' + name)!
    return callJson(endpoint.fetch, route(endpoint.path, { scopeId: 'session', repo, view: 'git-readonly', ...params }))
  }
  return { get, repo, jj, field, git: (...args: string[]) => gitRaw(repo, args, env) }
}

test('direct file paths, directory listings and searches respect the visible checkout', { skip: !HAS_JJ }, async t => {
  const { repo, get, git } = files(t)
  writeFileSync(join(repo, '.gitignore'), 'hidden\n')
  for (const path of ['visible', 'hidden']) writeFileSync(join(repo, path), 'sample text\n')
  symlinkSync('.jj', join(repo, 'alias'), 'dir')
  mkdirSync(join(repo, 'nested'))
  git('init', '-q', 'nested')
  writeFileSync(join(repo, 'nested/note'), 'sample text\n')
  const scope = 'worktree'
  const answer = await get('tree', { scope })
  assert.equal(answer.status, 200)
  const paths = answer.body.entries.map((entry: { path: string }) => entry.path)
  assert.ok(paths.includes('visible') && !paths.some((path: string) => ['.git/', '.jj/', 'hidden'].includes(path)))
  for (const path of ['.git/HEAD', '.jj/repo/store/git_target', 'hidden', 'alias/repo/store/git_target', 'nested/note']) {
    const rejected = await get('file', { scope, path })
    assert.equal(rejected.body.error?.code, path.startsWith('.') ? 'bad-request' : 'not-found', path)
  }
  assert.equal((await get('tree', { scope, path: 'alias/' })).body.error?.code, 'not-found')
  assert.equal((await get('tree', { scope, ignored: '1' })).body.error?.code, 'bad-request')
  assert.equal((await get('file', { scope: 'stash', path: 'hidden' })).body.error?.code, 'bad-request')
  assert.equal((await get('diff', { scope: 'unstaged', oldPath: '.jj/file', path: 'visible' })).body.error?.code, 'bad-request')
  assert.deepEqual((await get('content-search', { scope, query: 'sample text' })).body.files.map((row: { path: string }) => row.path), ['visible'])
})

test('file and diff reads check the requested local revision and the reviewed disk version', { skip: !HAS_JJ }, async t => {
  const { repo, get, jj, field } = files(t)
  const path = 'story'
  const put = (text: string) => writeFileSync(join(repo, path), text)
  put('base\n')
  jj('new')
  put('private\n')
  jj('describe', '-m', 'private working copy')
  const rev = field('commit_id')
  const scope = 'commit'
  for (const name of ['file', 'diff', 'tree', 'tree-search', 'content-search']) {
    const fields: Record<string, string> = name.endsWith('search') ? { query: 'private' } : { path: name === 'tree' ? '' : path }
    const result = await get(name, { ...fields, scope, rev })
    assert.equal(result.body.error?.code, 'not-found', name)
  }
  const { body } = await get('status', {})
  const reviewed = { path, fileVersion: body.fileVersions[path], indexVersion: body.indexVersion }
  assert.equal((await get('file', { scope: 'worktree', ...reviewed })).body.text, 'private\n')
  put('new disk text\n')
  for (const [name, scope] of [['diff', 'unstaged'], ['file', 'worktree']]) {
    assert.equal((await get(name, { scope, ...reviewed })).body.error?.code, 'stale-diff')
  }
})
