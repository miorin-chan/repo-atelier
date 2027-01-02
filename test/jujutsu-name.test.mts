import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'

import type { NameAction, NameImpact } from '../dist/core/protocol.js'
import { createAtelierRoutes } from '../dist/node/index.js'
import { callJson, createFakeFs, createFakeSubprocess, GIT_TEST_ENV, initRepo, postJson, route } from './.helpers/host-harness.mts'
import type { FakeSubprocessOptions } from './.helpers/host-harness.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

const path = '/api/vcs.name'

function fixture(t: TestContext, vcs: 'jujutsu' | 'git' = 'jujutsu', beforeSpawn?: FakeSubprocessOptions['beforeSpawn']) {
  const tmp = realpathSync(tmpdir())
  const home = mkdtempSync(join(tmp, 'atelier-name-'))
  const repo = join(home, 'source')
  const lifetime = new AbortController()
  t.after(() => {
    lifetime.abort()
    assert.equal(realpathSync(home), home)
    assert.equal(dirname(home), tmp)
    assert.match(basename(home), /^atelier-name-[\w-]{6}$/u)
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
  const id = (rev = '@') => field('commit_id', rev)
  const op = () => read('op', 'log', '-G', '-n', '1', '-T', 'id')
  const add = (name: string, rev: string) => {
    const root = join(home, name)
    jj('workspace', 'add', '--name', name, '-r', rev, root)
    return root
  }
  const protect = (expr: string) => writeFileSync(env.JJ_CONFIG, `[revset-aliases]\n"immutable_heads()" = '${expr}'\n`)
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
  const naming = routes.find(entry => entry.path === path)
  const get = (params: Record<string, string | string[]>) => {
    assert.ok(naming && naming.methods.includes('GET'), `GET ${path} is registered`)
    return callJson(naming.fetch, route(path, params))
  }
  const post = (body: object) => {
    assert.ok(naming && naming.methods.includes('POST'), `POST ${path} is registered`)
    return postJson(naming.fetch, path, body)
  }
  const query = (action: NameAction, name: string, target: string, selected = [repo]) => ({
    scopeId: 'session', repo, selected, target, action, name,
  })
  const preview = async (params: ReturnType<typeof query>, blocked: NameImpact['blocked'] = null) => {
    const { status, body } = await get(params)
    assert.equal(status, 200, JSON.stringify(body))
    const info: NameImpact = body
    assert.equal(info.target, params.target)
    assert.equal(info.blocked, blocked, JSON.stringify(info))
    const { head, workspace, fingerprint } = info
    assert.ok(typeof fingerprint === 'string' && fingerprint.length > 0)
    return { info, form: { ...params, head, workspace, fingerprint } }
  }
  return { home, repo, run, jj, read, field, id, op, add, protect, query, get, preview, post }
}

function refused(result: Awaited<ReturnType<typeof postJson>>, status: number, code: string) {
  assert.deepEqual([result.status, result.body.error?.code], [status, code], JSON.stringify(result.body))
}

test('a multi-workspace bookmark names the selected revision without recording either pending file', { skip: !HAS_JJ }, async t => {
  const { repo, add, run, id, field, op, query, preview, post } = fixture(t)
  const review = add('review', '@')
  run(review, 'describe', '-m', 'review subject\n\nbody')
  const target = id('review@')
  const targetChangeId = field('change_id', 'review@')
  const head = id()
  const changeId = field('change_id')
  const before = op()
  for (const root of [repo, review]) writeFileSync(join(root, 'pending'), `${basename(root)}\n`)
  const { info, form } = await preview(query('bookmark', 'feature/search', target, [repo, review]))
  assert.deepEqual(info, {
    workspace: 'default', head, changeId, conflict: false, target, targetChangeId, subject: 'review subject',
    targetEmpty: true, targetConflict: false, candidates: [], existing: [], protectedCommits: [],
    affectedWorkspaces: [], movesHead: false, blocked: null, fingerprint: form.fingerprint,
  })
  assert.equal(op(), before)
  const { status, body } = await post(form)
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body, { name: form.name, workspace: 'default', head, changeId, conflict: false, target, targetChangeId })
  assert.equal(id('bookmarks(exact:"feature/search")'), target)
  assert.equal(id(), head)
  assert.equal(id('review@'), target)
  for (const root of [repo, review]) assert.equal(readFileSync(join(root, 'pending'), 'utf8'), `${basename(root)}\n`)
  const written = op()
  refused(await post(form), 409, 'worktree-stale')
  const duplicate = await preview(query('bookmark', form.name, head), 'duplicate')
  assert.deepEqual(duplicate.info.existing, [target])
  refused(await post(duplicate.form), 409, 'worktree-stale')
  assert.equal(op(), written)
  assert.equal(id('bookmarks(exact:"feature/search")'), target)
})

test('advance lists only strict local ancestors and stops on the selected parent below an empty @', { skip: !HAS_JJ }, async t => {
  const { repo, jj, id, field, add, op, get, query, preview, post } = fixture(t)
  jj('describe', '-m', 'base\n\nmore')
  jj('bookmark', 'create', 'search')
  const base = id()
  const changeId = field('change_id')
  jj('new', '-m', 'selected')
  const target = id()
  jj('bookmark', 'create', 'same')
  jj('new')
  const head = id()
  jj('bookmark', 'create', 'ahead')
  const review = add('review', 'search')
  const side = id('review@')
  jj('bookmark', 'create', 'side', '-r', 'review@')
  const params = query('advance', 'search', target, [review, repo])
  const before = op()
  const { status, body } = await get({ ...params, name: [] })
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(body.blocked, 'missing')
  assert.deepEqual(body.candidates, [{ name: 'search', commit: base, changeId, subject: 'base' }])
  for (const name of ['same', 'ahead', 'side', 'absent']) {
    const invalid = await preview({ ...params, name }, 'ineligible')
    refused(await post(invalid.form), 409, 'worktree-stale')
  }
  const { info, form } = await preview(params)
  assert.deepEqual(info.existing, [base])
  assert.equal(op(), before)
  const result = await post(form)
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(result.body.target, target)
  assert.equal(id('search'), target)
  assert.equal(id(), head)
  assert.equal(id('review@'), side)
  const branch = await preview(query('advance', 'search', side, [review]), 'ineligible')
  assert.ok(!branch.info.candidates.some(item => item.name === 'search'))
  const empty = await preview(query('advance', 'search', head))
  assert.equal(empty.info.targetEmpty, true)
  assert.equal((await post(empty.form)).status, 200)
  assert.equal(id('search'), head)
})

test('even when both targets are ancestors a conflicted bookmark is never a candidate', { skip: !HAS_JJ }, async t => {
  const { jj, id, op, query, preview, post } = fixture(t)
  jj('describe', '-m', 'left')
  const left = id()
  jj('new', 'root()', '-m', 'right')
  const right = id()
  jj('new', left, right, '-m', 'merge')
  const start = op()
  jj('bookmark', 'create', 'split', '-r', left)
  jj(`--at-op=${start}`, 'bookmark', 'create', 'split', '-r', right)
  jj('bookmark', 'list') // Reconcile the concurrent operations before opening the form.
  const before = op()
  const { info, form } = await preview(query('advance', 'split', id()), 'ineligible')
  assert.deepEqual(info.candidates, [])
  assert.deepEqual(info.existing.toSorted(), [left, right].sort())
  refused(await post(form), 409, 'worktree-stale')
  assert.equal(op(), before)
})

test('a tag with immutable_heads() = none() is safe while only another workspace is selected', { skip: !HAS_JJ }, async t => {
  const { repo, protect, id, op, field, add, query, preview, post } = fixture(t)
  protect('none()')
  const review = add('review', '@')
  const other = id('review@')
  const head = id()
  writeFileSync(join(repo, 'pending'), 'local edit\n')
  const { info, form } = await preview(query('tag', 'v1.0', head, [review]))
  assert.equal(info.movesHead, false)
  assert.deepEqual(info.protectedCommits, [])
  assert.deepEqual(info.affectedWorkspaces, [])
  const result = await post(form)
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(id('tags(exact:"v1.0")'), head)
  assert.equal(field('immutable'), 'false')
  assert.equal(id(), head)
  assert.equal(id('review@'), other)
  const before = op()
  const duplicate = await preview(query('tag', form.name, other, [review]), 'duplicate')
  assert.deepEqual(duplicate.info.existing, [head])
  refused(await post(duplicate.form), 409, 'worktree-stale')
  assert.equal(op(), before)
})

test('custom protection follows the entered bookmark name on another workspace', { skip: !HAS_JJ }, async t => {
  const { repo, add, protect, id, op, query, preview, post } = fixture(t)
  protect('bookmarks(exact:"stable")')
  const review = add('review', '@-')
  const target = id('review@')
  const params = query('bookmark', 'stable', target, [repo, review])
  const before = op()
  const { info, form } = await preview(params, 'shared')
  assert.deepEqual(info.protectedCommits, [target])
  assert.deepEqual(info.affectedWorkspaces, ['review'])
  const blocked = await post(form)
  refused(blocked, 409, 'worktree-protected')
  assert.deepEqual(blocked.body.error.affectedWorkspaces, ['review'])
  assert.equal(op(), before)
  const safe = await preview({ ...params, name: 'topic' })
  assert.deepEqual(safe.info.protectedCommits, [])
  assert.equal((await post(safe.form)).status, 200)
  assert.equal(id('topic'), target)
  assert.equal(id('review@'), target)
  assert.equal(id('bookmarks(exact:"stable")'), '')
})

test('new protection of a common ancestor blocks a tag even when neither workspace head moves', { skip: !HAS_JJ }, async t => {
  const { jj, add, field, id, op, query, preview, post } = fixture(t)
  jj('describe', '-m', 'common')
  const common = id()
  add('review', '@')
  jj('new', '-m', 'private')
  const target = id()
  jj('new')
  const before = op()
  const { info, form } = await preview(query('tag', 'v2', target), 'shared')
  assert.equal(info.movesHead, false)
  assert.deepEqual(info.protectedCommits.toSorted(), [common, target].sort())
  assert.deepEqual(info.affectedWorkspaces, ['review'])
  const blocked = await post(form)
  refused(blocked, 409, 'worktree-protected')
  assert.deepEqual(blocked.body.error.affectedWorkspaces, ['review'])
  assert.equal(op(), before)
  assert.equal(field('immutable', common), 'false')
  assert.equal(id('tags()'), '')
})

test('a workspace added after preview can veto protection before the session is snapshotted', { skip: !HAS_JJ }, async t => {
  const { repo, add, id, op, query, preview, post } = fixture(t)
  const { form } = await preview(query('tag', 'release', id()))
  add('late', '@')
  const other = id('late@')
  const before = op()
  writeFileSync(join(repo, 'pending'), 'do not snapshot\n')
  const result = await post(form)
  refused(result, 409, 'worktree-protected')
  assert.deepEqual(result.body.error.affectedWorkspaces, ['late'])
  assert.equal(op(), before)
  assert.equal(id(), form.head)
  assert.equal(id('late@'), other)
})

test('advancing a protected bookmark skips already immutable shared history and leaves pending files alone', { skip: !HAS_JJ }, async t => {
  const { repo, jj, protect, add, field, id, query, preview, post } = fixture(t)
  protect('bookmarks(exact:"stable")')
  jj('describe', '-m', 'base')
  const base = id()
  jj('new', '-m', 'private')
  jj('bookmark', 'create', 'stable', '-r', base)
  const target = id()
  jj('new')
  const review = add('review', base)
  const other = id('review@')
  const head = id()
  writeFileSync(join(repo, 'pending'), 'unrecorded\n')
  const { info, form } = await preview(query('advance', 'stable', target, [repo, review]))
  assert.deepEqual(info.existing, [base])
  assert.deepEqual(info.protectedCommits, [target])
  assert.deepEqual(info.affectedWorkspaces, [])
  assert.equal(info.movesHead, false)
  const result = await post(form)
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(id('stable'), target)
  assert.equal(field('immutable', target), 'true')
  assert.equal(id(), head)
  assert.equal(id('review@'), other)
})

test('a protected advance cannot freeze a new ancestor of an unselected workspace', { skip: !HAS_JJ }, async t => {
  const { jj, add, protect, field, id, op, query, preview, post } = fixture(t)
  jj('bookmark', 'create', 'stable')
  const base = id()
  jj('new', '-m', 'shared')
  protect('bookmarks(exact:"stable")')
  const shared = id()
  add('review', '@')
  const other = id('review@')
  jj('new', '-m', 'target')
  const target = id()
  const before = op()
  const { info, form } = await preview(query('advance', 'stable', target), 'shared')
  assert.deepEqual(info.existing, [base])
  assert.deepEqual(info.protectedCommits.toSorted(), [shared, target].sort())
  assert.deepEqual(info.affectedWorkspaces, ['review'])
  const result = await post(form)
  refused(result, 409, 'worktree-protected')
  assert.deepEqual(result.body.error.affectedWorkspaces, ['review'])
  assert.equal(op(), before)
  assert.equal(id('stable'), base)
  assert.equal(field('immutable', shared), 'false')
  assert.equal(id('review@'), other)
  assert.equal(id(), target)
})

test('a protected advance cannot move a workspace sharing @ at command execution', { skip: !HAS_JJ }, async t => {
  let external: string | undefined
  const { jj, add, run, protect, field, id, op, query, preview, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (external || !argv.includes('bookmark') || !argv.includes('move')) return
    const review = add('review', 'root()')
    run(review, 'edit', 'default@')
    external = op()
  })
  jj('bookmark', 'create', 'stable')
  const base = id()
  jj('new', '-m', 'target')
  protect('bookmarks(exact:"stable")')
  const target = id()
  const { info, form } = await preview(query('advance', 'stable', target))
  assert.equal(info.movesHead, true)
  const result = await post(form)
  assert.ok(external)
  assert.equal(id('stable'), base)
  assert.equal(id('review@'), target)
  assert.equal(id(), target)
  assert.equal(field('immutable', target), 'false')
  assert.equal(op(), external)
  assert.equal(result.status, 409, JSON.stringify(result.body))
})

for (const action of ['tag', 'bookmark', 'advance'] as const) {
  test(`${action} protecting @ requires the session alone and reports its actual new child`, { skip: !HAS_JJ }, async t => {
    const { repo, jj, add, protect, field, id, op, query, preview, post } = fixture(t)
    if (action === 'advance') {
      jj('bookmark', 'create', 'stable')
      jj('new')
    }
    if (action !== 'tag') protect('bookmarks(exact:"stable")')
    const review = add('review', 'root()')
    const other = id('review@')
    const target = id()
    const targetChangeId = field('change_id')
    const params = query(action, 'stable', target)
    const before = op()
    const single = await preview({ ...params, selected: [review, repo] }, 'single')
    assert.equal(single.info.movesHead, true)
    assert.deepEqual(single.info.affectedWorkspaces, [])
    refused(await post(single.form), 409, 'worktree-protected')
    const { info, form } = await preview(params)
    assert.equal(info.movesHead, true)
    assert.deepEqual(info.protectedCommits, [target])
    assert.equal(op(), before)
    const { status, body } = await post(form)
    assert.equal(status, 200, JSON.stringify(body))
    assert.deepEqual(body, {
      name: 'stable', workspace: 'default', target, targetChangeId, head: id(), changeId: field('change_id'), conflict: false,
    })
    assert.notEqual(body.changeId, targetChangeId)
    assert.equal(id(action === 'tag' ? 'tags(exact:"stable")' : 'bookmarks(exact:"stable")'), target)
    assert.equal(id('@-'), target)
    assert.equal(field('immutable', '@-'), 'true')
    assert.equal(field('empty'), 'true')
    assert.equal(id('review@'), other)
  })
}

test('tagging a conflicted merge reports the conflict inherited by its new child', { skip: !HAS_JJ }, async t => {
  const { repo, jj, id, field, query, preview, post } = fixture(t)
  const file = join(repo, 'file')
  writeFileSync(file, 'base\n')
  jj('new', '-m', 'left')
  writeFileSync(file, 'left\n')
  jj('bookmark', 'create', 'left')
  jj('new', '@-', '-m', 'right')
  writeFileSync(file, 'right\n')
  jj('new', 'left', '@')
  const { info, form } = await preview(query('tag', 'conflicted', id()))
  assert.equal(info.targetConflict, true)
  assert.equal(info.movesHead, true)
  const result = await post(form)
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(result.body.conflict, true)
  assert.equal(field('conflict'), 'true')
  assert.equal(id('@-'), form.target)
  assert.equal(id('tags(exact:"conflicted")'), form.target)
})

test('when a tag would move @ a late snapshot retires confirmation before writing the tag', { skip: !HAS_JJ }, async t => {
  const { repo, id, field, read, query, preview, post } = fixture(t)
  const { info, form } = await preview(query('tag', 'release', id()))
  assert.equal(info.movesHead, true)
  writeFileSync(join(repo, 'late'), 'after preview\n')
  refused(await post(form), 409, 'worktree-stale')
  assert.equal(id('tags()'), '')
  assert.notEqual(id(), form.head)
  assert.equal(field('change_id'), info.changeId)
  assert.equal(read('file', 'show', 'late'), 'after preview')
  assert.equal(readFileSync(join(repo, 'late'), 'utf8'), 'after preview\n')
})

test('a changed bookmark invalidates advancement even if the new base is still eligible', { skip: !HAS_JJ }, async t => {
  const { jj, id, op, query, preview, post } = fixture(t)
  jj('bookmark', 'create', 'search')
  jj('new', '-m', 'middle')
  const middle = id()
  jj('new', '-m', 'target')
  const params = query('advance', 'search', id())
  const { form } = await preview(params)
  jj('bookmark', 'set', 'search', '-r', middle)
  const before = op()
  const fresh = await preview(params)
  assert.deepEqual(fresh.info.existing, [middle])
  assert.notEqual(fresh.form.fingerprint, form.fingerprint)
  refused(await post(form), 409, 'worktree-stale')
  assert.equal(op(), before)
  assert.equal(id('search'), middle)
})

test('an external advance at command execution keeps the intermediate bookmark and invalidates the write', { skip: !HAS_JJ }, async t => {
  let external: string | undefined
  const { jj, id, op, query, preview, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (external || !argv.includes('bookmark') || !argv.includes('move')) return
    jj('bookmark', 'set', 'search', '-r', middle)
    external = op()
  })
  jj('bookmark', 'create', 'search')
  const base = id()
  jj('new', '-m', 'middle')
  const middle = id()
  jj('new', '-m', 'target')
  const { info, form } = await preview(query('advance', 'search', id()))
  assert.deepEqual(info.existing, [base])
  const result = await post(form)
  assert.ok(external)
  assert.equal(id('search'), middle)
  assert.equal(id(), form.head)
  assert.equal(op(), external)
  refused(result, 409, 'worktree-stale')
})

test('unrelated workspace progress does not retire a preview but a hidden target does', { skip: !HAS_JJ }, async t => {
  const { jj, run, add, id, op, get, query, preview, post } = fixture(t)
  jj('describe', '-m', 'temporary branch')
  const side = id()
  jj('new', 'root()', '-m', 'current')
  const review = add('review', 'root()')
  const { form } = await preview(query('bookmark', 'current', id()))
  run(review, 'new', '-m', 'unrelated')
  const other = id('review@')
  const result = await post(form)
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(id('current'), form.head)
  assert.equal(id('review@'), other)
  const params = query('bookmark', 'side', side)
  const old = await preview(params)
  jj('abandon', side)
  const before = op()
  refused(await get(params), 409, 'worktree-stale')
  refused(await post(old.form), 409, 'worktree-stale')
  assert.equal(id(), form.head)
  assert.equal(op(), before)
})

test('confirmation binds the action, name, revision, session identity and effective protection', { skip: !HAS_JJ }, async t => {
  const { jj, protect, id, op, query, preview, post } = fixture(t)
  jj('describe', '-m', 'parent')
  const parent = id()
  jj('new')
  const { form } = await preview(query('bookmark', 'stable', parent))
  const before = op()
  for (const change of [{ action: 'tag' }, { name: 'other' }, { target: form.head }, { head: parent }, { workspace: 'other' }]) {
    refused(await post({ ...form, ...change }), 409, 'worktree-stale')
  }
  protect('bookmarks(exact:"stable")')
  refused(await post(form), 409, 'worktree-stale')
  assert.equal(op(), before)
  assert.equal(id('bookmarks() | tags()'), '')
})

test('unsupported protection remains read-only and fails closed', { skip: !HAS_JJ }, async t => {
  const { protect, id, op, query, preview, post } = fixture(t)
  protect('latest(tags(), 1)')
  const before = op()
  const { form } = await preview(query('tag', 'release', id()), 'unknown')
  refused(await post(form), 409, 'worktree-protected')
  assert.equal(op(), before)
  assert.equal(id('tags()'), '')
})

test('a symbol in a bookmark protection rule is not assumed to be a literal name', { skip: !HAS_JJ }, async t => {
  const { home, id, op, add, query, preview, post } = fixture(t)
  add('review', 'root()')
  writeFileSync(join(home, 'jj.toml'), `[revset-aliases]\nmark = '"stable"'\n"immutable_heads()" = 'bookmarks(mark)'\n`)
  const before = op()
  const { form } = await preview(query('bookmark', 'stable', id('review@')), 'unknown')
  refused(await post(form), 409, 'worktree-protected')
  assert.equal(op(), before)
  assert.equal(id('bookmarks()'), '')
})

test('a command-specific protection change is caught before integration', { skip: !HAS_JJ }, async t => {
  const { home, id, op, add, query, preview, post } = fixture(t)
  add('review', 'root()')
  writeFileSync(join(home, 'jj.toml'), `[[--scope]]\n--when.commands = ["log", "describe"]\n[--scope.revset-aliases]\n"immutable_heads()" = 'bookmarks(exact:"stable")'\n`)
  const before = op()
  const { form } = await preview(query('bookmark', 'stable', id('review@')), 'unknown')
  refused(await post(form), 409, 'worktree-protected')
  assert.equal(op(), before)
  assert.equal(id('bookmarks()'), '')
})

test('a concurrent operation during integration never reports success or replays', { skip: !HAS_JJ }, async t => {
  let attempts = 0
  const { jj, id, query, preview, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (argv.includes('op') && argv.includes('integrate') && ++attempts === 1) jj('bookmark', 'create', 'other')
  })
  const { form } = await preview(query('bookmark', 'written', id()))
  refused(await post(form), 409, 'worktree-partial')
  assert.equal(attempts, 1)
  assert.equal(id('other'), form.target)
})

test('a failed read after creation reports an uncertain result without resubmitting', { skip: !HAS_JJ }, async t => {
  let writes = 0
  const { id, query, preview, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (argv.includes('op') && argv.includes('integrate')) writes++
    else if (writes) throw new Error('verification unavailable')
  })
  const { form } = await preview(query('bookmark', 'written', id()))
  refused(await post(form), 409, 'worktree-partial')
  assert.equal(writes, 1)
  assert.equal(id('written'), form.target)
})

test('missing names and option, remote or revset syntax cannot write a reference', { skip: !HAS_JJ }, async t => {
  const { repo, id, op, query, preview, post } = fixture(t)
  const target = id()
  const before = op()
  writeFileSync(join(repo, 'pending'), 'do not snapshot\n')
  for (const name of ['', '--ignore-immutable', 'topic@origin', 'a..b', 'x\ny', 'x") | all()']) {
    const { form } = await preview(query('bookmark', name, target), name ? 'invalid' : 'missing')
    refused(await post(form), 400, 'bad-request')
  }
  assert.equal(op(), before)
  assert.equal(id(), target)
  assert.equal(id('bookmarks() | tags()'), '')
})

test('a global naming preview applies only in its own scope', { skip: !HAS_JJ }, async t => {
  const { id, op, query, preview, post } = fixture(t)
  const { form } = await preview({ ...query('bookmark', 'reviewed', id()), scopeId: 'workspace' })
  const before = op()
  refused(await post({ ...form, scopeId: 'parent' }), 409, 'worktree-stale')
  assert.equal(op(), before)
  assert.equal((await post(form)).status, 200)
  assert.equal(id('reviewed'), form.target)
})

test('both routes require a declared scope, registered selections, one action and a full commit id', { skip: !HAS_JJ }, async t => {
  const { home, repo, id, op, query, get, preview, post } = fixture(t)
  const params = query('bookmark', 'safe', id())
  const { form } = await preview(params)
  const before = op()
  writeFileSync(join(repo, 'pending'), 'unrecorded\n')
  for (const invalid of [
    { target: '@' }, { target: params.target.slice(0, 12) }, { target: `${params.target} | @` },
    { action: 'delete' }, { selected: [] }, { selected: [repo, repo] },
  ]) {
    refused(await get({ ...params, ...invalid }), 400, 'bad-request')
    refused(await post({ ...form, ...invalid }), 400, 'bad-request')
  }
  for (const key of ['target', 'name', 'action'] as const) {
    refused(await get({ ...params, [key]: [params[key], params[key]] }), 400, 'bad-request')
  }
  for (const invalid of [
    { force: true }, { selected: repo }, { head: '@' }, { head: undefined }, { workspace: undefined },
    { fingerprint: undefined }, { name: 42 }, { target: undefined },
  ]) refused(await post({ ...form, ...invalid }), 400, 'bad-request')
  for (const scopeId of ['unknown', 'legacy']) {
    refused(await get({ ...params, scopeId }), 403, 'forbidden')
    refused(await post({ ...form, scopeId }), 403, 'forbidden')
  }
  refused(await get({ ...params, selected: [home] }), 400, 'not-a-repo')
  refused(await post({ ...form, selected: [home] }), 400, 'not-a-repo')
  assert.equal(op(), before)
  assert.equal(id(), form.head)
})

test('Git repositories reject Jujutsu naming requests', async t => {
  const { get, query, post } = fixture(t, 'git')
  const params = query('bookmark', 'topic', '1'.repeat(40))
  refused(await get(params), 400, 'bad-request')
  refused(await post({ ...params, head: params.target, workspace: 'default', fingerprint: 'a'.repeat(64) }), 400, 'bad-request')
})
