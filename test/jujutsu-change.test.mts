import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { createAtelierRoutes } from '../dist/node/index.js'
import { callJson, createFakeFs, createFakeSubprocess, GIT_TEST_ENV, initRepo, route } from './.helpers/host-harness.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

const path = '/api/vcs.change'

function fixture(t: TestContext, vcs: 'jujutsu' | 'git' = 'jujutsu') {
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
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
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
    fs: createFakeFs(), subprocess: createFakeSubprocess({ env }),
    scopes: {
      get: (id: string) => id === 'legacy' ? { cwd: repo } : { cwd: repo, kind: id },
      directories: () => [repo],
    },
  } as never, { signal: lifetime.signal })
  const change = routes.find(entry => entry.path === path)
  const query = (head: string) => ({ scopeId: 'session', repo, selected: repo, head })
  const impact = (params: Record<string, string | string[]>) => {
    assert.ok(change?.methods.includes('GET'), `GET ${path} is registered`)
    return callJson(change.fetch, route(path, params))
  }
  return { home, repo, env, run, jj, read, field, op, add, query, impact }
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
