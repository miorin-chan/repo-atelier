/** Change dialogs share one preview. Protect the entire index even when only @ changes. */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { callJson, gitRaw, postJson, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

const options = { skip: !HAS_JJ }

function fixture(t: TestContext, vcs: 'colocated' | 'linked' = 'colocated') {
  const writes: string[] = []
  let inject: { after: string, run: () => void } | undefined
  const ctx = jujutsuFixture(t, vcs, ({ argv }) => {
    if (inject && writes.includes(inject.after)) {
      const interrupt = inject.run
      inject = undefined
      interrupt()
    }
    if (argv.includes('--ignore-working-copy')) return
    const command = argv.find(arg => ['log', 'new', 'describe', 'edit'].includes(arg))
    if (command) writes.push(command)
  })
  const { repo, env, routes, op, field, jj } = ctx
  const git = (...args: string[]) => gitRaw(repo, args, env)
  const story = join(repo, 'story')
  writeFileSync(story, '10\n')
  jj('describe', '-m', 'base')
  jj('new')
  writeFileSync(story, '20\n')
  jj('describe', '-m', 'recorded')
  const parent = field('commit_id', '@-')
  const endpoint = routes.find(r => r.path === '/api/vcs.change')!
  const get = (target?: string, action?: 'describe') => callJson(endpoint.fetch, route(endpoint.path, {
    scopeId: 'session', repo, selected: repo, head: field('commit_id'), ...(target && { target }), ...(action && { action }),
  }))
  const review = async (target?: string, action?: 'describe') => {
    const { status, body } = await get(target, action)
    assert.equal(status, 200, JSON.stringify(body))
    return { scopeId: 'session', repo, selected: [repo], workspace: body.workspace, head: body.head,
      ...(target && { target, fingerprint: body.fingerprint }) }
  }
  const post = (form: object) => postJson(endpoint.fetch, endpoint.path, form)
  const stage = () => git('update-index', '--add', '--cacheinfo', `100644,${git('rev-parse', ':story').trim()},index-only`)
  const state = () => ({ op: op(), head: field('commit_id'), git: git('show-ref', '--head'), index: git('ls-files', '--stage', '-z'),
    disk: readFileSync(story, 'utf8') })
  return { ...ctx, get, post, review, git, stage, state, parent, writes, interrupt(after: string, run: () => void) { inject = { after, run } } }
}

function refused(answer: { status: number, body: any }, code: string) {
  assert.deepEqual([answer.status, answer.body.error?.code], [409, code], JSON.stringify(answer.body))
}

test('the current and historical change previews both reject an unrelated index-only addition', options, async t => {
  const { get, parent, stage, state, writes } = fixture(t)
  stage()
  const before = state()
  refused(await get(), 'worktree-dirty')
  refused(await get(parent), 'worktree-dirty')
  assert.deepEqual(writes, [])
  assert.deepEqual(state(), before)
})

test('staging during a shared Git fetch is visible to the waiting Jujutsu writer', { ...options, timeout: 20_000 }, async t => {
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  t.after(() => gate.resolve())
  let writes = 0
  const { repo, home, jj, env, op, field, routes } = jujutsuFixture(t, 'colocated', ({ argv }) => {
    if (argv.includes('fetch')) {
      started.resolve()
      return gate.promise
    }
    if (!argv.includes('--ignore-working-copy') && (argv.includes('new') || argv.includes('log'))) writes++
  })
  const git = (...args: string[]) => gitRaw(repo, args, env)
  const post = (name: string, body: object) => {
    const url = `/api/vcs.${name}`
    return postJson(routes.find(r => r.path === url)!.fetch, url, { scopeId: 'session', repo, ...body })
  }
  const story = join(repo, 'story')
  writeFileSync(story, 'base')
  jj('new')
  git('init', '--bare', '--quiet', '-b', 'main', join(home, 'empty.git'))
  git('remote', 'add', 'local', join(home, 'empty.git'))
  mkdirSync(join(repo, '.dsh'), { recursive: true })
  const select = (vcs: string) => writeFileSync(join(repo, '.dsh', 'repositories.json'), JSON.stringify({ backends: [{ path: '.', vcs }] }))
  select('git')
  const fetch = post('fetch', { mode: 'manual', remote: 'local' })
  await Promise.race([started.promise, fetch.then(answer => assert.fail(JSON.stringify(answer)))])
  select('jujutsu')
  const form = { action: 'new', workspace: 'default', selected: [repo], head: field('commit_id') }
  const before = op()
  // The competing writer returns busy only after the other has reserved the
  // shared lock. The admitted request still has to wait for the fetch.
  const requests = [post('change', form), post('change', form)]
  try {
    refused(await Promise.race(requests), 'busy')
    writeFileSync(story, 'staged')
    git('add', 'story')
    writeFileSync(story, 'pending')
  } finally { gate.resolve() }
  assert.equal((await fetch).status, 200)
  assert.deepEqual((await Promise.all(requests)).map(r => r.body.error?.code).sort(), ['busy', 'worktree-dirty'])
  assert.deepEqual([writes, op(), git('show', ':story'), readFileSync(story, 'utf8')], [0, before, 'staged', 'pending'])
})

test('late staging blocks every change command before even its initial snapshot', options, async t => {
  const { review, parent, post, stage, state, writes } = fixture(t)
  const current = await review(), target = await review(parent)
  stage()
  const before = state()
  for (const form of [{ ...current, action: 'new' }, { ...target, action: 'new' }, { ...target, action: 'edit' },
    { ...target, action: 'merge' }, { ...target, action: 'describe', description: 'revised' }]) {
    refused(await post(form), 'worktree-dirty')
    assert.deepEqual(writes, [])
    assert.deepEqual(state(), before)
  }
})

test('a linked checkout rechecks its own index between snapshot and edit', options, async t => {
  const { review, parent, post, stage, state, interrupt, writes } = fixture(t, 'linked')
  const form = await review(parent)
  let staged: ReturnType<typeof state> | undefined
  interrupt('log', () => { stage(); staged = state() })
  refused(await post({ ...form, action: 'edit' }), 'worktree-dirty')
  assert.deepEqual(writes, ['log'])
  assert.deepEqual(state(), staged)
})

test('an out-of-date checkout with the same Git HEAD cannot start a child', options, async t => {
  const { get, post, state, jj, field, parent, repo, writes } = fixture(t)
  jj('--ignore-working-copy', 'new', '@-', '-m', 'different change')
  assert.equal(field('commit_id', '@-'), parent)
  const before = state()
  refused(await get(), 'worktree-stale')
  refused(await post({ scopeId: 'session', repo, selected: [repo], workspace: 'default', head: before.head, action: 'new' }), 'worktree-stale')
  assert.deepEqual(writes, [])
  assert.deepEqual(state(), before)
})

test('an occupied side descendant blocks rewriting its ancestor but permits using it as a parent', options, async t => {
  const { home, jj, parent, git, state, review, post, field, writes } = fixture(t)
  const current = field('commit_id')
  jj('new', '@-', '-m', 'side')
  jj('bookmark', 'create', 'busy', '-r', '@')
  jj('edit', current)
  git('worktree', 'add', '--quiet', join(home, 'outside'), 'busy')
  const busy = git('rev-parse', 'busy')
  const form = await review(parent)
  const before = state()
  refused(await post({ ...form, action: 'describe', description: 'revised' }), 'worktree-protected')
  assert.deepEqual(writes, [])
  assert.deepEqual(state(), before)
  const result = await post({ ...form, action: 'new' })
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(field('commit_id', '@-'), parent)
  assert.equal(git('rev-parse', 'busy'), busy)
  assert.equal(git('diff', '--cached', '--ita-invisible-in-index'), '')
})

test('recording new disk content expires an edit and reports the completed snapshot without replay', options, async t => {
  const { repo, review, parent, post, field, read, state, writes } = fixture(t)
  const form = { ...await review(parent), action: 'edit' }
  const change = field('change_id')
  writeFileSync(join(repo, 'story'), '60\n')
  const stale = await post(form)
  refused(stale, 'worktree-stale')
  assert.equal(stale.body.error.snapshotRecorded, true)
  assert.equal(field('change_id'), change)
  assert.equal(read('file', 'show', 'story'), '60')
  const updated = state()
  refused(await post(form), 'worktree-stale')
  assert.deepEqual(state(), updated)
  assert.deepEqual(writes, ['log'])
})

test('a verified snapshot remains disclosed if staging then prevents checkout verification', options, async t => {
  const { repo, review, parent, post, stage, interrupt, state, writes, read } = fixture(t)
  const form = { ...await review(parent), action: 'edit' }
  writeFileSync(join(repo, 'story'), '60\n')
  let staged: ReturnType<typeof state> | undefined
  interrupt('log', () => { stage(); staged = state() })
  const reply = await post(form)
  refused(reply, 'worktree-partial')
  assert.equal(reply.body.error.snapshotRecorded, true)
  assert.equal(read('file', 'show', 'story'), '60')
  assert.deepEqual(state(), staged)
  assert.deepEqual(writes, ['log'])
})

test('a new index entry during readback leaves the completed merge uncertain and is never overwritten', options, async t => {
  const { review, parent, post, parents, stage, interrupt, state, writes } = fixture(t)
  const form = { ...await review(parent), action: 'merge' }
  let staged: ReturnType<typeof state> | undefined
  interrupt('new', () => { stage(); staged = state() })
  refused(await post(form), 'worktree-partial')
  assert.deepEqual(parents(), [form.head, parent])
  assert.deepEqual(state(), staged)
  assert.deepEqual(writes, ['log', 'new'])
})

test('an isolated description preserves staging and unrecorded files, and cannot authorize a checkout', options, async t => {
  const { repo, jj, field, get, review, post, stage, git, state, writes } = fixture(t)
  const side = field('commit_id')
  jj('new', '@-', '-m', 'current')
  const generic = await review(side)
  stage()
  writeFileSync(join(repo, 'story'), '60\n')
  const before = state()
  const head = git('rev-parse', 'HEAD')
  const refs = () => git('for-each-ref', 'refs/heads', 'refs/tags', 'refs/remotes')
  const named = refs()
  refused(await get(side), 'worktree-dirty')
  const form = await review(side, 'describe')
  assert.deepEqual(form, generic)
  refused(await post({ ...form, action: 'edit' }), 'worktree-dirty')
  assert.deepEqual(state(), before)
  const result = await post({ ...form, action: 'describe', description: 'revised side' })
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(field('description', result.body.target), 'revised side')
  const after = state()
  assert.notEqual(after.op, before.op)
  assert.equal(after.head, before.head)
  assert.equal(after.index, before.index)
  assert.equal(after.disk, before.disk)
  assert.equal(git('rev-parse', 'HEAD'), head)
  assert.equal(refs(), named)
  assert.deepEqual(writes, [])
})

test('a named side branch still requires checkout protection to export its bookmark', options, async t => {
  const { jj, field, get, stage, state, writes } = fixture(t)
  const side = field('commit_id')
  jj('bookmark', 'create', 'side', '-r', '@')
  jj('new', '@-', '-m', 'current')
  stage()
  const before = state()
  refused(await get(side, 'describe'), 'worktree-dirty')
  assert.deepEqual(state(), before)
  assert.deepEqual(writes, [])
})
