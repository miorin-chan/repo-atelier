import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { createAtelierRoutes } from '../dist/node/index.js'
import { callJson, createFakeFs, createFakeSubprocess, GIT_TEST_ENV, initRepo, postJson, route } from './.helpers/host-harness.mts'
import type { FakeSubprocessOptions } from './.helpers/host-harness.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

const path = '/api/vcs.change'

function fixture(t: TestContext, vcs: 'jujutsu' | 'git' = 'jujutsu', beforeSpawn?: FakeSubprocessOptions['beforeSpawn']) {
  const tmp = realpathSync(tmpdir())
  const home = mkdtempSync(join(tmp, 'atelier-change-'))
  const repo = join(home, 'source')
  const lifetime = new AbortController()
  t.after(() => {
    lifetime.abort()
    assert.equal(realpathSync(home), home)
    assert.equal(dirname(home), tmp)
    assert.match(basename(home), /^atelier-change-[\w-]{6}$/u)
    rmSync(home, { recursive: true })
  })
  const env = {
    ...process.env, ...GIT_TEST_ENV, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '0',
    HOME: home, XDG_CONFIG_HOME: home, JJ_CONFIG: join(home, 'jj.toml'), JJ_USER: 'Test User', JJ_EMAIL: 'test@example.com',
  }
  const run = (cwd: string, ...args: string[]) => execFileSync('jj', args, {
    cwd, env, timeout: 30_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  const jj = (...args: string[]) => run(repo, ...args)
  const read = (...args: string[]) => jj('--ignore-working-copy', '--at-op=@', ...args)
  const field = (template: string, rev = '@') => read('log', '-G', '-r', rev, '-T', template)
  const op = () => read('op', 'log', '-G', '-n', '1', '-T', 'id')
  const add = (name: string, rev: string) => jj('workspace', 'add', '--name', name, '-r', rev, join(home, name))
  mkdirSync(repo)
  if (vcs === 'git') initRepo(repo, { env })
  else jj('git', 'init', '--no-colocate')
  const routes = createAtelierRoutes({
    fs: createFakeFs(), subprocess: createFakeSubprocess({ env, beforeSpawn }),
    scopes: {
      get: (id: string) => id === 'legacy' ? { cwd: repo }
        : id === 'parent' ? { cwd: home, kind: 'session' } : { cwd: repo, kind: id },
      directories: () => [repo],
    },
  } as never, { signal: lifetime.signal })
  const change = routes.find(entry => entry.path === path)
  const query = (head: string) => ({ scopeId: 'session', repo, selected: repo, head })
  const impact = (params: Record<string, string | string[]>) => {
    assert.ok(change?.methods.includes('GET'), `GET ${path} is registered`)
    return callJson(change.fetch, route(path, params))
  }
  const request = (head = field('commit_id')) => ({ ...query(head), selected: [repo], workspace: 'default', action: 'new' })
  const post = (body: object) => {
    assert.ok(change?.methods.includes('POST'), `POST ${path} is registered`)
    return postJson(change.fetch, path, body)
  }
  return { home, repo, env, run, jj, read, field, op, add, query, impact, request, post }
}

test('change impact reads an empty @ without snapshotting unrecorded files or moving the operation head', { skip: !HAS_JJ }, async t => {
  const { repo, field, op, query, impact } = fixture(t)
  const head = field('commit_id')
  const changeId = field('change_id')
  const before = op()
  writeFileSync(join(repo, 'pending'), 'untouched\n')
  const { status, body } = await impact(query(head))
  assert.equal(status, 200)
  assert.deepEqual(body, { workspace: 'default', head, changeId, conflict: false, immutable: false, affectedWorkspaces: [] })
  assert.equal(field('empty'), 'true')
  assert.equal(field('commit_id'), head)
  assert.equal(op(), before)
  assert.equal(readFileSync(join(repo, 'pending'), 'utf8'), 'untouched\n')
})

test('change impact includes unselected descendant and shared workspaces but not a sibling', { skip: !HAS_JJ }, async t => {
  const { home, jj, add, run, field, op, query, impact } = fixture(t)
  jj('describe', '-m', 'common ancestor')
  const head = field('commit_id')
  add('review', '@')
  run(join(home, 'review'), 'new', '-m', 'second generation')
  add('sibling', '@-')
  add('shared', '@-')
  run(join(home, 'shared'), 'edit', 'default@')
  const before = op()
  const { status, body } = await impact(query(head))
  assert.equal(status, 200)
  assert.deepEqual(body.affectedWorkspaces.toSorted(), ['review', 'shared'])
  assert.equal(op(), before)
})

test('change impact reports a newly protected @ without creating a replacement', { skip: !HAS_JJ }, async t => {
  const { env, field, op, query, impact } = fixture(t)
  const head = field('commit_id')
  const before = op()
  writeFileSync(env.JJ_CONFIG, '[revset-aliases]\n"immutable_heads()" = "@"\n')
  const { status, body } = await impact(query(head))
  assert.equal(status, 200)
  assert.equal(body.immutable, true)
  assert.equal(field('commit_id'), head)
  assert.equal(op(), before)
})

test('change impact rejects malformed selections, previews, non-session scopes and stale commits before any snapshot', { skip: !HAS_JJ }, async t => {
  const { home, repo, jj, add, field, op, query, impact } = fixture(t)
  const old = field('commit_id')
  jj('new', '-m', 'current')
  add('review', '@-')
  const review = join(home, 'review')
  const params = query(field('commit_id'))
  const before = op()
  writeFileSync(join(repo, 'pending'), 'not recorded\n')
  const cases: [Record<string, string | string[]>, number, string][] = [
    [{ selected: [] }, 400, 'bad-request'],
    [{ selected: [repo, repo] }, 400, 'bad-request'],
    [{ selected: [repo, review] }, 400, 'bad-request'],
    [{ head: [] }, 400, 'bad-request'],
    [{ head: [params.head, params.head] }, 400, 'bad-request'],
    [{ head: params.head.slice(0, 12) }, 400, 'bad-request'],
    [{ head: '@' }, 400, 'bad-request'],
    [{ selected: review }, 403, 'forbidden'],
    [{ worktree: review }, 403, 'forbidden'],
    [{ scopeId: 'workspace' }, 403, 'forbidden'],
    [{ scopeId: 'legacy' }, 403, 'forbidden'],
    [{ head: old }, 409, 'worktree-stale'],
  ]
  for (const [overrides, expected, code] of cases) {
    const { status, body } = await impact({ ...params, ...overrides })
    assert.deepEqual([status, body.error?.code], [expected, code], JSON.stringify(overrides))
  }
  assert.equal(op(), before)
  assert.equal(field('commit_id'), params.head)
  assert.equal(readFileSync(join(repo, 'pending'), 'utf8'), 'not recorded\n')
})

test('Git does not admit a Jujutsu change impact request', async t => {
  const { query, impact } = fixture(t, 'git')
  const { status, body } = await impact(query('1'.repeat(40)))
  assert.deepEqual([status, body.error?.code], [400, 'bad-request'])
})

test('new change keeps the empty parent and unrelated workspace intact and rejects replay', { skip: !HAS_JJ }, async t => {
  const { add, field, op, post, request } = fixture(t)
  add('sibling', '@-')
  const sibling = field('commit_id', 'sibling@')
  const parent = request()
  const changeId = field('change_id')
  const { status, body } = await post(parent)
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body, { head: field('commit_id'), changeId: field('change_id'), conflict: false })
  assert.notEqual(body.changeId, changeId)
  assert.equal(field('commit_id', '@-'), parent.head)
  assert.equal(field('empty'), 'true')
  assert.equal(field('commit_id', 'sibling@'), sibling)
  const beforeReplay = op()
  const replay = await post(parent)
  assert.deepEqual([replay.status, replay.body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), beforeReplay)
})

test('an immutable @ remains the exact parent of the new change', { skip: !HAS_JJ }, async t => {
  const { env, field, impact, query, request, post } = fixture(t)
  const parent = request()
  writeFileSync(env.JJ_CONFIG, `[revset-aliases]\n"immutable_heads()" = "commit_id(${parent.head})"\n`)
  assert.equal((await impact(query(parent.head))).body.immutable, true)
  const { status, body } = await post(parent)
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(field('commit_id', '@-'), parent.head)
  assert.equal(field('immutable', '@-'), 'true')
})

test('a late snapshot invalidates the selected parent and keeps the file on the same change', { skip: !HAS_JJ }, async t => {
  const { repo, read, field, query, impact, request, post } = fixture(t)
  const parent = request()
  const { status, body } = await impact(query(parent.head))
  assert.equal(status, 200)
  writeFileSync(join(repo, 'late'), 'after the preview\n')
  const stale = await post(parent)
  assert.deepEqual([stale.status, stale.body.error?.code], [409, 'worktree-stale'])
  const snapshot = request()
  assert.notEqual(snapshot.head, parent.head)
  assert.equal(field('change_id'), body.changeId)
  assert.equal(read('file', 'show', 'late'), 'after the preview')
  assert.equal(readFileSync(join(repo, 'late'), 'utf8'), 'after the preview\n')
  const retry = await post(snapshot)
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  assert.equal(field('commit_id', '@-'), snapshot.head)
})

test('renaming a workspace invalidates confirmation even when its head matches', { skip: !HAS_JJ }, async t => {
  const { jj, field, op, request, post } = fixture(t)
  const parent = request()
  jj('workspace', 'rename', 'renamed')
  assert.equal(field('commit_id'), parent.head)
  const before = op()
  const { status, body } = await post(parent)
  assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), before)
})

for (const relation of ['descendant', 'shared']) {
  test(`new change checks for a ${relation} workspace added after preview before snapshotting`, { skip: !HAS_JJ }, async t => {
    const { home, repo, jj, run, add, field, op, query, impact, request, post } = fixture(t)
    jj('describe', '-m', 'review target')
    const parent = request()
    const preview = await impact(query(parent.head))
    assert.equal(preview.status, 200)
    assert.deepEqual(preview.body.affectedWorkspaces, [])
    add('review', relation === 'shared' ? '@-' : '@')
    if (relation === 'shared') run(join(home, 'review'), 'edit', 'default@')
    const review = field('commit_id', 'review@')
    const before = op()
    writeFileSync(join(repo, 'pending'), 'do not snapshot\n')
    const { status, body } = await post(parent)
    assert.deepEqual([status, body.error?.code], [409, 'worktree-protected'])
    assert.deepEqual(body.error.affectedWorkspaces, ['review'])
    assert.equal(op(), before)
    assert.equal(field('commit_id'), parent.head)
    assert.equal(field('commit_id', 'review@'), review)
    assert.equal(readFileSync(join(repo, 'pending'), 'utf8'), 'do not snapshot\n')
  })
}

test('new change reports conflicts inherited from a merge', { skip: !HAS_JJ }, async t => {
  const { repo, jj, field, request, post } = fixture(t)
  const file = join(repo, 'file')
  writeFileSync(file, 'base\n')
  jj('new', '-m', 'left')
  writeFileSync(file, 'left\n')
  jj('bookmark', 'create', 'left')
  jj('new', '@-', '-m', 'right')
  writeFileSync(file, 'right\n')
  jj('new', 'left', '@')
  const parent = request()
  assert.equal(field('conflict'), 'true')
  const { status, body } = await post(parent)
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body, { head: field('commit_id'), changeId: field('change_id'), conflict: true })
  assert.equal(field('conflict'), 'true')
  assert.equal(field('commit_id', '@-'), parent.head)
})

test('new change reports an uncertain result if another workspace moves during verification', { skip: !HAS_JJ }, async t => {
  let created = false
  const { home, run, add, field, request, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (argv.includes('new')) created = true
    else if (created && argv.includes('workspace') && argv.includes('list')) {
      created = false
      run(join(home, 'sibling'), 'new', '-m', 'concurrent edit')
    }
  })
  add('sibling', '@-')
  const sibling = field('commit_id', 'sibling@')
  const parent = request()
  const { status, body } = await post(parent)
  assert.deepEqual([status, body.error?.code], [409, 'worktree-partial'])
  assert.equal(field('commit_id', '@-'), parent.head)
  assert.equal(field('commit_id', 'sibling@-'), sibling)
})

test('new change rejects invalid actions, extra fields, multi-selection and previews without a snapshot', { skip: !HAS_JJ }, async t => {
  const { home, repo, add, field, op, request, post } = fixture(t)
  add('review', '@-')
  const review = join(home, 'review')
  const parent = request()
  const before = op()
  writeFileSync(join(repo, 'pending'), 'not recorded\n')
  const cases: [object, number, string][] = [
    [{ action: 'edit' }, 400, 'bad-request'],
    [{ force: true }, 400, 'bad-request'],
    [{ workspace: undefined }, 400, 'bad-request'],
    [{ head: '@' }, 400, 'bad-request'],
    [{ head: parent.head.slice(0, 12) }, 400, 'bad-request'],
    [{ selected: repo }, 400, 'bad-request'],
    [{ selected: [] }, 400, 'bad-request'],
    [{ selected: [repo, repo] }, 400, 'bad-request'],
    [{ selected: [repo, review] }, 400, 'bad-request'],
    [{ selected: [review] }, 403, 'forbidden'],
    [{ scopeId: 'parent' }, 403, 'forbidden'],
    [{ worktree: review }, 403, 'forbidden'],
    [{ scopeId: 'workspace' }, 403, 'forbidden'],
    [{ scopeId: 'legacy' }, 403, 'forbidden'],
  ]
  for (const [overrides, expected, code] of cases) {
    const { status, body } = await post({ ...parent, ...overrides })
    assert.deepEqual([status, body.error?.code], [expected, code], JSON.stringify(overrides))
  }
  assert.equal(op(), before)
  assert.equal(field('commit_id'), parent.head)
  assert.equal(readFileSync(join(repo, 'pending'), 'utf8'), 'not recorded\n')
})

test('Git rejects new change requests', async t => {
  const { request, post } = fixture(t, 'git')
  const { status, body } = await post(request('1'.repeat(40)))
  assert.deepEqual([status, body.error?.code], [400, 'bad-request'])
})
