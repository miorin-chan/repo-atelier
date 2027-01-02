import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { VcsError } from '../dist/core/errors.js'
import { createBackends, createHandlers, createWatchHub, type AtelierActivityEvent } from '../dist/node/index.js'
import { callJson, createFakeFs, createFakeSubprocess, git, postJson, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

/** Disable filesystem events to isolate the notifications produced by turns and writes. */
function fixture(t: TestContext, kind: 'jujutsu' | 'colocated') {
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const context = jujutsuFixture(t, kind)
  const { repo, env } = context
  let emit: (event: AtelierActivityEvent) => void
  const paths: string[] = []
  const host = {
    fs: createFakeFs(), subprocess: createFakeSubprocess({ env }),
    scopes: { get: () => ({ cwd: repo, kind: 'session' }), directories: () => [repo] },
    activity: { subscribe(listener: typeof emit) { emit = listener; return () => {} } },
    turns: { summary: () => ({ turn: 1, cwd: repo, total: paths.length, added: 1, deleted: 0, files: paths.map(path => ({ path })) }) },
  } as never
  const backends = createBackends(host)
  const rawBackend = backends.get('jujutsu')!
  const backend = rawBackend as typeof rawBackend & {
    snapshot: NonNullable<typeof rawBackend['snapshot']>
    recordSnapshot: NonNullable<typeof rawBackend['recordSnapshot']>
  }
  const snapshots = t.mock.method(backend, 'snapshot')
  const files = { directory: () => null, tree: async () => () => {} }
  const watchHub = createWatchHub(host, { signal: lifetime.signal, files })
  t.after(watchHub.attach())
  const { watch, snapshotImpact, recordSnapshot } = createHandlers(host, { backends, watchHub, signal: lifetime.signal })
  function finish(...roots: string[]) {
    paths.push(...roots.map(root => join(root, 'story')))
    emit({ kind: 'workspace-changed', scope: 'agent', turn: 1, seq: 1 })
    emit({ kind: 'turn-end', scope: 'agent', turn: 1 })
  }
  async function open(scopeId: string, worktree = [repo]) {
    const url = route('/api/vcs.watch', { scopeId, repo, worktree })
    const response = await watch(new Request(`http://localhost${url}`, { signal: lifetime.signal }))
    assert.equal(response.status, 200)
    const reader = response.body!.getReader()
    const frame = async () => {
      const { value, done } = await reader.read()
      assert.ok(!done)
      return new TextDecoder().decode(value)
    }
    assert.match(await frame(), /^event: ready/u)
    return async () => {
      const domains = new Set<string>()
      while (!domains.has('activity')) {
        const next = await frame()
        assert.match(next, /^event: invalidate/u)
        for (const domain of JSON.parse(next.split('data: ')[1]).domains) domains.add(domain)
      }
      return [...domains].sort()
    }
  }
  return { ...context, finish, open, backend, watchHub, snapshotImpact, recordSnapshot,
    calls: () => snapshots.mock.calls.map(call => call.arguments[0]) }
}

const options = { skip: !HAS_JJ, timeout: 15_000 }

for (const outcome of ['no-op', 'external change during no-op', 'recorded', 'partial failure'] as const) {
  test(`snapshot notifications for another panel's reading: ${outcome}`, options, async t => {
    const { repo, field, open, finish, backend, watchHub, snapshotImpact, recordSnapshot } = fixture(t, 'colocated')
    const changed = outcome === 'recorded' || outcome === 'partial failure'
    if (changed) writeFileSync(join(repo, 'story'), 'edit')
    const observer = await open('observer')
    const record = backend.recordSnapshot.bind(backend)
    t.mock.method(backend, 'recordSnapshot', async (...args: Parameters<typeof record>) => {
      const result = await record(...args)
      if (outcome === 'partial failure') throw new VcsError('worktree-partial', 'Verification failed after dispatch.')
      if (outcome === 'external change during no-op') watchHub.repositoryConfigChanged('observer', undefined)
      return result
    })
    const path = '/api/vcs.snapshot'
    const target = { scopeId: 'session', repo, head: field('commit_id') }
    const preview = await callJson(snapshotImpact, route(path, { ...target, selected: repo }))
    assert.equal(preview.status, 200, JSON.stringify(preview.body))
    const { workspace, fingerprint } = preview.body
    const answer = await postJson(recordSnapshot, path, { ...target, selected: [repo], workspace, fingerprint })
    if (outcome === 'partial failure') assert.deepEqual([answer.status, answer.body.error.code], [409, 'worktree-partial'])
    else assert.deepEqual([answer.status, answer.body.changed], [200, changed])
    // A turn outside this repository supplies a deterministic end marker without a timer.
    finish()
    assert.deepEqual(await observer(), changed ? ['activity', 'history', 'repositories', 'working']
      : outcome === 'no-op' ? ['activity'] : ['activity', 'repositories'])
  })
}

test('a turn completed before subscribing invalidates a stale colocated checkout without touching its index', options, async t => {
  const { repo, env, op, jj, field, open, finish, calls } = fixture(t, 'colocated')
  const path = join(repo, 'story')
  const put = (content: string) => writeFileSync(path, content)
  const run = (...args: string[]) => git(repo, args, env)
  put('base')
  jj('describe', '-m', 'base')
  jj('new')
  put('recorded')
  jj('describe', '-m', 'recorded')
  jj('--ignore-working-copy', 'new', '-m', 'stale')
  put('index-only')
  run('add', 'story')
  put('disk')
  const inspect = () => [op(), field('commit_id'), run('rev-parse', 'HEAD'), run('ls-files', '--stage'), readFileSync(path, 'utf8')]
  const before = inspect()
  finish(repo)
  const notified = await open('panel')
  const domains = await notified()
  assert.deepEqual(calls(), [])
  assert.deepEqual(inspect(), before)
  assert.equal(run('show', ':story'), 'index-only')
  assert.deepEqual(domains, ['activity', 'working'])
})

for (const primary of ['jujutsu', 'colocated'] as const) {
  test(`a ${primary} anchor and opposite linked workspace snapshot only the pure checkout once across panels`, options, async t => {
    const { repo, home, jj, run, open, finish, calls } = fixture(t, primary)
    const linked = join(home, 'linked')
    jj('workspace', 'add', primary === 'jujutsu' ? '--colocate' : '--no-colocate', '-r', 'root()', linked)
    const [pure, colocated] = primary === 'jujutsu' ? [repo, linked] : [linked, repo]
    const panels = await Promise.all(['sidebar', 'global'].map(id => open(id, [repo, linked])))
    for (const root of [pure, colocated]) writeFileSync(join(root, 'story'), 'pending')
    finish(repo, linked)
    const updates = await Promise.all(panels.map(read => read()))
    assert.deepEqual(calls(), [pure])
    for (const domains of updates) assert.ok(domains.includes('history'))
    const recorded = (root: string) => run(root, '--ignore-working-copy', '--at-op=@', 'file', 'list')
    assert.equal(recorded(pure), 'story')
    assert.equal(recorded(colocated), '')
  })
}

test('a colocated sibling edit invalidates every panel selecting it but leaves other workspaces alone', options, async t => {
  const { repo, home, jj, op, open, finish, calls } = fixture(t, 'jujutsu')
  const linked = join(home, 'linked')
  jj('workspace', 'add', '--colocate', '-r', 'root()', linked)
  const before = op()
  const sibling = await open('sibling', [linked])
  const both = await open('both', [repo, linked])
  const anchor = await open('anchor')
  writeFileSync(join(linked, 'story'), 'pending')
  finish(linked)
  assert.deepEqual(await sibling(), ['activity', 'working'])
  assert.deepEqual(await both(), ['activity', 'working'])
  assert.deepEqual(await anchor(), ['activity'])
  assert.deepEqual(calls(), [])
  assert.equal(op(), before)
})

test('a legacy Git preference keeps both Jujutsu subscriptions live without snapshotting', options, async t => {
  const { repo, op, open, finish, calls } = fixture(t, 'colocated')
  const before = op()
  const old = await open('sidebar')
  mkdirSync(join(repo, '.kanon'))
  writeFileSync(join(repo, '.kanon', 'repositories.json'), JSON.stringify({ backends: [{ path: '.', vcs: 'git' }] }))
  const current = await open('global')
  writeFileSync(join(repo, 'story'), 'pending')
  finish(repo)
  assert.deepEqual(await old(), ['activity', 'working'])
  assert.deepEqual(await current(), ['activity', 'working'])
  assert.deepEqual(calls(), [])
  assert.equal(op(), before)
})
