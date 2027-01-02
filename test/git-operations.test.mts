import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import type { OperationEntry, OperationQuery, OperationSelection, OperationView, RecoveryQuery } from '../dist/core/operations.js'
import { GitRunner } from '../dist/node/git/runner.js'
import { gitOperationDetail, gitOperations, previewGitRecovery, runGitRecovery } from '../dist/node/git/operations.js'
import { applyGitTestEnv, createFakeFs, createFakeSubprocess, git, initRepo } from './.helpers/host-harness.mts'

type GitOperationEntry = Extract<OperationEntry, { kind: 'git' }>

applyGitTestEnv()
const signal = new AbortController().signal
const page = { skip: 0, limit: 40 }
const topic = 'refs/heads/topic'

function fixture(t: TestContext, format: 'sha1' | 'sha256' | 'reftable' = 'sha1') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atelier-reflog-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run = (...args: string[]) => git(root, args)
  if (format === 'reftable') {
    run('init', '--ref-format=reftable', '-q', '-b', 'main')
    run('config', 'user.name', 'Test User')
    run('config', 'user.email', 'test@example.com')
  } else initRepo(root, { objectFormat: format })
  const runner = new GitRunner({ fs: createFakeFs(), subprocess: createFakeSubprocess() } as never)
  const commit = (text: string) => {
    writeFileSync(join(root, 'file'), `${text}\n`)
    run('add', 'file')
    run('commit', '-qm', text)
    return run('rev-parse', 'HEAD')
  }
  const list = async (query: Partial<OperationQuery> = {}) => {
    const result = await gitOperations(runner, root, { ...page, ...query }, signal)
    return { ...result, entries: result.entries as GitOperationEntry[] }
  }
  const detail = (key: OperationSelection, view: OperationView['view'], query: Partial<OperationView> = {}) =>
    gitOperationDetail(runner, root, { ...page, ...key, view, ...query }, signal)
  const preview = (input: RecoveryQuery) => previewGitRecovery(runner, root, input, signal)
  let writes = 0
  const recover = (input: RecoveryQuery, fingerprint: string) =>
    runGitRecovery(runner, root, { ...input, fingerprint }, signal, () => writes++)
  return { root, runner, run, commit, list, detail, preview, recover, writes: () => writes }
}

test('reset retains the true old id across reflog gaps, even for now-unreachable SHA-256 commits', async t => {
  const { root, run, commit, list, detail, preview, recover, writes } = fixture(t, 'sha256')
  assert.deepEqual((await list()).entries, [])
  const base = commit('first')
  const lost = commit('second')
  run('reset', '--hard', base)
  run('reflog', 'delete', 'HEAD@{1}')
  writeFileSync(join(root, 'file'), 'staged\n')
  run('add', 'file')
  appendFileSync(join(root, 'file'), 'dirty\n')
  const status = () => [run('symbolic-ref', 'HEAD'), run('rev-parse', 'HEAD'), run('write-tree'), readFileSync(join(root, 'file'), 'utf8')]
  const initial = status()
  const { entries: [entry, first], filters } = await list()
  assert.deepEqual(filters, ['HEAD', 'refs/heads/main'])
  assert.equal(entry.selector, 'HEAD@{0}')
  assert.match(entry.id, /^[a-f0-9]{64}$/u)
  assert.equal(entry.user, 'Test User <test@example.com>')
  assert.match(entry.description, /^reset:/u)
  assert.equal(entry.before, lost)
  assert.equal(entry.after, base)
  assert.equal(first.after, base)
  assert.equal(first.before, null)
  assert.equal((await detail(first, 'diff')).diff, '')
  await assert.rejects(detail(first, 'before'), { code: 'not-found' })
  assert.deepEqual((await list({ search: lost.toUpperCase() })).entries, [entry])
  const diff = await detail(entry, 'diff')
  assert.deepEqual([diff.from, diff.to], [lost, base])
  assert.match(diff.diff, /-second\n\+first/u)
  const graph = await detail(entry, 'before', { limit: 1 })
  assert.deepEqual(graph.commits, [{ sha: lost, parents: [base], subject: 'second' }])
  assert.equal(graph.next, 1)
  assert.deepEqual((await detail(entry, 'before', { skip: graph.next! })).commits, [{ sha: base, parents: [], subject: 'first' }])
  assert.equal((await detail(entry, 'after')).to, base)
  assert.equal((await detail(entry, 'compareBefore')).diff, diff.diff)
  assert.equal((await detail(entry, 'compareAfter')).diff, '')
  const input = { ...entry, action: 'branch' as const, name: 'save/lost', side: 'before' as const }
  const impact = await preview(input)
  assert.deepEqual([impact.name, impact.from, impact.to], ['save/lost', null, lost])
  assert.deepEqual(status(), initial)
  await assert.rejects(recover({ ...input, side: 'after' }, impact.fingerprint), { code: 'ref-stale' })
  assert.equal(writes(), 0)
  assert.deepEqual(await recover(input, impact.fingerprint), { action: 'branch', name: 'save/lost', to: lost })
  assert.equal(writes(), 1)
  await assert.rejects(recover(input, impact.fingerprint), { code: 'branch-exists' })
  assert.equal(run('rev-parse', 'save/lost'), lost)
  assert.deepEqual(status(), initial)
})

test('linked checkout reads its own HEAD and the common local and remote logs, with stable paging', async t => {
  const { root, runner, run, commit, list } = fixture(t)
  const first = commit('first')
  const second = commit('second')
  run('update-ref', '-m', 'tracking', 'refs/remotes/origin/main', second)
  const linked = join(root, 'linked')
  run('worktree', 'add', '-qb', 'topic', linked, first)
  git(linked, ['reset', '--hard', second])
  const read = async (input: Partial<OperationQuery> = {}) => {
    const result = await gitOperations(runner, linked, { ...page, ...input }, signal)
    return { ...result, entries: result.entries as GitOperationEntry[] }
  }
  const { entries: [head] } = await read()
  assert.match(head.description, /^reset:/u)
  assert.match((await list()).entries[0].description, /^commit:/u)
  const merged = await read({ filter: '*' })
  assert.deepEqual(new Set(merged.entries.map(row => row.ref)), new Set(['HEAD', topic, 'refs/heads/main', 'refs/remotes/origin/main']))
  assert.ok(merged.entries.every((row, i) => !i || row.time <= merged.entries[i - 1].time))
  const firstPage = await read({ filter: '*', limit: 2 })
  assert.equal(firstPage.next, 2)
  const rest = await read({ filter: '*', skip: firstPage.next!, anchor: firstPage.anchor })
  assert.deepEqual([...firstPage.entries, ...rest.entries], merged.entries)
  assert.equal(rest.next, null)
  assert.deepEqual((await read({ filter: '*', search: 'TRACKING' })).entries.map(row => row.ref), ['refs/remotes/origin/main'])
  const local = (await read({ filter: topic })).entries[0]
  assert.equal(local.before, first)
  await assert.rejects(previewGitRecovery(runner, linked, { ...local, action: 'moveBranch' as const, side: 'before' as const }, signal), { code: 'branch-in-use' })
  await assert.rejects(read({ filter: 'refs/heads/../../HEAD' }), { code: 'bad-request' })
  git(linked, ['reset', '--hard', first])
  await assert.rejects(read({ filter: '*', skip: 2, anchor: firstPage.anchor }), { code: 'ref-stale' })
})

test('a preview is invalidated by a log rewrite or a shifted selector even if the same commit remains', async t => {
  const { root, run, commit, list, preview, recover, writes } = fixture(t)
  const sha = commit('original')
  const input = { ...(await list()).entries[0], action: 'branch' as const, side: 'after' as const, name: 'save' }
  const { fingerprint } = await preview(input)
  const log = join(root, '.git/logs/HEAD')
  const line = readFileSync(log, 'utf8')
  appendFileSync(log, line)
  await assert.rejects(recover(input, fingerprint), { code: 'ref-stale' })
  const duplicate = { ...input, ...(await list()).entries[0] }
  const next = await preview(duplicate)
  writeFileSync(log, line + line.replace('original', 'modified'))
  await assert.rejects(recover(duplicate, next.fingerprint), { code: 'ref-stale' })
  assert.equal(writes(), 0)
  assert.equal(run('branch', '--list', 'save'), '')
  assert.equal(run('rev-parse', 'HEAD'), sha)
})

test('only idle local branches can move, including detached worktree reservations and symbolic aliases', async t => {
  const { root, run, commit, list, preview, recover, writes } = fixture(t)
  const first = commit('first')
  const second = commit('second')
  run('branch', 'topic', second)
  run('branch', '-f', 'topic', first)
  run('update-ref', 'refs/remotes/origin/topic', first)
  const move = async (filter: string) => ({ ...(await list({ filter })).entries[0], action: 'moveBranch' as const, side: 'after' as const })
  for (const filter of ['HEAD', 'refs/remotes/origin/topic']) await assert.rejects(preview(await move(filter)), { code: 'bad-request' })
  await assert.rejects(preview(await move('refs/heads/main')), { code: 'branch-in-use' })
  await assert.rejects(preview(await move(topic)), { code: 'bad-request' })
  const input = { ...await move(topic), side: 'before' as const }
  const { name, from, to, diff, fingerprint } = await preview(input)
  assert.deepEqual([name, from, to], ['topic', first, second])
  assert.match(diff, /file/u)
  const linked = join(root, 'linked')
  run('worktree', 'add', '-q', linked, 'topic')
  await assert.rejects(recover(input, fingerprint), { code: 'branch-in-use' })
  git(linked, ['switch', '-q', '--detach'])
  const marker = join(root, '.git/worktrees/linked/BISECT_START')
  writeFileSync(marker, 'topic\n')
  await assert.rejects(preview(input), { code: 'branch-in-use' })
  writeFileSync(marker, 'unrelated\n')
  run('symbolic-ref', 'refs/heads/alias', topic)
  await assert.rejects(preview(await move('refs/heads/alias')), { code: 'branch-invalid' })
  run('symbolic-ref', 'refs/heads/dangling', 'refs/heads/missing')
  await assert.rejects(preview({ ...input, action: 'branch' as const, name: 'dangling' }), { code: 'branch-exists' })
  await assert.rejects(preview({ ...input, action: 'branch' as const, name: '-bad' }), { code: 'branch-invalid' })
  assert.equal(writes(), 0)
  assert.equal(run('rev-parse', topic), first)
  const current = await preview(input)
  assert.deepEqual(await recover(input, current.fingerprint), { action: 'moveBranch', name: 'topic', to: second })
  assert.equal(run('rev-parse', topic), second)
  assert.equal(run('rev-parse', 'refs/remotes/origin/topic'), first)
  assert.equal(run('symbolic-ref', 'HEAD'), 'refs/heads/main')
  assert.equal(git(linked, ['rev-parse', 'HEAD']), first)
})

test('a concurrent branch update at publication wins the Git compare-and-swap', async t => {
  const { runner, root, run, commit, list, preview } = fixture(t)
  const first = commit('first')
  const second = commit('second')
  const intervening = commit('third')
  run('branch', 'topic', second)
  run('branch', '-f', 'topic', first)
  const input = { ...(await list({ filter: topic })).entries[0], action: 'moveBranch' as const, side: 'before' as const }
  const { fingerprint } = await preview(input)
  await assert.rejects(runGitRecovery(runner, root, { ...input, fingerprint }, signal, () => {
    run('update-ref', topic, intervening, first)
  }), { code: 'ref-stale' })
  assert.equal(run('rev-parse', topic), intervening)
})

test('a failed lock and a successful command followed by a symbolic replacement cannot report success', async t => {
  const { runner, root, run, commit, list, preview, recover } = fixture(t)
  const tip = commit('first')
  const input = { ...(await list()).entries[0], action: 'branch' as const, side: 'after' as const, name: 'save' }
  const { fingerprint } = await preview(input)
  writeFileSync(join(root, '.git/refs/heads/save.lock'), '')
  await assert.rejects(recover(input, fingerprint), { code: 'branch-failed' })
  assert.equal(run('branch', '--list', 'save'), '')
  const create = { ...input, name: 'other' }
  const impact = await preview(create)
  const execute = runner.run.bind(runner)
  runner.run = async (args, options) => {
    const result = await execute(args, options)
    if (args.includes('update-ref')) {
      assert.equal(result.exitCode, 0)
      run('symbolic-ref', 'refs/heads/other', 'refs/heads/main')
    }
    return result
  }
  await assert.rejects(recover(create, impact.fingerprint), { code: 'branch-failed' })
  assert.equal(run('rev-parse', 'refs/heads/other'), tip)
  assert.equal(run('symbolic-ref', 'refs/heads/other'), 'refs/heads/main')
})

test('a redirected log directory cannot receive a branch creation through a safe HEAD log', async t => {
  const { root, run, commit, list, preview, recover, writes } = fixture(t)
  commit('first')
  const input = { ...(await list()).entries[0], action: 'branch' as const, side: 'after' as const, name: 'redirect/save' }
  const { fingerprint } = await preview(input)
  symlinkSync(root, join(root, '.git/logs/refs/heads/redirect'), 'dir')
  await assert.rejects(recover(input, fingerprint), { code: 'branch-invalid' })
  assert.equal(writes(), 0)
  assert.equal(run('branch', '--list', 'redirect/save'), '')
  assert.equal(run('status', '--porcelain'), '')
})

test('a bounded tail keeps complete newest records, refuses symlinks and stops at corrupt lines', async t => {
  const { root, commit, list } = fixture(t)
  commit('first')
  const log = join(root, '.git/logs/HEAD')
  const line = readFileSync(log, 'utf8')
  writeFileSync(log, 'x'.repeat(5 * 1024 * 1024) + '\n' + line)
  const limited = await list()
  assert.equal(limited.truncated, true)
  assert.deepEqual(limited.entries.map(row => row.selector), ['HEAD@{0}'])
  writeFileSync(log, line + 'invalid\n' + line)
  assert.equal((await list()).entries.length, 1)
  renameSync(log, join(root, 'other'))
  symlinkSync(join(root, 'other'), log)
  await assert.rejects(list(), { code: 'not-found' })
})

test('reftable exposes after without turning an adjacent record into a recovery source', async t => {
  const probe = realpathSync(mkdtempSync(join(tmpdir(), 'atelier-reftable-')))
  t.after(() => rmSync(probe, { recursive: true, force: true }))
  if (spawnSync('git', ['init', '--ref-format=reftable', probe]).status !== 0) return t.skip('Git lacks reftable support')
  const { commit, list, preview, detail } = fixture(t, 'reftable')
  commit('first')
  const tip = commit('second')
  const { entries: [entry] } = await list()
  assert.equal(entry.after, tip)
  assert.equal(entry.before, null)
  assert.equal((await detail(entry, 'after')).commits.length, 2)
  await assert.rejects(preview({ ...entry, action: 'branch' as const, side: 'before' as const, name: 'save' }), { code: 'not-found' })
})
