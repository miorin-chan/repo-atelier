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
  const preview = async (target: string, head = field('commit_id')) => {
    const { status, body } = await impact({ ...query(head), target })
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.target, target)
    assert.ok(typeof body.fingerprint === 'string' && body.fingerprint.length > 0)
    const form = { ...request(head), workspace: body.workspace, target, fingerprint: body.fingerprint }
    return { info: body, form }
  }
  const post = (body: object) => {
    assert.ok(change?.methods.includes('POST'), `POST ${path} is registered`)
    return postJson(change.fetch, path, body)
  }
  return { home, repo, env, run, jj, read, field, op, add, query, impact, request, preview, post }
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

test('a historical target previews the empty checkout it may replace and becomes the sole parent', { skip: !HAS_JJ }, async t => {
  const { jj, field, op, preview, post } = fixture(t)
  jj('describe', '-m', 'subject\n\nbody')
  const target = field('commit_id')
  const targetChangeId = field('change_id')
  jj('new')
  const head = field('commit_id')
  const before = op()
  const { info, form } = await preview(target, head)
  assert.deepEqual(info, {
    workspace: 'default', head, changeId: field('change_id'), conflict: false, immutable: false, affectedWorkspaces: [],
    target, targetChangeId, description: 'subject\n\nbody\n', targetConflict: false, targetImmutable: false,
    descendants: 1, rewriteWorkspaces: [], mayAbandon: true, fingerprint: form.fingerprint,
  })
  assert.equal(op(), before)
  const { status, body } = await post(form)
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body, {
    head: field('commit_id'), changeId: field('change_id'), conflict: false, target, targetChangeId, descendants: 1,
  })
  assert.notEqual(body.changeId, info.changeId)
  assert.equal(field('commit_id', '@-'), target)
  assert.equal(field('empty'), 'true')
  assert.equal(field('hidden', `commit_id(${head})`), 'true')
})

test('describe sends multiline text over stdin and preserves change identities when rewriting descendants', { skip: !HAS_JJ }, async t => {
  const description = '--ignore-immutable\n\n中文 ✨\nJJ: literal text\n'
  const inputs: string[] = []
  const { jj, field, op, preview, post } = fixture(t, 'jujutsu', ({ argv, stdio }) => {
    if (!argv.includes('describe')) return
    assert.ok(argv.includes('--stdin'))
    assert.ok(!argv.some(arg => arg.includes('literal text')))
    assert.ok(typeof stdio.stdin === 'object' && stdio.stdin !== null)
    inputs.push(Buffer.from(stdio.stdin.data).toString())
  })
  jj('describe', '-m', 'original')
  const target = field('commit_id')
  jj('new', '-m', 'middle')
  const middle = field('change_id')
  jj('new', '-m', 'tip')
  const { info, form } = await preview(target)
  assert.equal(info.descendants, 2)
  assert.equal(info.mayAbandon, false)
  const edit = { ...form, action: 'describe', description }
  const { status, body } = await post(edit)
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(inputs, [description])
  assert.deepEqual(body, {
    head: field('commit_id'), changeId: info.changeId, conflict: false,
    target: field('commit_id', '@--'), targetChangeId: info.targetChangeId, descendants: 2,
  })
  assert.notEqual(body.head, form.head)
  assert.notEqual(body.target, target)
  assert.equal(field('change_id'), info.changeId)
  assert.equal(field('change_id', '@-'), middle)
  assert.equal(field('change_id', '@--'), info.targetChangeId)
  assert.equal(field('json(description)', '@--'), JSON.stringify(description))
  const beforeReplay = op()
  const replay = await post(edit)
  assert.deepEqual([replay.status, replay.body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), beforeReplay)
  const updated = await preview(body.target, body.head)
  assert.equal(updated.info.description, description)
  const clear = await post({ ...updated.form, action: 'describe', description: '' })
  assert.equal(clear.status, 200, JSON.stringify(clear.body))
  assert.deepEqual(inputs, [description, ''])
  assert.equal(field('json(description)', '@--'), '""')
})

test('editing an independent branch leaves @ fixed and tolerates unrelated workspace progress', { skip: !HAS_JJ }, async t => {
  const { home, run, add, jj, field, preview, post, op } = fixture(t)
  jj('describe', '-m', 'side branch')
  const target = field('commit_id')
  jj('new', '@-', '-m', 'current')
  add('review', '@-')
  const { info, form } = await preview(target)
  run(join(home, 'review'), 'new', '-m', 'independent')
  const review = field('commit_id', 'review@')
  const before = op()
  const same = await post({ ...form, action: 'describe', description: 'side branch' })
  assert.deepEqual([same.status, same.body.error?.code], [400, 'bad-request'])
  assert.equal(op(), before)
  const { status, body } = await post({ ...form, action: 'describe', description: 'revised' })
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(body.head, form.head)
  assert.equal(field('commit_id'), form.head)
  assert.equal(field('commit_id', 'review@'), review)
  assert.equal(body.target, field('commit_id', `change_id(${info.targetChangeId})`))
  assert.equal(field('description', body.target), 'revised')
})

test('a side rewrite between inspection and command execution retires confirmation without changing the target', { skip: !HAS_JJ }, async t => {
  let side: string
  let external: string | undefined
  const { jj, field, op, preview, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (!argv.includes('describe')) return
    jj('describe', side, '-m', 'external')
    external = op()
  })
  jj('describe', '-m', 'ancestor')
  const target = field('commit_id')
  jj('new', '-m', 'side')
  side = field('commit_id')
  jj('new', '@-', '-m', 'current')
  const { form } = await preview(target)
  const { status, body } = await post({ ...form, action: 'describe', description: 'obsolete' })
  assert.equal(field('commit_id', '@-'), target)
  assert.equal(op(), external)
  assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
})

test('a hidden target is stale even when its full commit id still resolves and @ has not moved', { skip: !HAS_JJ }, async t => {
  const { jj, field, op, query, impact, preview, post } = fixture(t)
  jj('describe', '-m', 'temporary side branch')
  const target = field('commit_id')
  jj('new', '@-', '-m', 'current')
  const { form } = await preview(target)
  jj('abandon', target)
  assert.equal(field('hidden', `commit_id(${target})`), 'true')
  assert.equal(field('commit_id'), form.head)
  const before = op()
  const stale = await impact({ ...query(form.head), target })
  assert.deepEqual([stale.status, stale.body.error?.code], [409, 'worktree-stale'])
  const result = await post(form)
  assert.deepEqual([result.status, result.body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), before)
})

test('changing a side descendant invalidates a description preview even at equal descendant count', { skip: !HAS_JJ }, async t => {
  const { jj, field, op, preview, post } = fixture(t)
  jj('describe', '-m', 'ancestor')
  const target = field('commit_id')
  jj('new', '-m', 'side')
  const side = field('commit_id')
  jj('new', '@-', '-m', 'current')
  const { info, form } = await preview(target)
  jj('describe', side, '-m', 'changed externally')
  const updated = await preview(target, form.head)
  assert.equal(info.descendants, 2)
  assert.equal(updated.info.descendants, 2)
  assert.notEqual(updated.info.fingerprint, form.fingerprint)
  const before = op()
  const { status, body } = await post({ ...form, action: 'describe', description: 'old confirmation' })
  assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), before)
})

for (const guard of ['immutable', 'shared']) {
  test(`the ${guard} ancestor permits a new child but blocks description rewrites`, { skip: !HAS_JJ }, async t => {
    const { jj, env, add, field, op, preview, post } = fixture(t)
    jj('describe', '-m', 'ancestor')
    const target = field('commit_id')
    jj('new', '-m', 'keep this checkout')
    if (guard === 'shared') add('review', '@-')
    else writeFileSync(env.JJ_CONFIG, `[revset-aliases]\n"immutable_heads()" = "commit_id(${target})"\n`)
    const review = guard === 'shared' ? field('commit_id', 'review@') : null
    const { info, form } = await preview(target)
    assert.equal(info.targetImmutable, guard === 'immutable')
    assert.deepEqual(info.affectedWorkspaces, [])
    assert.deepEqual(info.rewriteWorkspaces, review ? ['review'] : [])
    assert.equal(info.descendants, review ? 2 : 1)
    const before = op()
    const refused = await post({ ...form, action: 'describe', description: 'blocked' })
    assert.deepEqual([refused.status, refused.body.error?.code], [409, 'worktree-protected'])
    if (review) assert.deepEqual(refused.body.error.affectedWorkspaces, ['review'])
    assert.equal(op(), before)
    const child = await post(form)
    assert.equal(child.status, 200, JSON.stringify(child.body))
    assert.equal(field('commit_id', '@-'), target)
    assert.equal(field('hidden', `commit_id(${form.head})`), 'false')
    if (review) assert.equal(field('commit_id', 'review@'), review)
  })
}

test('a shared checkout blocks both actions even on an unrelated target before a snapshot', { skip: !HAS_JJ }, async t => {
  const { repo, jj, add, field, op, preview, post } = fixture(t)
  jj('describe', '-m', 'other branch')
  const target = field('commit_id')
  jj('new', '@-', '-m', 'current')
  add('review', '@')
  const { info, form } = await preview(target)
  assert.deepEqual(info.affectedWorkspaces, ['review'])
  assert.deepEqual(info.rewriteWorkspaces, [])
  const before = op()
  writeFileSync(join(repo, 'late'), 'not recorded\n')
  for (const action of [form, { ...form, action: 'describe', description: 'blocked' }]) {
    const { status, body } = await post(action)
    assert.deepEqual([status, body.error?.code, body.error?.affectedWorkspaces], [409, 'worktree-protected', ['review']])
  }
  assert.equal(op(), before)
})

for (const action of ['describe', 'new']) {
  test(`a late snapshot blocks ${action} on a historical target still visible after snapshotting`, { skip: !HAS_JJ }, async t => {
    const { repo, jj, read, field, preview, post } = fixture(t)
    jj('describe', '-m', 'ancestor')
    const target = field('commit_id')
    jj('new', '-m', 'current')
    const { info, form } = await preview(target)
    writeFileSync(join(repo, 'late'), 'after preview\n')
    const { status, body } = await post(action === 'new' ? form : { ...form, action, description: 'outdated' })
    assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
    assert.notEqual(field('commit_id'), form.head)
    assert.equal(field('change_id'), info.changeId)
    assert.equal(field('commit_id', '@-'), target)
    assert.equal(read('file', 'show', 'late'), 'after preview')
  })
}

test('after a rename only fresh confirmation can describe @ at the UTF-8 byte limit', { skip: !HAS_JJ }, async t => {
  const { jj, field, op, preview, post } = fixture(t)
  const { form } = await preview(field('commit_id'))
  jj('workspace', 'rename', 'renamed')
  const before = op()
  const { status, body } = await post({ ...form, action: 'describe', description: 'old workspace' })
  assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), before)
  const fresh = await preview(form.target, form.head)
  assert.equal(fresh.form.workspace, 'renamed')
  const description = '中'.repeat(21_845) + '\n'
  assert.equal(Buffer.byteLength(description), 65_536)
  const result = await post({ ...fresh.form, action: 'describe', description })
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(result.body.target, result.body.head)
  assert.equal(result.body.targetChangeId, fresh.info.changeId)
  assert.equal(field('json(description)'), JSON.stringify(description))
})

test('target routes reject revsets, duplicate ids, extra flags and invalid descriptions before writing', { skip: !HAS_JJ }, async t => {
  const { repo, jj, field, op, query, impact, preview, post } = fixture(t)
  jj('describe', '-m', 'ancestor')
  const target = field('commit_id')
  jj('new', '-m', 'current')
  const head = field('commit_id')
  const before = op()
  writeFileSync(join(repo, 'pending'), 'unrecorded\n')
  for (const bad of ['@-', target.slice(0, 12), `${target} | @`, [target, target]]) {
    const { status, body } = await impact({ ...query(head), target: bad })
    assert.deepEqual([status, body.error?.code], [400, 'bad-request'])
  }
  const { form } = await preview(target, head)
  const edit = { ...form, action: 'describe', description: 'new text' }
  for (const invalid of [
    { ...form, description: '' }, { ...form, target: undefined }, { ...form, fingerprint: undefined },
    { ...edit, target: '--ignore-immutable' }, { ...edit, target: '@' }, { ...edit, force: true },
    { ...edit, description: undefined }, { ...edit, description: 123 }, { ...edit, description: 'a\0b' },
    { ...edit, description: '中'.repeat(21_845) + 'ab' },
  ]) {
    const { status, body } = await post(invalid)
    assert.deepEqual([status, body.error?.code], [400, 'bad-request'])
  }
  assert.equal(op(), before)
})
