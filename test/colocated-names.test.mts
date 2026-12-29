import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { NameAction } from '../dist/core/protocol.js'
import { callJson, gitRaw, postJson, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

const options = { skip: !HAS_JJ }

function fixture(t: TestContext) {
  let snapshots = 0, writes = 0
  let inject: ((argv: string[]) => void) | undefined
  const context = jujutsuFixture(t, 'colocated', ({ argv }) => {
    if (argv.includes('log') && !argv.includes('--ignore-working-copy')) snapshots++
    if (argv.includes('integrate') || argv.includes('set') && !argv.includes('--ignore-working-copy')) writes++
    inject?.(argv)
  })
  const { repo, env, routes, jj, field, op } = context
  const name = routes.find(item => item.path === '/api/vcs.name')!
  const status = routes.find(item => item.path === '/api/vcs.status')!
  const git = (...args: string[]) => gitRaw(repo, args, env)
  const path = join(repo, 'story')
  writeFileSync(path, '10')
  jj('describe', '-m', 'base')
  jj('new')
  writeFileSync(path, '20')
  jj('describe', '-m', 'work')
  const stage = () => {
    writeFileSync(path, '30')
    git('add', 'story')
    writeFileSync(path, '60')
  }
  const checkout = () => ({ at: field('commit_id'), head: git('rev-parse', 'HEAD').trim(), refs: git('for-each-ref', 'refs/heads', 'refs/tags'),
    stages: git('ls-files', '--stage', '-z'), disk: readFileSync(path, 'utf8') })
  const state = () => ({ op: op(), ...checkout() })
  const query = (action: NameAction = 'tag', target = field('commit_id')) => ({ scopeId: 'session', repo, selected: [repo], action, target, name: 'stable' })
  const get = (params = query()) => callJson(name.fetch, route(name.path, params))
  const preview = async (params = query(), movesHead = true) => {
    const { body, status } = await get(params)
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.blocked, null)
    assert.equal(body.movesHead, movesHead)
    return { ...params, head: body.head, workspace: body.workspace, fingerprint: body.fingerprint }
  }
  const refresh = async () => {
    const before = state()
    const answer = await callJson(status.fetch, route(status.path, { scopeId: 'session', repo }))
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.equal(answer.body.workingCopy.commitId, before.at)
    assert.deepEqual(state(), before)
  }
  return { ...context, git, query, get, preview, post: (form: object) => postJson(name.fetch, name.path, form), stage, checkout, state, refresh,
    hook: (fn: typeof inject) => { inject = fn }, attempts: () => ({ snapshots, writes }) }
}

function refused(result: Awaited<ReturnType<typeof postJson>>, code: string) {
  assert.deepEqual([result.status, result.body.error?.code], [409, code], JSON.stringify(result.body))
}

for (const when of ['before preview', 'after preview', 'in rehearsal', 'after snapshot'] as const) {
  test(`a tag moving @ preserves Git content staged ${when}, including on refresh`, options, async t => {
    const { get, preview, post, stage, state, hook, attempts, git, refresh } = fixture(t)
    const form = when === 'before preview' ? undefined : await preview()
    let before: ReturnType<typeof state> | undefined
    const interrupt = () => { hook(undefined); stage(); before = state() }
    if (when === 'in rehearsal') hook(args => { if (args.includes('--no-integrate-operation')) interrupt() })
    else if (when === 'after snapshot') hook(args => { if (attempts().snapshots && args.includes('--ignore-working-copy')) interrupt() })
    else interrupt()
    refused(form ? await post(form) : await get(), 'worktree-dirty')
    assert.deepEqual(state(), before)
    assert.equal(git('show', ':story'), '30')
    await refresh()
    assert.deepEqual(attempts(), { snapshots: when === 'after snapshot' ? 1 : 0, writes: 0 })
  })
}

test('a tag cannot silently repair a stale checkout with the same Git parent', options, async t => {
  const { jj, get, state, attempts } = fixture(t)
  jj('--ignore-working-copy', 'new', '@-', '-m', 'other')
  const before = state()
  refused(await get(), 'worktree-stale')
  assert.deepEqual(state(), before)
  assert.deepEqual(attempts(), { snapshots: 0, writes: 0 })
})

test('an independent bookmark rehearsal cannot reconcile concurrent operation heads', options, async t => {
  const { repo, jj, op, hook, query, preview, post, attempts } = fixture(t)
  const form = await preview(query('bookmark'), false)
  const heads = () => readdirSync(join(repo, '.jj', 'repo', 'op_heads', 'heads')).sort()
  let before: string[] = []
  hook(args => {
    if (!args.includes('--no-integrate-operation')) return
    const base = op()
    jj('--ignore-working-copy', 'new', '-m', 'left')
    jj('--ignore-working-copy', `--at-op=${base}`, 'new', '-m', 'right')
    before = heads()
  })
  refused(await post(form), 'diverged')
  assert.equal(before.length, 2)
  assert.deepEqual(heads(), before)
  assert.deepEqual(attempts(), { snapshots: 0, writes: 0 })
})

test('a changed Git index at tag readback reports uncertainty without replaying the move', options, async t => {
  const { preview, post, hook, stage, git, refresh, attempts } = fixture(t)
  const form = await preview()
  hook(args => {
    if (attempts().writes && args.includes('op')) { hook(undefined); stage() }
  })
  refused(await post(form), 'worktree-partial')
  assert.equal(git('rev-parse', 'refs/tags/stable').trim(), form.target)
  assert.equal(git('show', ':story'), '30')
  await refresh()
  assert.deepEqual(attempts(), { snapshots: 1, writes: 1 })
})

test('a protected tag moves the real checkout and survives another staged edit and refresh', options, async t => {
  const { preview, post, git, op, read, field, stage, refresh, attempts } = fixture(t)
  const form = await preview()
  const { status, body } = await post(form)
  assert.equal(status, 200, JSON.stringify(body))
  assert.notEqual(body.head, form.head)
  assert.equal(field('commit_id'), body.head)
  assert.equal(field('commit_id', '@-'), form.head)
  assert.equal(git('rev-parse', 'refs/tags/stable').trim(), form.head)
  assert.equal(git('rev-parse', 'HEAD').trim(), form.head)
  assert.ok(read('debug', 'working-copy').includes(op()))
  stage()
  await refresh()
  refused(await post(form), 'worktree-stale')
  assert.equal(git('show', ':story'), '30')
  assert.deepEqual(attempts(), { snapshots: 1, writes: 1 })
})

test('ordinary bookmarks, advances and parent tags keep the staged checkout without a snapshot', options, async t => {
  const { query, preview, post, git, field, stage, checkout, refresh, attempts } = fixture(t)
  stage()
  const before = checkout()
  for (const action of ['bookmark', 'advance', 'tag'] as const) {
    const target = field('commit_id', action === 'advance' ? '@' : '@-')
    const result = await post(await preview(query(action, target), false))
    assert.equal(result.status, 200, JSON.stringify(result.body))
    assert.equal(field('commit_id', action === 'tag' ? 'tags()' : 'bookmarks()'), target)
    assert.deepEqual(checkout(), before)
    await refresh()
  }
  assert.equal(git('show', ':story'), '30')
  assert.deepEqual(attempts(), { snapshots: 0, writes: 3 })
})

test('a custom protected advance refuses a branch checked out in another Git worktree', options, async t => {
  const { home, env, jj, git, get, query, state } = fixture(t)
  jj('bookmark', 'create', 'stable', '-r', '@-')
  writeFileSync(env.JJ_CONFIG, `[revset-aliases]\n"immutable_heads()" = 'bookmarks(exact:"stable")'\n`)
  git('worktree', 'add', '--quiet', join(home, 'other'), 'stable')
  const before = state()
  refused(await get(query('advance')), 'worktree-protected')
  assert.deepEqual(state(), before)
})
