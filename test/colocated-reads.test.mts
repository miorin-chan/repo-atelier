import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'

import { createBackends } from '../dist/node/index.js'
import { callJson, createFakeFs, createFakeSubprocess, gitRaw, postJson, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

function fixture(...args: Parameters<typeof jujutsuFixture>) {
  const context = jujutsuFixture(...args)
  const { repo, routes, env } = context
  const params = { scopeId: 'session', repo }
  const get = (name: string, query: Record<string, string> = {}) => {
    const path = `/api/vcs.${name}`
    return callJson(routes.find(item => item.path === path)!.fetch, route(path, { ...params, ...query }))
  }
  const remove = (path: string) => postJson(routes.find(item => item.path === '/api/vcs.files')!.fetch, '/api/vcs.files',
    { ...params, action: 'delete', paths: [path], ask: 'unrecorded' })
  const put = (text: string) => writeFileSync(join(repo, 'story'), text)
  const git = (...argv: string[]) => gitRaw(repo, argv, env)
  return { ...context, get, remove, put, git }
}

const target = { scope: 'commit', rev: '@', path: 'story' }

for (const kind of ['colocated', 'linked'] as const) {
  test(`${kind} refresh and cold @ browsing preserve a stale checkout and its index`, { skip: !HAS_JJ }, async t => {
    const commands: string[][] = []
    const { repo, get, jj, field, op, put, git } = fixture(t, kind, ({ argv }) => commands.push(argv))
    put('10\n')
    jj('describe', '-m', 'base')
    jj('new')
    put('20\n')
    jj('describe', '-m', 'recorded')
    jj('--ignore-working-copy', 'new', '-m', 'stale')
    put('30\n')
    git('add', 'story')
    put('60\n')
    const state = () => [git('rev-parse', 'HEAD'), git('ls-files', '--stage'), readFileSync(join(repo, 'story'), 'utf8'), field('commit_id'), op()]
    const before = state()
    assert.deepEqual([git('show', 'HEAD:story'), git('show', ':story'), before[2]], ['10\n', '30\n', '60\n'])
    const read = async (name: string, query = {}) => {
      const { status, body } = await get(name, query)
      assert.equal(status, 200, `${name} ${JSON.stringify(body)}`)
      return body
    }
    const initial = await read('status', { readOnly: '1' })
    assert.equal((await read('file', target)).text, '20\n')
    assert.equal((await read('commit', { sha: '@' })).commit.sha, before[3])
    await read('commit', { sha: before[3] })
    await read('log')
    await read('diff', target)
    await read('tree', { ...target, path: '' })
    await read('compare', { ...target, baseScope: 'commit', baseRev: '@' })
    await read('tree-search', { ...target, query: 'story' })
    assert.equal((await read('content-search', { ...target, query: '20' })).files.length, 1)
    const refreshed = await read('status')
    assert.deepEqual(state(), before)
    for (const status of [initial, refreshed]) {
      assert.equal(status.workingCopy.colocated, true)
      assert.equal(status.workingCopy.commitId, before[3])
    }
    for (const argv of commands) {
      assert.ok(argv.includes('--ignore-working-copy') && argv.some(arg => arg.startsWith('--at-op=')), argv.join(' '))
    }
  })
}

test('current and fixed reads refuse a fork without reconciling it', { skip: !HAS_JJ }, async t => {
  const { repo, get, jj, field, op } = fixture(t, 'colocated')
  const base = op()
  jj('new', '-m', 'first')
  const sha = field('commit_id')
  jj(`--at-op=${base}`, 'new', '-m', 'parallel')
  const heads = () => readdirSync(join(repo, '.jj', 'repo', 'op_heads', 'heads')).sort()
  const before = heads()
  assert.equal(before.length, 2)
  for (const result of [await get('status', { readOnly: '1' }), await get('status'), await get('log'),
    await get('log', { worktree: repo }), await get('commit', { sha }), await get('file', target)]) {
    assert.deepEqual([result.status, result.body.error?.code], [409, 'diverged'])
  }
  assert.deepEqual(heads(), before)
})

test('file metadata and raw text come from one operation even if @ advances', { skip: !HAS_JJ }, async t => {
  const { get, jj, put, op } = fixture(t, 'colocated', ({ argv }) => {
    if (argv.includes('show')) {
      put('late\n')
      jj('describe', '-m', 'concurrent')
    }
  })
  put('recorded \n\n')
  jj('describe', '-m', 'first')
  const before = op()
  const { status, body } = await get('file', target)
  assert.notEqual(op(), before)
  assert.equal(status, 200)
  assert.equal(body.text, 'recorded \n\n')
})

test('a cancelled cold read still reaches the pinned file command after GC', { skip: !HAS_JJ }, async t => {
  const controller = new AbortController()
  let cancelled = false
  const { repo, routes, op, jj, put } = fixture(t, 'colocated', async ({ argv, signal }) => {
    if (!argv.includes('show')) return
    // Run with node --expose-gc --test to force collection between subprocesses.
    await setImmediate()
    globalThis.gc?.()
    controller.abort()
    cancelled = signal?.aborted === true
    signal?.throwIfAborted()
  })
  put('recorded')
  jj('describe', '-m', 'recorded')
  put('pending')
  const before = op()
  const file = routes.find(item => item.path === '/api/vcs.file')!
  const url = route(file.path, { scopeId: 'session', repo, ...target })
  await assert.rejects(file.fetch(new Request(`http://localhost${url}`, { signal: controller.signal })), { name: 'AbortError' })
  assert.ok(cancelled)
  assert.equal(op(), before)
})

test('selected workspace heads and history share an operation across a concurrent rewrite', { skip: !HAS_JJ }, async t => {
  const { repo, get, jj, field } = fixture(t, 'colocated', ({ argv }) => {
    if (argv.includes('log') && !argv.includes('op')) jj('describe', '-m', 'changed during history read')
  })
  jj('describe', '-m', 'initial')
  const head = field('commit_id')
  const { status, body } = await get('log', { worktree: repo })
  assert.notEqual(field('commit_id'), head)
  assert.equal(status, 200)
  assert.deepEqual(body.worktreeHeads, [{ path: repo, head }])
  assert.equal(body.commits[0].sha, head)
  assert.ok(!Object.hasOwn(body, 'operation'))
})

test('a new Git marker excludes a pending standalone snapshot, and an unreadable marker fails closed', { skip: !HAS_JJ }, async t => {
  const { repo, env } = fixture(t, 'jujutsu')
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const fs = createFakeFs()
  let marker = 'absent'
  let snapshots = 0
  const backend = createBackends({
    fs: { ...fs, async lstat(path: string) {
      if (path === join(repo, '.git')) {
        if (marker === 'unknown') throw new Error('marker unavailable')
        if (marker === 'present') return { type: 'file' }
      }
      return fs.lstat(path)
    } },
    subprocess: createFakeSubprocess({ env, beforeSpawn({ argv }) {
      if (!argv.includes('--ignore-working-copy')) {
        snapshots++
        started.resolve()
        return gate.promise
      }
    } }),
  } as never).get('jujutsu')!
  const signal = AbortSignal.timeout(5_000)
  const pending = backend.snapshot!(repo, signal)
  try {
    await started.promise
    marker = 'present'
    await backend.snapshot!(repo, signal)
    assert.equal((await backend.status(repo, signal)).workingCopy?.colocated, true)
    await backend.log(repo, { ref: '@', limit: 10, skip: 0 }, signal)
  } finally {
    gate.resolve()
    await pending
  }
  marker = 'unknown'
  await assert.rejects(backend.snapshot!(repo, signal), /marker unavailable/u)
  assert.equal(snapshots, 1)
})

test('colocated file checks protect later edits and allow verified entries without snapshotting', { skip: !HAS_JJ }, async t => {
  const { repo, jj, op, remove, put } = fixture(t, 'colocated')
  put('saved\n')
  jj('describe', '-m', 'recorded')
  const before = op()
  put('pending\n')
  const refused = await remove('story')
  assert.deepEqual([refused.status, refused.body.error?.code], [409, 'worktree-dirty'])
  assert.equal(readFileSync(join(repo, 'story'), 'utf8'), 'pending\n')
  put('saved\n')
  writeFileSync(join(repo, 'other'), 'pending\n')
  assert.equal((await remove('other')).body.outcome, 'confirm')
  assert.equal((await remove('story')).body.outcome, 'done')
  assert.equal(op(), before)
})

test('an unrelated staged addition or a stale checkout prevents file removal even if recorded bytes match', { skip: !HAS_JJ }, async t => {
  const { repo, jj, op, remove, put, git } = fixture(t, 'colocated')
  put('saved')
  jj('describe', '-m', 'recorded')
  writeFileSync(join(repo, 'other'), 'only staged')
  git('add', 'other')
  const before = op()
  const index = git('ls-files', '--stage', '-z')
  assert.equal((await remove('story')).body.error?.code, 'worktree-dirty')
  assert.deepEqual([op(), git('ls-files', '--stage', '-z')], [before, index])
  git('rm', '--cached', 'other')
  jj('--ignore-working-copy', 'describe', '-m', 'same parent and tree')
  const stale = op()
  assert.equal((await remove('story')).body.error?.code, 'worktree-stale')
  assert.deepEqual([op(), readFileSync(join(repo, 'story'), 'utf8')], [stale, 'saved'])
})

test('a malformed file record cannot turn a tracked file into an unrecorded entry', { skip: !HAS_JJ }, async t => {
  const { env, repo, jj, op, remove, put } = fixture(t, 'colocated')
  put('saved\n')
  jj('describe', '-m', 'recorded')
  const before = op()
  writeFileSync(env.JJ_CONFIG, `[template-aliases]\n'json(x)' = '"broken"'\n`)
  const { status, body } = await remove('story')
  assert.deepEqual([status, body.error?.code], [409, 'worktree-protected'])
  assert.equal(readFileSync(join(repo, 'story'), 'utf8'), 'saved\n')
  assert.equal(op(), before)
})
