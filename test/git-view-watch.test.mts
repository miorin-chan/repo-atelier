import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'

import { createBackends, createWatchHub, type AtelierActivityEvent } from '../dist/node/index.js'
import type { FileListener, FileWatches } from '../dist/node/watch-files.js'
import { createFakeFs, createFakeSubprocess, git, nativeWatchProblem } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

async function events(response: Response, manual = false) {
  const reader = response.body!.getReader()
  async function frame(name: string) {
    const { value, done } = await reader.read()
    assert.ok(!done, 'unexpected end of stream')
    const [event, data] = new TextDecoder().decode(value).split('\n')
    assert.equal(event, `event: ${name}`)
    return JSON.parse(data.slice('data: '.length))
  }
  assert.deepEqual(await frame('ready'), manual ? { manual: true } : {})
  return {
    reader,
    next: () => frame('invalidate'),
    async until(domain: string) {
      const seen = new Set<string>()
      while (!seen.has(domain)) for (const name of (await frame('invalidate')).domains) seen.add(name)
      return seen
    },
  }
}

const request = () => new Request('http://localhost/api/vcs.watch')

/** Only the named events below are delivered, including failed membership checks. */
async function subscribe(t: TestContext, recheck: (signal: AbortSignal) => Promise<void>, refuseIndex = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const listeners = new Map<FileListener, string>()
  const dir = join('git', 'worktrees', 'selected')
  const files: FileWatches = {
    directory(path, listener) {
      if (refuseIndex && path === dir) return null
      listeners.set(listener, path)
      return () => { listeners.delete(listener) }
    },
    tree: async () => () => {},
  }
  const hub = createWatchHub({} as never, { files })
  const repo = { vcs: 'git', root: 'selected', backend: { gitDir: async () => dir } as never }
  const response = await hub.open({
    scopeId: 'panel', cwd: 'primary', repo, roots: ['selected'], common: 'git', client: 'same-window', request: request(),
    gitView: { anchor: 'primary', jjCommon: 'jj', recheck },
  })
  const stream = await events(response, refuseIndex)
  t.after(() => stream.reader.cancel())
  async function change(path: string, name: string) {
    for (const [listener, watched] of listeners) if (path === watched) listener('rename', name)
    t.mock.timers.tick(100)
    await setImmediate()
  }
  return { ...stream, dir, hub, listeners, change }
}

test('the temporary view observes only the selected index lock and does not suppress same-window updates', async t => {
  const { change, dir, hub, next } = await subscribe(t, async () => {})
  await change('git', 'index.lock')
  await change('git', 'HEAD')
  hub.repositoryConfigChanged('panel', 'same-window')
  t.mock.timers.tick(100)
  assert.deepEqual(await next(), { domains: ['repositories'] })
  for (const marker of ['index.lock', 'BISECT_START', 'BISECT_LOG', 'index']) {
    await change(dir, marker)
    assert.deepEqual(await next(), { domains: ['working'] })
  }
})

test('a replaced entry during an identity check queues one more check and retires the old observers', async t => {
  let checks = 0
  const pending = Promise.withResolvers<void>()
  const { change, reader, listeners, next } = await subscribe(t, async () => {
    if (++checks === 2) await pending.promise
    else if (checks === 3) throw new Error('revoked')
  })
  assert.equal(checks, 1)
  for (const root of ['selected', 'primary', 'selected']) {
    await change(root, '.jj')
    assert.deepEqual(await next(), { domains: ['repositories'] })
  }
  assert.equal(checks, 2)
  pending.resolve()
  assert.equal((await reader.read()).done, true)
  assert.equal(checks, 3)
  assert.equal(listeners.size, 0)
})

test('an unavailable index watcher reports manual refresh and revocation still closes a stalled stream', async t => {
  let current = true
  const { change, listeners, next, reader } = await subscribe(t, async () => {
    if (!current) throw new Error('revoked')
  }, true)
  await change('git', 'packed-refs') // leave the first event unread
  current = false
  await change('selected', '.git')
  assert.equal(listeners.size, 0)
  assert.deepEqual(await next(), { domains: ['working', 'history'] })
  assert.equal((await reader.read()).done, true)
})

test('an old colocated subscription never snapshots after its Git marker disappears', { skip: !HAS_JJ, timeout: 10_000 }, async t => {
  const { repo, env } = jujutsuFixture(t, 'colocated')
  let emit: (event: AtelierActivityEvent) => void
  let marker = true
  const fs = createFakeFs()
  const host = {
    fs: { ...fs, lstat: (path: string) => !marker && path === join(repo, '.git') ? undefined : fs.lstat(path) },
    scopes: { get: () => ({ cwd: repo, kind: 'session' }), directories: () => [repo] },
    subprocess: createFakeSubprocess({ env }),
    activity: { subscribe(listener: typeof emit) { emit = listener; return () => {} } },
  } as never
  const rawBackend = createBackends(host).get('jujutsu')!
  const backend = rawBackend as typeof rawBackend & { snapshot: NonNullable<typeof rawBackend['snapshot']> }
  const snapshots = t.mock.method(backend, 'snapshot', async () => {})
  const files = { directory: () => null, tree: async () => () => {} }
  const hub = createWatchHub(host, { files })
  t.after(hub.attach())
  const stream = await events(await hub.open({
    scopeId: 'panel', cwd: repo, roots: [repo], common: join(repo, '.jj', 'repo'), client: undefined,
    repo: { vcs: 'jujutsu', root: repo, backend }, request: request(),
  }))
  marker = false
  emit!({ scope: 'panel', kind: 'workspace-changed', turn: 1, seq: 1 })
  emit!({ scope: 'panel', kind: 'turn-end', turn: 1 })
  assert.ok((await stream.until('activity')).has('working'))
  assert.equal(snapshots.mock.callCount(), 0)
})

const noWatch = await nativeWatchProblem()
test('a linked Git view observes private locks, local edits and Jujutsu operations from the other workspace', {
  skip: !HAS_JJ || noWatch, timeout: 15_000,
}, async t => {
  const { repo, home, env, jj } = jujutsuFixture(t, 'colocated')
  const linked = join(home, 'linked')
  jj('workspace', 'add', '--colocate', '-r', 'root()', linked)
  const dir = git(linked, ['rev-parse', '--absolute-git-dir'], env)
  const before = readFileSync(join(linked, '.git'))
  const host = { fs: createFakeFs(), subprocess: createFakeSubprocess({ env }) } as never
  const hub = createWatchHub(host)
  t.after(hub.attach())
  const stream = await events(await hub.open({
    scopeId: 'panel', cwd: repo, roots: [linked], common: join(repo, '.git'), client: undefined,
    repo: { vcs: 'git', root: linked, backend: createBackends(host).get('git')! }, request: request(),
    gitView: { anchor: repo, jjCommon: join(repo, '.jj', 'repo'), recheck: async () => {} },
  }))
  // Production watchers are unref’d. Keep a bounded reader alive until the real events arrive.
  const deadline = setTimeout(() => { void stream.reader.cancel() }, 12_000)
  t.after(() => clearTimeout(deadline))
  writeFileSync(join(dir, 'index.lock'), 'locked', { flag: 'wx' })
  await stream.until('working')
  writeFileSync(join(linked, 'story'), 'new content')
  await stream.until('working')
  jj('--ignore-working-copy', 'new', '-m', 'primary')
  const seen = await stream.until('repositories')
  assert.ok(seen.has('history') && seen.has('working'))
  assert.equal(readFileSync(join(dir, 'index.lock'), 'utf8'), 'locked')
  assert.deepEqual(readFileSync(join(linked, '.git')), before)
})
