import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { callJson, gitRaw, postJson, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

const view = 'git-readonly'
const reads = new Set(['status', 'untracked', 'diff', 'file', 'log', 'commit', 'refs', 'tree', 'tree-search', 'content-search', 'watch'])
type Params = Record<string, string | string[]>

function fixture(t: TestContext, kind: 'colocated' | 'jujutsu' | 'git' = 'colocated', before?: (argv: string[]) => void) {
  const commands: string[][] = []
  const context = jujutsuFixture(t, kind, ({ argv }) => {
    commands.push(argv)
    before?.(argv)
  })
  const { repo, env, routes } = context
  const target = { scopeId: 'session', repo }
  const endpoint = (name: string) => routes.find(r => r.path === `/api/vcs.${name}`)!
  const get = (name: string, params: Params = {}) => {
    const { path, fetch } = endpoint(name)
    return callJson(fetch, route(path, { ...target, ...params }))
  }
  const read = async (name: string, params: Params = {}) => {
    const { status, body } = await get(name, { view, ...params })
    assert.equal(status, 200, `${name} ${JSON.stringify(body.error)}`)
    return body
  }
  const git = (...args: string[]) => gitRaw(repo, args, env)
  const put = (text: string) => writeFileSync(join(repo, 'story'), `${text}\n`)
  return { ...context, target, endpoint, commands, get, read, git, put }
}

function rejected({ status, body }: { status: number; body: any }, expected: number, code: string, label: string) {
  assert.deepEqual([status, body.error?.code], [expected, code], label)
}

test('unsupported reads, ambiguous targets and POSTs marked in either URL or JSON stop before running a command', async t => {
  const { routes, get, target, commands, repo, git, put } = fixture(t, 'git')
  put('untracked')
  for (const { path, methods, fetch } of routes) {
    const name = path.slice('/api/vcs.'.length)
    if (methods.includes('GET') && !reads.has(name)) rejected(await get(name, { view }), 403, 'forbidden', `GET ${name}`)
    if (methods.includes('POST')) {
      const body = { ...target, scope: 'untracked', path: 'story' }
      rejected(await postJson(fetch, route(path, { view }), body), 403, 'forbidden', `POST ${name} query`)
      rejected(await postJson(fetch, path, { ...body, view }), 403, 'forbidden', `POST ${name} body`)
    }
  }
  for (const params of [{ view: '' }, { view: 'git' }, { view: [view, view] }, { scopeId: ['session', 'session'] },
    { repo: [repo, repo] }, { worktree: [repo, repo] }] as Params[]) {
    rejected(await get('status', { view, ...params }), 400, 'bad-request', JSON.stringify(params))
  }
  assert.deepEqual(commands, [])
  assert.equal(git('ls-files', '--stage'), '')
  rejected(await get('status', { view }), 403, 'forbidden', 'pure Git')
})

test('viewing staged, unstaged and untracked versions preserves the recorded Jujutsu and Git state', { skip: !HAS_JJ }, async t => {
  const { repo, put, jj, git, field, op, get, read, commands } = fixture(t)
  put('10')
  jj('describe', '-m', 'base')
  jj('new')
  put('20')
  jj('describe', '-m', 'recorded')
  put('30')
  git('add', 'story')
  put('60')
  mkdirSync(join(repo, 'drafts'))
  writeFileSync(join(repo, 'drafts/note'), 'draft\n')
  mkdirSync(join(repo, '.kanon'))
  const config = join(repo, '.kanon/repositories.json')
  writeFileSync(config, JSON.stringify({ scanDirectories: [], repositories: [] }))
  const state = () => ({
    head: git('rev-parse', 'HEAD').trim(), refs: git('show-ref'), index: readFileSync(join(repo, '.git/index')),
    stages: git('ls-files', '--stage', '-z'), disk: readFileSync(join(repo, 'story')), config: readFileSync(config),
    recorded: field('commit_id'), operation: op(),
  })
  const before = state()
  const status = await read('status')
  assert.equal(status.vcs, 'git')
  assert.equal(status.repo.path, repo)
  assert.equal(status.gitUpdate, 'staged')
  assert.equal(status.capabilities.staging, true)
  for (const key of ['stageOps', 'sync', 'fileEdit', 'branchSwitch', 'branchOps', 'tagOps', 'commitOps', 'stashOps',
    'worktreeCreate', 'worktreeRemove', 'worktreeForget', 'snapshots', 'ignoredFiles']) assert.equal(status.capabilities[key], false, key)
  assert.equal(status.capabilities.operationHistory, undefined)
  assert.ok(!Object.hasOwn(status, 'stageHistory') && !Object.hasOwn(status, 'fingerprint'))
  assert.equal(status.groups.staged[0].path, 'story')
  assert.equal(status.groups.unstaged[0].path, 'story')
  assert.equal((await read('untracked', { path: 'drafts/' })).entries[0].path, 'drafts/note')
  const index = git('rev-parse', ':story').trim()
  for (const [scope, path, lines] of [['staged', 'story', ['-10', '+30']], ['unstaged', 'story', ['-30', '+60']],
    ['untracked', 'drafts/note', ['+draft']]] as const) {
    const diff = await read('diff', { scope, path })
    assert.deepEqual(diff.hunks.flatMap((h: { lines: string[] }) => h.lines), lines)
    assert.ok(!Object.hasOwn(diff, 'lineStaging') && !Object.hasOwn(diff, 'fingerprint'))
    if (scope !== 'untracked') assert.equal(diff.indexOid, index)
  }
  const commit = { scope: 'commit', rev: before.head }
  assert.equal((await read('file', { ...commit, path: 'story' })).text, '10\n')
  assert.equal((await read('file', { scope: 'index', path: 'story' })).text, '30\n')
  assert.equal((await read('file', { scope: 'worktree', path: 'story' })).text, '60\n')
  assert.equal((await read('tree', commit)).entries[0].path, 'story')
  assert.deepEqual((await read('tree-search', { scope: 'worktree', query: 'note' })).matches, ['drafts/note'])
  assert.equal((await read('content-search', { scope: 'worktree', query: 'draft' })).files[0].path, 'drafts/note')
  for (const ref of ['HEAD', 'all']) {
    const page = await read('log', { ref })
    assert.deepEqual(page.commits.map((entry: { sha: string }) => entry.sha), [before.head])
    assert.ok(!Object.hasOwn(page, 'stashes'))
  }
  assert.equal((await read('commit', { sha: before.head })).commit.sha, before.head)
  assert.equal((await read('refs', { kind: 'branch' })).head, before.head)
  assert.ok(!commands.some(argv => argv.some(arg => ['fetch', 'push', 'ls-remote', 'snapshot'].includes(arg))))
  assert.equal((await get('file', { scope: 'commit', rev: '@', path: 'story' })).body.text, '20\n')
  assert.deepEqual(state(), before)
})

test('snapshot checks follow the authorized repository entry and never its sibling preview', { skip: !HAS_JJ }, async t => {
  const { repo, home, env, jj, git, put, get, read, target, endpoint } = fixture(t)
  const worktree = join(home, 'sibling')
  jj('workspace', 'add', '--colocate', '-r', 'root()', worktree)
  put('main')
  git('add', 'story')
  writeFileSync(join(worktree, 'story'), 'other\n')
  gitRaw(worktree, ['add', 'story'], env)
  const file = { scope: 'index', path: 'story' }
  const sibling = await read('status', { worktree })
  assert.equal(sibling.repo.path, worktree)
  assert.equal(sibling.gitUpdate, 'unavailable')
  const { viewKey } = sibling
  assert.ok(viewKey)
  assert.equal((await read('file', { ...file, worktree, viewKey })).text, 'other\n')
  rejected(await get('file', { ...file, view, viewKey }), 400, 'not-a-repo', 'using sibling identity at anchor')
  assert.equal((await read('file', { ...file, scopeId: 'workspace' })).text, 'main\n')
  for (const scopeId of ['workspace', 'parent', 'global']) {
    assert.equal((await read('status', { scopeId })).gitUpdate, 'staged')
  }
  assert.equal((await read('status', { scopeId: 'legacy' })).gitUpdate, 'unavailable')
  const { path, fetch } = endpoint('watch')
  const url = route(path, { ...target, view, worktree, viewKey })
  const response = await fetch(new Request(`http://localhost${url}`))
  await response.body?.cancel()
  assert.equal(response.status, 200)
  const multiple = await fetch(new Request(`http://localhost${route(path, { ...target, view, worktree: [worktree, repo] })}`))
  assert.equal(multiple.status, 400)
  assert.equal((await multiple.json()).error.code, 'bad-request')
})

test('an external restage invalidates the second comparison until both sides use the new index', { skip: !HAS_JJ }, async t => {
  const { get, read, jj, git, put } = fixture(t)
  put('10')
  jj('describe', '-m', 'base')
  jj('new')
  put('30')
  git('add', 'story')
  put('60')
  const { viewKey, indexVersion } = await read('status')
  assert.ok(viewKey && indexVersion)
  const file = { path: 'story', viewKey, indexVersion }
  assert.deepEqual((await read('diff', { ...file, scope: 'staged' })).hunks[0].lines, ['-10', '+30'])
  put('40')
  git('add', 'story')
  put('60')
  rejected(await get('diff', { ...file, view, scope: 'unstaged' }), 409, 'stale-diff', 'restaged between comparisons')
  const next = await read('status', { viewKey })
  assert.notEqual(next.indexVersion, indexVersion)
  const fresh = { ...file, indexVersion: next.indexVersion }
  assert.deepEqual((await read('diff', { ...fresh, scope: 'staged' })).hunks[0].lines, ['-10', '+40'])
  assert.deepEqual((await read('diff', { ...fresh, scope: 'unstaged' })).hunks[0].lines, ['-40', '+60'])
})

test('changing the local branch set invalidates the next page even with the same HEAD', { skip: !HAS_JJ }, async t => {
  const { get, read, jj, git } = fixture(t)
  jj('new', '-m', 'next')
  jj('new')
  const page = await read('log', { ref: 'all', limit: '1' })
  assert.ok(page.historyVersion)
  const more = { ref: 'all', skip: String(page.nextSkip), historyVersion: page.historyVersion, viewKey: page.viewKey }
  assert.equal((await read('log', more)).commits[0].sha, git('rev-parse', 'HEAD^').trim())
  git('branch', 'new-tip', 'HEAD')
  rejected(await get('log', { ...more, view }), 409, 'ref-stale', 'changed branch set before paging')
})

test('an invalid repository config during a read closes the old view without enabling Git writes', { skip: !HAS_JJ }, async t => {
  let changeConfig = false
  const { repo, get, read, jj, git, put, target, endpoint, commands } = fixture(t, 'colocated', argv => {
    if (!changeConfig || !argv.includes('status')) return
    changeConfig = false
    mkdirSync(join(repo, '.kanon'))
    writeFileSync(join(repo, '.kanon/repositories.json'), JSON.stringify({ backends: [{ path: '.', vcs: 'git' }] }))
  })
  put('base')
  jj('describe', '-m', 'base')
  jj('new')
  const probe = await read('status', { probe: '1' })
  assert.deepEqual(Object.keys(probe).sort(), ['repo', 'viewKey'])
  assert.ok(!commands.some(argv => argv.includes('status') || argv.includes('diff')))
  const { viewKey } = probe
  assert.equal((await read('status', { viewKey })).gitUpdate, 'ready')
  changeConfig = true
  rejected(await get('status', { view, viewKey }), 400, 'not-a-repo', 'config changed during read')
  assert.equal(changeConfig, false)
  writeFileSync(join(repo, '.kanon/repositories.json'), JSON.stringify({ scanDirectories: [], repositories: [] }))
  const fresh = await read('status')
  assert.notEqual(fresh.viewKey, viewKey)
  assert.equal(fresh.gitUpdate, 'ready')
  put('edited')
  assert.notEqual((await get('status')).body.capabilities.stageOps, true)
  const change = { scope: 'unstaged', path: 'story' }
  const { path, fetch } = endpoint('stage')
  rejected(await postJson(fetch, path, { ...target, ...change, viewKey }), 403, 'forbidden', 'view identity without mode')
  assert.equal(git('show', ':story'), 'base\n')
  rejected(await postJson(fetch, path, { ...target, ...change }), 409, 'staging-unsupported', 'colocated staging')
  assert.equal(git('show', ':story'), 'base\n')
})

test('plain Git still supports staging and operation details', async t => {
  const { git, put, get, endpoint, target } = fixture(t, 'git')
  put('base')
  git('add', 'story')
  git('commit', '-m', 'base')
  put('edited')
  assert.equal((await get('status')).body.capabilities.stageOps, true)
  const change = { scope: 'unstaged', path: 'story' }
  assert.equal((await get('diff', change)).body.lineStaging, true)
  const { path, fetch } = endpoint('stage')
  assert.equal((await postJson(fetch, path, { ...target, ...change })).status, 200)
  assert.equal(git('show', ':story'), 'edited\n')
  const { id, selector } = (await get('operations')).body.entries[0]
  assert.equal((await get('operation', { id, selector, view: 'diff' })).status, 200)
})

test('unmerged stages, a Git operation and an index lock block update hints without blocking inspection', { skip: !HAS_JJ }, async t => {
  const { repo, env, jj, op, put, git, read } = fixture(t)
  put('ours')
  writeFileSync(join(repo, 'other'), 'theirs\n')
  jj('describe', '-m', 'base')
  jj('new')
  const before = op()
  const [a, b] = git('rev-parse', ':story', ':other').trim().split('\n')
  execFileSync('git', ['update-index', '--index-info'], { cwd: repo, env,
    input: `0 ${'0'.repeat(a.length)}\tstory\n100644 ${a} 2\tstory\n100644 ${b} 3\tstory\n` })
  const unresolved = git('ls-files', '--unmerged')
  assert.equal((await read('status')).gitUpdate, 'conflict')
  assert.equal(git('ls-files', '--unmerged'), unresolved)
  git('add', 'story')
  const dir = join(repo, '.git')
  const head = git('rev-parse', 'HEAD')
  writeFileSync(join(dir, 'MERGE_HEAD'), head, { flag: 'wx' })
  assert.equal((await read('status')).gitUpdate, 'operation')
  writeFileSync(join(dir, 'index.lock'), 'busy', { flag: 'wx' })
  assert.equal((await read('status')).gitUpdate, 'locked')
  assert.equal(readFileSync(join(dir, 'index.lock'), 'utf8'), 'busy')
  assert.equal(readFileSync(join(dir, 'MERGE_HEAD'), 'utf8'), head)
  assert.equal(op(), before)
})

test('a standalone Jujutsu workspace cannot expose its internal Git store', { skip: !HAS_JJ }, async t => {
  const { get, op } = fixture(t, 'jujutsu')
  const before = op()
  rejected(await get('status', { view }), 400, 'not-a-repo', 'standalone Jujutsu')
  assert.equal(op(), before)
})

test('temporary Git view memoizes disableFilters per status request and rechecks on the next request', { skip: !HAS_JJ }, async t => {
  const { put, jj, git, read, commands } = fixture(t)
  put('10')
  jj('describe', '-m', 'base')
  jj('new')
  put('20')
  git('add', 'story')
  put('30')
  const isFilterQuery = (argv: string[]) => argv.includes('config') && argv.includes('--get-regexp')

  await read('status')
  const firstCount = commands.filter(isFilterQuery).length
  assert.equal(firstCount, 1, `expected 1 filter lookup in one status request, got ${firstCount}`)

  await read('status')
  const secondCount = commands.filter(isFilterQuery).length - firstCount
  assert.equal(secondCount, 1, `expected a fresh filter lookup on the next status request, got ${secondCount}`)
})
