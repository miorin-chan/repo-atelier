/** A snapshot is an explicit session write. Observe all invariants through pinned reads. */
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { callJson, gitRaw, postJson, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

const path = '/api/vcs.snapshot'
const options = { skip: !HAS_JJ }

function fixture(t: TestContext, vcs: 'colocated' | 'linked' | 'jujutsu' | 'unborn' | 'clone' = 'colocated') {
  let attempts = 0
  let injecting: ((argv: string[]) => void) | undefined
  const context = jujutsuFixture(t, vcs === 'unborn' ? 'colocated' : vcs, ({ argv }) => {
    if (argv.includes('log') && argv.includes('@') && !argv.includes('--ignore-working-copy')) attempts++
    injecting?.(argv)
  })
  const { repo, routes, env, field, op, jj } = context
  const endpoint = routes.find(item => item.path === path)
  assert.ok(endpoint && endpoint.methods.includes('GET') && endpoint.methods.includes('POST'))
  const fetchRoute = endpoint.fetch
  const git = (...args: string[]) => gitRaw(repo, args, env)
  const put = (text: string) => writeFileSync(join(repo, 'story'), text)
  if (vcs !== 'unborn') {
    put('10\n')
    jj('describe', '-m', 'base')
    jj('new')
    put('20\n')
    jj('describe', '-m', 'recorded')
  }
  put('60\n')
  const stage = () => { put('30\n'); git('add', 'story'); put('60\n') }
  const query = () => ({ scopeId: 'session', repo, selected: repo, head: field('commit_id') })
  const get = (extra: Record<string, string | string[]> = {}) => callJson(fetchRoute, route(path,
    { scopeId: 'session', repo, selected: repo, head: extra.head ?? field('commit_id'), ...extra }))
  const preview = async () => {
    const { body, status } = await get()
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.head, field('commit_id'))
    assert.equal(body.changeId, field('change_id'))
    assert.match(body.fingerprint, /^[0-9a-f]{64}$/u)
    return { ...query(), selected: [repo], workspace: body.workspace, fingerprint: body.fingerprint }
  }
  const state = () => ({ op: op(), at: field('commit_id'), head: git('rev-parse', 'HEAD'), entries: git('ls-files', '--stage'),
    refs: git('for-each-ref'), disk: readFileSync(join(repo, 'story'), 'utf8') })
  return { ...context, git, put, stage, get, preview, post: (form: object) => postJson(fetchRoute, path, form),
    attempts: () => attempts, inject: (fn: typeof injecting) => { injecting = fn }, state }
}

function refused(answer: { status: number, body: any }, code: string, status = 409) {
  assert.deepEqual([answer.status, answer.body.error?.code], [status, code], JSON.stringify(answer.body))
}

test('recording in a clone keeps disk, Git HEAD and change id, then refuses replay and verifies a no-op', options, async t => {
  const { repo, state, preview, post, field, read, git, attempts } = fixture(t, 'clone')
  writeFileSync(join(repo, 'new'), 'new\n')
  git('add', '-N', 'new')
  const before = state(), id = field('change_id')
  const form = await preview()
  assert.deepEqual(state(), before)
  assert.equal(attempts(), 0)
  const result = await post(form)
  assert.equal(result.status, 200, JSON.stringify(result.body))
  const after = state()
  assert.notEqual(after.at, before.at)
  assert.notEqual(after.op, before.op)
  assert.deepEqual(result.body, { workspace: form.workspace, changeId: id, head: after.at, changed: true })
  assert.equal(read('file', 'show', 'story'), '60')
  assert.equal(read('file', 'show', 'new'), 'new')
  assert.equal(after.head, before.head)
  assert.equal(after.disk, before.disk)
  assert.equal(git('diff', '--cached', '--ita-invisible-in-index'), '')
  refused(await post(form), 'worktree-stale')
  assert.equal(attempts(), 1)
  assert.equal((await post(await preview())).body.changed, false)
  assert.deepEqual(state(), after)
})

for (const when of ['before preview', 'after preview', 'during confirmation'] as const) {
  test(`recording preserves content staged ${when}`, options, async t => {
    const { state, stage, git, get, preview, post, inject, attempts } = fixture(t, 'clone')
    const form = when === 'before preview' ? undefined : await preview()
    let expected: ReturnType<typeof state> | undefined
    const interrupt = () => { inject(undefined); stage(); expected = state() }
    if (when !== 'during confirmation') interrupt()
    else inject(argv => { if (argv.includes('ls-files')) interrupt() })
    refused(form ? await post(form) : await get(), 'worktree-dirty')
    assert.deepEqual(state(), expected)
    assert.equal(git('show', ':story'), '30\n')
    assert.equal(attempts(), 0)
  })
}

test('a late same-size disk edit expires the review without recording it', options, async t => {
  const { preview, put, state, post, attempts } = fixture(t)
  const form = await preview()
  put('61\n')
  const before = state()
  refused(await post(form), 'worktree-stale')
  assert.deepEqual(state(), before)
  assert.equal(attempts(), 0)
})

test('a stale checkout with unchanged Git parent cannot be implicitly repaired', options, async t => {
  const { jj, get, state, attempts, field } = fixture(t)
  const head = state().head.trim()
  jj('--ignore-working-copy', 'new', '@-', '-m', 'other change')
  assert.equal(field('commit_id', '@-'), head)
  const before = state()
  refused(await get(), 'worktree-stale')
  assert.deepEqual(state(), before)
  assert.equal(attempts(), 0)
})

test('a linked checkout uses its own lock', options, async t => {
  const { git, state, preview, post, attempts } = fixture(t, 'linked')
  const own = git('rev-parse', '--absolute-git-dir').trim()
  const before = state()
  const form = await preview()
  writeFileSync(join(own, 'index.lock'), 'busy', { flag: 'wx' })
  refused(await post(form), 'worktree-dirty')
  assert.equal(readFileSync(join(own, 'index.lock'), 'utf8'), 'busy')
  assert.deepEqual(state(), before)
  assert.equal(attempts(), 0)
})

test('an in-progress merge blocks recording even with a clean index', options, async t => {
  const { git, state, get } = fixture(t)
  const before = state()
  writeFileSync(join(git('rev-parse', '--absolute-git-dir').trim(), 'MERGE_HEAD'), before.head, { flag: 'wx' })
  refused(await get(), 'worktree-dirty')
  assert.deepEqual(state(), before)
})

test('an unborn checkout records untracked files without staging them', options, async t => {
  const { read, git, preview, post, attempts } = fixture(t, 'unborn')
  assert.equal(git('ls-files'), '')
  assert.equal((await post(await preview())).body.changed, true)
  assert.equal(read('file', 'show', 'story'), '60')
  assert.equal(git('diff', '--cached', '--ita-invisible-in-index'), '')
  assert.equal(attempts(), 1)
})

test('unimported refs and a mismatched Git checkout cannot trigger implicit import', options, async t => {
  const { git, state, get, attempts, field } = fixture(t)
  git('branch', 'external', 'HEAD')
  const before = state()
  refused(await get(), 'worktree-stale')
  assert.deepEqual(state(), before)
  git('update-ref', 'HEAD', field('commit_id'))
  const mismatched = state()
  refused(await get(), 'worktree-dirty')
  assert.deepEqual(state(), mismatched)
  assert.equal(attempts(), 0)
})

test('divergence after preview blocks inspection and confirmation without reconciling', options, async t => {
  const { repo, op, jj, preview, get, post, attempts } = fixture(t)
  const form = await preview()
  const base = op()
  jj('--ignore-working-copy', 'new', '-m', 'first')
  jj('--ignore-working-copy', `--at-op=${base}`, 'new', '-m', 'parallel')
  const heads = () => readdirSync(join(repo, '.jj', 'repo', 'op_heads', 'heads')).sort()
  const before = heads()
  assert.equal(before.length, 2)
  refused(await get({ head: form.head }), 'diverged')
  refused(await post(form), 'diverged')
  assert.deepEqual(heads(), before)
  assert.equal(attempts(), 0)
})

test('a descendant in an unselected workspace blocks the snapshot', options, async t => {
  const { add, state, get, attempts } = fixture(t)
  add('sibling', '@')
  const before = state()
  const answer = await get()
  refused(answer, 'worktree-protected')
  assert.deepEqual(answer.body.error.affectedWorkspaces, ['sibling'])
  assert.deepEqual(state(), before)
  assert.equal(attempts(), 0)
})

test('an unexpected operation after dispatch reports uncertainty without retry', options, async t => {
  const { inject, jj, attempts, preview, post, read } = fixture(t)
  const form = await preview()
  inject(argv => {
    if (attempts() && argv.includes('op')) {
      inject(undefined)
      jj('--ignore-working-copy', 'describe', '-m', 'concurrent')
    }
  })
  refused(await post(form), 'worktree-partial')
  assert.equal(read('file', 'show', 'story'), '60')
  assert.equal(attempts(), 1)
})

test('manual snapshots work from an outer session and a global workspace', options, async t => {
  const { repo, get, post, read, put, attempts } = fixture(t)
  for (const scopeId of ['parent', 'global']) {
    put(scopeId)
    const { status, body } = await get({ scopeId })
    assert.equal(status, 200, JSON.stringify(body))
    const { head, workspace, fingerprint } = body
    const saved = await post({ repo, scopeId, selected: [repo], head, workspace, fingerprint })
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    assert.equal(saved.body.changed, true)
    assert.equal(read('file', 'show', 'story'), scopeId)
  }
  assert.equal(attempts(), 2)
})

test('recording is scoped to the selected checkout, scope and discovery rules', options, async t => {
  const { repo, state, get, preview, post, attempts } = fixture(t)
  const before = state()
  refused(await get({ scopeId: 'legacy' }), 'forbidden', 403)
  refused(await get({ selected: [repo, repo] }), 'bad-request', 400)
  const form = await preview()
  refused(await post({ ...form, force: true }), 'bad-request', 400)
  refused(await post({ ...form, scopeId: 'workspace' }), 'worktree-stale')
  refused(await post({ ...form, worktree: repo }), 'forbidden', 403)
  refused(await post({ ...form, workspace: 'other' }), 'worktree-stale')
  mkdirSync(join(repo, '.kanon'), { recursive: true })
  writeFileSync(join(repo, '.kanon', 'repositories.json'), JSON.stringify({ backends: [{ path: '.', vcs: 'git' }] }))
  refused(await post(form), 'worktree-protected')
  assert.deepEqual(state(), before)
  assert.equal(attempts(), 0)
})

test('a non-colocated workspace cannot use the explicit Git-sharing route', options, async t => {
  const { get, op, attempts } = fixture(t, 'jujutsu')
  const before = op()
  refused(await get(), 'worktree-protected')
  assert.equal(op(), before)
  assert.equal(attempts(), 0)
})
