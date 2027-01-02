import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'

import { UNLISTED_SCAN_REPOSITORY_MAX } from '@miorin/workspace-repositories/core'
import { createHandlers, testHost } from './.helpers/fake-host.mts'
import { createBackends } from '../dist/node/index.js'
import { JujutsuRunner } from '../dist/node/jj/runner.js'
import { analyzeJjDagTip, parseJjDag, readJjOverview } from '../dist/node/jj/overview.js'
import {
  countStatusEntries, parseGitVersion, parseRefRecords, parseTrack, unpublishedCounts, versionAtLeast,
} from '../dist/node/git/overview.js'
import { parseStashList } from '../dist/node/git/stash.js'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'
import {
  applyGitTestEnv,
  createFakeFs,
  createFakeSubprocess,
  git,
  initRepo,
  route,
} from './.helpers/host-harness.mts'

applyGitTestEnv()

/** Commit one file change. */
function commit(path: string, file: string, text: string, message: string): string {
  writeFileSync(join(path, file), text)
  git(path, ['add', file])
  git(path, ['commit', '-qm', message])
  return git(path, ['rev-parse', 'HEAD'])
}

/**
 * The session directory: a fork with `origin` and `upstream`, a repository
 * without remotes, an unlisted repository below the discovery depth, and a
 * symlink to a repository outside the session.
 */
function buildFixture() {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'vcs-overview-')))
  const session = join(scratch, 'session')
  mkdirSync(session)
  const upstreamBare = join(scratch, 'upstream.git')
  const originBare = join(scratch, 'origin.git')
  initRepo(upstreamBare, { bare: true })
  initRepo(originBare, { bare: true })

  // Upstream history: the trunk moves 3 commits past the fork's own main.
  const seed = join(scratch, 'seed')
  initRepo(seed)
  commit(seed, 'a.txt', 'a\n', 'base')
  git(seed, ['remote', 'add', 'upstream', upstreamBare])
  git(seed, ['remote', 'add', 'origin', originBare])
  git(seed, ['push', '-q', 'upstream', 'main'])
  git(seed, ['push', '-q', 'origin', 'main'])
  for (let index = 0; index < 3; index += 1) commit(seed, 'up.txt', `up ${index}\n`, `upstream ${index}`)
  git(seed, ['push', '-q', 'upstream', 'main'])

  const fork = join(session, 'fork')
  git(scratch, ['clone', '-q', '-o', 'origin', originBare, fork])
  git(fork, ['config', 'user.email', 'test@example.com'])
  git(fork, ['config', 'user.name', 'Test User'])
  git(fork, ['config', 'commit.gpgsign', 'false'])
  git(fork, ['remote', 'add', 'upstream', upstreamBare])
  git(fork, ['fetch', '-q', 'upstream'])
  git(fork, ['remote', 'set-head', 'upstream', 'main'])
  // A PR branch grown from upstream/main: one pushed commit, then two only here.
  git(fork, ['switch', '-q', '-c', 'pr', 'upstream/main'])
  commit(fork, 'pr.txt', 'pr 1\n', 'pr 1')
  git(fork, ['push', '-q', '-u', 'origin', 'pr'])
  commit(fork, 'pr.txt', 'pr 2\n', 'pr 2')
  const prTip = commit(fork, 'pr.txt', 'pr 3\n', 'pr 3')
  git(fork, ['switch', '-q', 'main'])
  // A merged branch: nothing of its own and no checkout.
  git(fork, ['branch', 'merged', 'main'])
  // A linked worktree with an unfinished merge and one changed file.
  const linked = join(session, 'fork-linked')
  git(fork, ['worktree', 'add', '-q', '-b', 'side', linked, 'main'])
  writeFileSync(join(linked, 'dirty.txt'), 'dirty\n')
  writeFileSync(join(git(linked, ['rev-parse', '--absolute-git-dir']), 'MERGE_HEAD'), `${prTip}\n`)
  // A detached checkout carrying one commit no branch or remote has.
  const loose = join(session, 'fork-loose')
  git(fork, ['worktree', 'add', '-q', '--detach', loose, 'main'])
  commit(loose, 'loose.txt', 'loose\n', 'loose')
  // One stash entry on main.
  writeFileSync(join(fork, 'a.txt'), 'stashed\n')
  git(fork, ['stash', 'push', '-q', '-m', 'keep this'])
  git(fork, ['tag', 'v1', 'main'])

  // Without remotes, unique counts the commits off the base.
  const local = join(session, 'local')
  initRepo(local)
  commit(local, 'x.txt', 'x\n', 'x')
  git(local, ['switch', '-q', '-c', 'topic'])
  commit(local, 'x.txt', 'x 1\n', 'x 1')
  commit(local, 'x.txt', 'x 2\n', 'x 2')
  git(local, ['switch', '-q', 'main'])

  // Discovery stops at direct children; this one is only found by the walk.
  const deep = join(session, 'deep', 'nested', 'repo')
  initRepo(deep)
  commit(deep, 'd.txt', 'd\n', 'd')

  // A symlink to a repository outside the session is never walked into.
  const outside = join(scratch, 'outside', 'escape')
  initRepo(outside)
  commit(outside, 'e.txt', 'e\n', 'e')
  symlinkSync(join(scratch, 'outside'), join(session, 'link'))

  return { scratch, session, fork, linked, loose, local, deep, outside, prTip }
}

const fixture = buildFixture()
after(() => { rmSync(fixture.scratch, { recursive: true, force: true }) })

const fakeFs = createFakeFs({ symlinkAsDir: true })
const fakeSubprocess = (rewrite?: (argv: string[]) => string[]) => createFakeSubprocess({ rewriteArgv: rewrite })

const sessions = new Map<string, { header: { cwd?: string } }>([
  ['s-overview', { header: { cwd: fixture.session } }],
  ['s-nocwd', { header: {} }],
])

function host(overrides: Record<string, unknown> = {}) {
  return {
    sessions: { get: (id: string) => sessions.get(id), list: () => [...sessions.values()] },
    fs: fakeFs,
    subprocess: fakeSubprocess(),
    ...overrides,
  }
}

const handlers = createHandlers(host() as never)

type Line = Record<string, any>

/** Call the overview route; decode NDJSON lines or a JSON error. */
async function overview(params: Record<string, string | string[]>, handler = handlers.overview) {
  const response = await handler(new Request(`http://127.0.0.1${route('/api/vcs.overview', params)}`))
  const text = await response.text()
  const streamed = response.headers.get('content-type')?.startsWith('application/x-ndjson') === true
  return {
    status: response.status,
    streamed,
    lines: streamed ? text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Line) : [],
    body: streamed ? null : JSON.parse(text),
  }
}

const repositoryLines = (lines: Line[]) => lines.filter(line => line.type === 'repository').map(line => line.repository)
const pointer = (repository: Line, kind: string, name: string) => repository.pointers.find((entry: Line) => entry.kind === kind && entry.name === name)

test('overview streams every discovered repository with bases, distances, uniques, and occupancy', async () => {
  const { status, streamed, lines } = await overview({ scopeId: 's-overview' })
  assert.equal(status, 200)
  assert.equal(streamed, true)
  assert.equal(lines[0].type, 'scope')
  assert.equal(lines.at(-1)?.type, 'done')
  const repositories = repositoryLines(lines)
  const fork = repositories.find(entry => entry.path === fixture.fork)
  assert.ok(fork, 'the fork is listed')
  assert.equal(fork.registered, true)
  assert.deepEqual(fork.remotes, ['origin', 'upstream'])
  assert.equal(typeof fork.fetchedAt, 'number')
  assert.deepEqual(fork.baselines.map((entry: Line) => entry.name), ['origin/main', 'upstream/main', 'main'])
  assert.deepEqual(fork.baselines[1], { name: 'upstream/main', ahead: 3, behind: 0 })

  // The PR branch counts against upstream/main, not against the fork's main.
  const pr = pointer(fork, 'branch', 'pr')
  assert.equal(pr.base, 'upstream/main')
  assert.equal(pr.ahead, 3)
  assert.equal(pr.behind, 0)
  assert.equal(pr.unique, 2)
  assert.equal(pr.upstream, 'origin/pr')
  assert.deepEqual(pr.track, { ahead: 2, behind: 0 })
  assert.equal(pr.checkout, null)

  const merged = pointer(fork, 'branch', 'merged')
  assert.equal(merged.unique, 0)
  assert.equal(merged.ahead, 0)

  // The linked checkout holds `side`, with one change and an unfinished merge.
  const side = pointer(fork, 'branch', 'side')
  assert.equal(side.checkout, fixture.linked)
  const linked = fork.checkouts.find((tree: Line) => tree.path === fixture.linked)
  assert.equal(linked.dirty, 1)
  assert.equal(linked.operation, 'merge')
  assert.equal(fork.checkouts.find((tree: Line) => tree.primary).path, fixture.fork)

  const loose = pointer(fork, 'detached', fixture.loose)
  assert.equal(loose.unique, 1)
  assert.equal(loose.ahead, 1)
  assert.equal(loose.subject, 'loose')

  const stash = pointer(fork, 'stash', 'stash@{0}')
  assert.equal(stash.subject, 'keep this')
  assert.equal(stash.onto, git(fixture.fork, ['rev-parse', 'main']))
  assert.equal(stash.unique, 1)

  const remote = pointer(fork, 'remote', 'upstream/main')
  assert.equal(remote.remote, 'upstream')
  assert.equal(remote.branch, 'main')
  assert.equal(remote.isBase, true)
  assert.equal(fork.tags, 1)

  // Without remotes the unique count is the distance from the base.
  const local = repositories.find(entry => entry.path === fixture.local)
  assert.deepEqual(local.remotes, [])
  assert.equal(local.fetchedAt, null)
  const topic = pointer(local, 'branch', 'topic')
  assert.equal(topic.base, 'main')
  assert.equal(topic.unique, 2)
  assert.equal(pointer(local, 'branch', 'main').isBase, true)
})

test('bulk overview reuses one worktree listing per root only within its discovery pass', async () => {
  const listings: string[] = []
  const traced = createHandlers(host({ subprocess: createFakeSubprocess({
    beforeSpawn({ argv, cwd }) { if (argv.includes('worktree')) listings.push(cwd) },
  }) }))
  const params = { scopeId: 's-overview' }
  const first = repositoryLines((await overview(params, traced.overview)).lines)
  assert.deepEqual(first.find(repo => repo.path === fixture.fork)?.checkouts.map((tree: Line) => tree.path).sort(),
    [fixture.fork, fixture.linked, fixture.loose].sort())
  assert.equal(listings.filter(path => path === fixture.local).length, 1)
  assert.equal(listings.filter(path => path === fixture.fork).length, 1)
  await overview(params, traced.overview)
  assert.equal(listings.filter(path => path === fixture.local).length, 2)
  await overview({ ...params, repo: fixture.local }, traced.overview)
  assert.equal(listings.filter(path => path === fixture.local).length, 3)
})

test('status reports raw moves and private operation markers for just the selected checkout', async t => {
  const { fork, linked } = fixture
  const source = join(linked, 'a.txt'), moved = join(linked, 'moved.txt')
  renameSync(source, moved)
  t.after(() => renameSync(moved, source))
  const scans: string[] = []
  const traced = createHandlers(host({ subprocess: createFakeSubprocess({
    beforeSpawn({ argv, cwd }) { if (argv.includes('status')) scans.push(cwd) },
  }) }))
  const read = async (worktree?: string) => {
    const query = { scopeId: 's-overview', repo: fork, ...(worktree ? { worktree } : {}) }
    const response = await traced.status(new Request(`http://localhost${route('/api/vcs.status', query)}`))
    assert.equal(response.status, 200)
    return response.json()
  }
  const preview = await read(linked)
  assert.equal(preview.repo.path, linked)
  assert.equal(preview.total, 2) // Paired move plus the original dirty.txt.
  assert.deepEqual(preview.checkout, { dirty: 3, operation: 'merge' })
  assert.deepEqual(scans, [linked])
  assert.deepEqual((await read()).checkout, { dirty: 0, operation: null })
  assert.deepEqual(scans, [linked, fork])
})

test('manual status and overview cannot join older scans after a missed event', { timeout: 10_000 }, async t => {
  const gate = Promise.withResolvers<void>(), scanned = Promise.withResolvers<void>()
  t.after(() => gate.resolve())
  const subprocess = fakeSubprocess()
  let finished = 0
  const traced = createHandlers(host({ subprocess: {
    ...subprocess,
    spawn(spec: Parameters<typeof subprocess.spawn>[0]) {
      const handle = subprocess.spawn(spec)
      if (!spec.argv.includes('status')) return handle
      return { ...handle, done: handle.done.then(async result => {
        if (++finished === 2) scanned.resolve()
        if (finished <= 2) await gate.promise
        return result
      }) }
    },
  } }))
  async function read(params: Record<string, string>) {
    const query = { scopeId: 's-overview', repo: fixture.local, ...params }
    const [status, row] = await Promise.all([
      traced.status(new Request(`http://localhost${route('/api/vcs.status', query)}`)).then(r => r.json()),
      overview(query, traced.overview),
    ])
    return [status.total, repositoryLines(row.lines)[0].checkouts[0].dirty]
  }
  const pending = read({})
  await scanned.promise
  const file = join(fixture.local, 'missed.txt')
  writeFileSync(file, 'new')
  t.after(() => rmSync(file))
  const manual = read({ fresh: '1' })
  try {
    assert.deepEqual(await manual, [1, 1])
  } finally { gate.resolve() }
  assert.deepEqual(await pending, [0, 0])
})

test('overlapping overviews share the same checkout scan and the next refresh reads again', { timeout: 10_000 }, async t => {
  const gate = Promise.withResolvers<void>()
  t.after(() => gate.resolve())
  let lists = 0
  let scans = 0
  const subprocess = fakeSubprocess()
  const traced = createHandlers(host({ subprocess: {
    ...subprocess,
    spawn(spec: Parameters<typeof subprocess.spawn>[0]) {
      const handle = subprocess.spawn(spec)
      // Stash and status are siblings in each overview. Let both issue their reads before returning status.
      if (spec.argv.includes('stash') && ++lists === 2) setImmediate(gate.resolve)
      if (!spec.argv.includes('status')) return handle
      scans++
      return { ...handle, done: Promise.all([handle.done, gate.promise]).then(([result]) => result) }
    },
  } }))
  const read = async () => {
    const { lines } = await overview({ scopeId: 's-overview', repo: fixture.local }, traced.overview)
    return repositoryLines(lines)[0].checkouts[0].dirty
  }
  assert.deepEqual(await Promise.all([read(), read()]), [0, 0])
  assert.equal(scans, 1)
  const extra = join(fixture.local, 'new-untracked')
  writeFileSync(extra, 'new')
  t.after(() => rmSync(extra))
  assert.equal(await read(), 1)
  assert.equal(scans, 2)
})

test('interrupted and truncated discovery both fall back to a full worktree listing', async t => {
  const ctx = host()
  const backends = createBackends(testHost(ctx) as never)
  const gitBackend = backends.get('git')!
  const worktrees = gitBackend.worktrees.bind(gitBackend)
  t.mock.method(gitBackend, 'worktrees', async function* (...args: Parameters<typeof worktrees>) {
    const [root] = args
    for await (const tree of worktrees(...args)) {
      yield tree
      if (root === fixture.fork) throw new Error('interrupted after the anchor')
      if (root === fixture.local) {
        // Exceed the discovery limit before the picker can deduplicate the rows.
        for (let i = 0; i < 51; i++) yield tree
      }
    }
  })
  const traced = createHandlers(ctx, { backends })
  const { lines } = await overview({ scopeId: 's-overview' }, traced.overview)
  const fork = repositoryLines(lines).find(entry => entry.path === fixture.fork)
  assert.deepEqual(fork?.checkouts.map((tree: Line) => tree.path).sort(), [fixture.fork, fixture.linked, fixture.loose].sort())
  const local = repositoryLines(lines).find(entry => entry.path === fixture.local)
  assert.deepEqual(local?.checkouts.map((tree: Line) => tree.path), [fixture.local])
  assert.equal(local.truncated, false)
})

test('a linked checkout replaced after discovery never supplies overview status', async t => {
  const linked = join(fixture.scratch, 'replaced')
  git(fixture.local, ['worktree', 'add', '-q', '--detach', linked, 'main'])
  t.after(() => { git(fixture.local, ['worktree', 'remove', '--force', linked]) })
  const reads: string[] = []
  const ctx = host({ subprocess: createFakeSubprocess({
    beforeSpawn({ argv, cwd }) {
      if (argv.some(arg => ['status', 'remote', 'stash', 'for-each-ref'].includes(arg))) reads.push(cwd)
    },
  }) })
  const backends = createBackends(testHost(ctx) as never)
  const rawGitBackend = backends.get('git')!
  const gitBackend = rawGitBackend as typeof rawGitBackend & { overview: NonNullable<typeof rawGitBackend['overview']> }
  const read = gitBackend.overview.bind(gitBackend)
  t.mock.method(gitBackend, 'overview', async (...[root, options]: Parameters<typeof read>) => {
    if (root === fixture.local || root === linked) {
      const marker = join(linked, '.git')
      const original = git(linked, ['rev-parse', '--absolute-git-dir'])
      writeFileSync(marker, `gitdir: ${join(fixture.outside, '.git')}\n`)
      try { return await read(root, options) }
      finally { writeFileSync(marker, `gitdir: ${original}\n`) }
    }
    return read(root, options)
  })
  const traced = createHandlers(ctx, { backends })
  const { lines } = await overview({ scopeId: 's-overview' }, traced.overview)
  const local = repositoryLines(lines).find(entry => entry.path === fixture.local)
  assert.deepEqual(local?.checkouts.map((tree: Line) => tree.path), [fixture.local])
  assert.ok(!reads.includes(linked))

  // When the replaced tree itself is the session anchor, reject the whole group.
  sessions.set('linked', { header: { cwd: linked } })
  t.after(() => { sessions.delete('linked') })
  reads.length = 0
  const rejected = await overview({ scopeId: 'linked' }, traced.overview)
  assert.equal(rejected.lines.find(line => line.path === linked)?.error.code, 'not-a-repo')
  assert.deepEqual(reads, [])
})

test('a single baseline and identical tips need no Git graph or version probes', async t => {
  sessions.set('single', { header: { cwd: fixture.deep } })
  t.after(() => { sessions.delete('single') })
  git(fixture.deep, ['branch', 'alias', 'main'])
  const seen: string[][] = []
  const traced = createHandlers(host({ subprocess: fakeSubprocess(argv => { seen.push(argv); return argv }) }))
  const { lines } = await overview({ scopeId: 'single' }, traced.overview)
  const [repo] = repositoryLines(lines)
  const alias = pointer(repo, 'branch', 'alias')
  assert.deepEqual([alias.base, alias.ahead, alias.behind, alias.unique], ['main', 0, 0, 0])
  assert.ok(!seen.flat().some(arg => arg.includes('%(is-base:') || arg.includes('%(ahead-behind:') || arg === 'rev-list' || arg === 'version'))
})

test('overview skips unpublished history only while every local tip is known on a remote', async t => {
  const root = join(fixture.scratch, 'tracking')
  initRepo(root)
  commit(root, 'file', 'base', 'base')
  git(root, ['remote', 'add', 'origin', fixture.outside])
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
  sessions.set('tracking', { header: { cwd: root } })
  t.after(() => { sessions.delete('tracking') })
  const seen: string[][] = []
  const traced = createHandlers(host({ subprocess: fakeSubprocess(argv => { seen.push(argv); return argv }) }))
  const read = async () => repositoryLines((await overview({ scopeId: 'tracking' }, traced.overview)).lines)[0]
  assert.equal(pointer(await read(), 'branch', 'main').unique, 0)
  assert.ok(!seen.some(argv => argv.includes('--remotes')))
  commit(root, 'file', 'ahead', 'ahead')
  assert.equal(pointer(await read(), 'branch', 'main').unique, 1)
  assert.ok(seen.some(argv => argv.includes('--remotes')))
})

test('overview does not walk nested directories or stream unlisted roots', async () => {
  const listings: string[] = []
  const traced = createHandlers(host({ fs: { ...fakeFs, listDir: (resolved: Parameters<typeof fakeFs.listDir>[0]) => {
    listings.push(resolved.targetKey)
    return fakeFs.listDir(resolved)
  } } }) as never)
  const { lines } = await overview({ scopeId: 's-overview' }, traced.overview)
  const repositories = repositoryLines(lines)
  assert.deepEqual(repositories.map(entry => entry.path).sort(), [fixture.fork, fixture.local].sort())
  assert.ok(repositories.every(entry => entry.registered === true))
  assert.deepEqual(lines.at(-1), { type: 'done' })
  assert.ok(listings.includes(fixture.session))
  assert.ok(!listings.some(path => path === join(fixture.session, 'deep') || path.startsWith(`${join(fixture.session, 'deep')}${sep}`)))
})

function scanRequest(scopeId: string, signal?: AbortSignal): Request {
  return new Request(`http://127.0.0.1/api/vcs.repository-scan?${new URLSearchParams({ scopeId })}`, { signal })
}

test('manual scan returns rule-ready Git roots without summaries, linked duplicates or symlink escapes', async t => {
  const alias = join(fixture.scratch, 'session-alias')
  symlinkSync(fixture.session, alias)
  sessions.set('s-alias', { header: { cwd: alias } })
  t.after(() => { sessions.delete('s-alias') })
  const nestedLinked = join(fixture.session, 'deep', 'linked')
  git(fixture.fork, ['worktree', 'add', '-q', '--detach', nestedLinked, 'main'])
  t.after(() => { git(fixture.fork, ['worktree', 'remove', nestedLinked]) })
  const seen: string[][] = []
  const traced = createHandlers(host({ subprocess: fakeSubprocess(argv => { seen.push(argv); return argv }) }) as never)
  const response = await traced.repositoryScan(scanRequest('s-alias'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { roots: [{ path: 'deep/nested/repo', vcs: 'git' }], directories: [], truncated: false })
  assert.ok(!seen.some(argv => ['status', 'for-each-ref', 'rev-list', 'stash'].some(cmd => argv.includes(cmd))))
})

test('manual scan caps the number of returned repository roots and groups containers', async t => {
  const cwd = join(fixture.scratch, 'cap')
  sessions.set('s-cap', { header: { cwd } })
  t.after(() => { sessions.delete('s-cap') })
  for (let index = 0; index <= UNLISTED_SCAN_REPOSITORY_MAX; index += 1) {
    mkdirSync(join(cwd, 'nested', `repo-${index}`, '.git'), { recursive: true })
  }
  const response = await handlers.repositoryScan(scanRequest('s-cap'))
  assert.equal(response.status, 200)
  const { roots, directories, truncated } = await response.json()
  assert.equal(roots.length, UNLISTED_SCAN_REPOSITORY_MAX)
  assert.equal(directories.length, 1)
  assert.equal(directories[0].path, 'nested')
  assert.equal(directories[0].count, UNLISTED_SCAN_REPOSITORY_MAX)
  assert.equal(truncated, true)
})

test('manual scan stops when the request aborts during the directory walk', async () => {
  const cancellation = new AbortController()
  const reason = new DOMException('Scan cancelled', 'AbortError')
  const listings: string[] = []
  const traced = createHandlers(host({ fs: { ...fakeFs, listDir: async (resolved: Parameters<typeof fakeFs.listDir>[0], signal: AbortSignal) => {
    listings.push(resolved.targetKey)
    if (resolved.targetKey === join(fixture.session, 'deep')) cancellation.abort(reason)
    signal.throwIfAborted()
    return fakeFs.listDir(resolved)
  } } }) as never)
  await assert.rejects(traced.repositoryScan(scanRequest('s-overview', cancellation.signal)), error => error === reason)
  assert.equal(listings.at(-1), join(fixture.session, 'deep'))
})

test('overview reads one discovered repository and rejects other targets', async () => {
  const one = await overview({ scopeId: 's-overview', repo: fixture.local })
  assert.equal(one.status, 200)
  assert.deepEqual(repositoryLines(one.lines).map(entry => entry.path), [fixture.local])

  const rejections: Array<[Record<string, string | string[]>, number, string]> = [
    [{}, 400, 'bad-request'],
    [{ scopeId: 'missing' }, 409, 'no-session'],
    [{ scopeId: 's-nocwd' }, 409, 'no-cwd'],
    [{ scopeId: 's-overview', repo: [fixture.local, fixture.fork] }, 400, 'bad-request'],
    // Found by the walk, but discovery does not list it.
    [{ scopeId: 's-overview', repo: fixture.deep }, 400, 'not-a-repo'],
    // Escapes through `..` and through the symlink.
    [{ scopeId: 's-overview', repo: join(fixture.session, '..', 'outside', 'escape') }, 400, 'not-a-repo'],
    [{ scopeId: 's-overview', repo: join(fixture.session, 'link', 'escape') }, 400, 'not-a-repo'],
    [{ scopeId: 's-overview', repo: 'fork' }, 400, 'not-a-repo'],
  ]
  for (const [params, status, code] of rejections) {
    const answer = await overview(params)
    assert.equal(answer.status, status, JSON.stringify(params))
    assert.equal(answer.streamed, false)
    assert.equal(answer.body.error.code, code, JSON.stringify(params))
  }
})

test('overview without git answers vcs-missing for one repository and per line for all', async () => {
  const missing = createHandlers(host({
    subprocess: { resolveExecutable: async () => { throw new Error('git is not installed') } },
  }) as never)
  const one = await overview({ scopeId: 's-overview', repo: fixture.local }, missing.overview)
  assert.equal(one.status, 503)
  assert.equal(one.body.error.code, 'vcs-missing')

  const all = await overview({ scopeId: 's-overview' }, missing.overview)
  assert.equal(all.status, 200)
  const errors = all.lines.filter(line => line.type === 'error')
  assert.ok(errors.length >= 2)
  assert.ok(errors.every(line => line.error.code === 'vcs-missing'))
  assert.equal(repositoryLines(all.lines).length, 0)
  assert.equal(all.lines.at(-1)?.type, 'done')
})

test('overview falls back to rev-list on Git without ahead-behind and is-base', async () => {
  const modern = repositoryLines((await overview({ scopeId: 's-overview' })).lines)
  for (const version of ['2.46.2', '2.40.1']) {
    const seen: string[][] = []
    const old = createHandlers(host({
      subprocess: fakeSubprocess(argv => {
        seen.push(argv)
        return argv.at(-1) === 'version' ? ['/bin/echo', `git version ${version}`] : argv
      }),
    }) as never)
    const fallback = repositoryLines((await overview({ scopeId: 's-overview' }, old.overview)).lines)
    const formats = seen.flat().filter(arg => arg.startsWith('--format='))
    assert.equal(formats.some(arg => arg.includes('%(is-base:')), false, `${version} avoids is-base`)
    assert.equal(formats.some(arg => arg.includes('%(ahead-behind:')), version === '2.46.2', `${version} ahead-behind use`)
    for (const repository of modern) {
      const other = fallback.find(entry => entry.path === repository.path)
      assert.ok(other, repository.path)
      for (const entry of repository.pointers) {
        const match = pointer(other, entry.kind, entry.name)
        assert.deepEqual([match.base, match.ahead, match.behind, match.unique], [entry.base, entry.ahead, entry.behind, entry.unique],
          `${version} ${entry.kind} ${entry.name}`)
      }
    }
  }
})

test('overview parsers read git output and reject malformed records', () => {
  assert.deepEqual(parseGitVersion('git version 2.54.0 (Apple Git-157)\n'), [2, 54, 0])
  assert.deepEqual(parseGitVersion('git version 2.41.windows.1'), [2, 41, 0])
  assert.equal(parseGitVersion('jj 0.47.0'), null)
  assert.equal(versionAtLeast([2, 47, 0], [2, 47, 0]), true)
  assert.equal(versionAtLeast([2, 46, 9], [2, 47, 0]), false)
  assert.equal(versionAtLeast(null, [2, 41, 0]), false)

  assert.deepEqual(parseTrack('ahead 2, behind 1'), { ahead: 2, behind: 1 })
  assert.deepEqual(parseTrack(''), { ahead: 0, behind: 0 })
  assert.deepEqual(parseTrack('gone'), { ahead: 0, behind: 0, gone: true })

  const sha = 'a'.repeat(40)
  assert.deepEqual(parseRefRecords(['refs/heads/x', sha, '', '', '', '', '123', 'subject', 'with nul'].join('\x00') + '\nbroken\n' + ['refs/heads/y', 'nothex', '', '', '', '', '', 's'].join('\x00')), [
    { refname: 'refs/heads/x', oid: sha, symref: '', upstream: '', upstreamShort: '', track: '', time: 123, subject: 'subject\x00with nul' },
  ])
  const [base, index, untracked] = ['b', 'c', 'd'].map(digit => digit.repeat(40))
  assert.deepEqual(parseStashList([
    ['stash@{0}', sha, `${base} ${index}`, '100', 'On main: x: y'],
    ['stash@{1}', sha, `${base} ${index} ${untracked}`, '99', 'WIP on (no branch): 7d2b0bb HEAD'],
    ['stash@{2}', sha, base, '98', 'not a stash commit'],
    ['not a selector', sha, `${base} ${index}`, '97', 'not a stash reflog'],
  ].map(row => row.join('\0')).join('\n')), [
    { selector: 'stash@{0}', sha, base, index, untracked: null, time: 100, branch: 'main', message: 'x: y' },
    { selector: 'stash@{1}', sha, base, index, untracked, time: 99, branch: null, message: '7d2b0bb HEAD' },
  ])

  // A rename record carries its original path as a separate field.
  assert.equal(countStatusEntries('# branch.oid x\x001 .M N... 100644 100644 100644 a b f.txt\x002 R. N... 100644 100644 100644 a b R100 new.txt\x00old.txt\x00? u.txt\x00u UU N... 1 2 3 4 a b c m.txt\x00'), 4)
  assert.equal(countStatusEntries(''), 0)

  const [a, b, c, d] = ['1', '2', '3', '4'].map(digit => digit.repeat(40))
  // a → b → c, with d published; b reaches b and c only.
  const graph = `${a} ${b}\n${b} ${c} ${d}\n${c}\n`
  assert.deepEqual([...unpublishedCounts(graph, [a, b, d])], [[a, 3], [b, 2], [d, 0]])
})

test('parseJjDag and analyzeJjDagTip validate entries, exclude placeholders, and report boundary parents', () => {
  const [base, p1, f1, f2, merge] = ['0', '1', '2', '3', '4'].map(ch => ch.repeat(40))
  const lines = [
    JSON.stringify({ sha: f1, parents: [base], placeholder: false }),
    JSON.stringify({ sha: p1, parents: [f1], placeholder: true }),
    JSON.stringify({ sha: f2, parents: [p1], placeholder: false }),
    JSON.stringify({ sha: merge, parents: [f2, base], placeholder: false }),
  ].join('\n')
  const dag = parseJjDag(lines)
  assert.equal(dag.size, 4)
  const ff = analyzeJjDagTip(dag, [merge])
  assert.equal(ff.count, 3)
  assert.deepEqual([...ff.boundaryParents], [base])
  assert.equal(analyzeJjDagTip(dag, [base]).count, 0)
  assert.deepEqual([...analyzeJjDagTip(dag, [base]).boundaryParents], [base])
  assert.throws(() => parseJjDag(JSON.stringify({ sha: 'bad', parents: [], placeholder: false })), { code: 'internal' })
})

test('readJjOverview computes multi-bookmark ahead/behind/unique/track without dot-count jj log calls', { skip: !HAS_JJ }, async t => {
  const commands: string[][] = []
  const { home, repo, env, jj, field } = jujutsuFixture(t, 'clone', ({ argv }) => {
    commands.push(argv)
  })
  // Detach the non-bare origin fixture so pushing main forward succeeds.
  git(join(home, 'origin'), ['checkout', '--detach'], env)
  const baseSha = field('commit_id', 'main')
  // Create a strictly behind-only bookmark pointing directly at the old main commit.
  jj('bookmark', 'create', 'old-main', '-r', baseSha)
  // Create a behind-and-ahead bookmark off root() relative to main.
  jj('new', 'root()', '-m', 'behind-base')
  writeFileSync(join(repo, 'behind.txt'), 'b\n')
  jj('bookmark', 'create', 'behind', '-r', '@')
  // Advance main by one commit (so `old-main` is strictly behind main).
  jj('new', 'main', '-m', 'main-1')
  writeFileSync(join(repo, 'main1.txt'), 'm1\n')
  jj('bookmark', 'set', 'main', '-r', '@')
  jj('git', 'push', '--bookmark', 'main')
  // Create fast-forward bookmark with a real commit + empty placeholder commit.
  jj('new', 'main', '-m', 'ff-1')
  writeFileSync(join(repo, 'ff1.txt'), 'f1\n')
  jj('new', '@')
  jj('bookmark', 'create', 'ff', '-r', '@')
  // Create diverged bookmark off old baseSha.
  jj('new', baseSha, '-m', 'div-1')
  writeFileSync(join(repo, 'div1.txt'), 'd1\n')
  jj('bookmark', 'create', 'diverged', '-r', '@')

  commands.length = 0
  const host = { fs: createFakeFs(), subprocess: createFakeSubprocess({ env, beforeSpawn: ({ argv }) => commands.push(argv) }) } as never
  const result = await readJjOverview({
    ctx: host,
    runner: new JujutsuRunner(host),
    root: repo,
    registered: true,
    signal: new AbortController().signal,
  })
  const byName = new Map(result.pointers.filter(p => p.kind === 'branch').map(p => [p.name, p]))
  assert.deepEqual(
    [byName.get('main')?.ahead, byName.get('main')?.behind, byName.get('main')?.unique, byName.get('main')?.track],
    [0, 0, 0, { ahead: 0, behind: 0 }],
  )
  assert.deepEqual(
    [byName.get('old-main')?.ahead, byName.get('old-main')?.behind, byName.get('old-main')?.unique],
    [0, 1, 0],
  )
  assert.deepEqual(
    [byName.get('ff')?.ahead, byName.get('ff')?.behind, byName.get('ff')?.unique],
    [1, 0, 1],
  )
  assert.deepEqual(
    [byName.get('diverged')?.ahead, byName.get('diverged')?.behind, byName.get('diverged')?.unique],
    [1, 1, 1],
  )
  assert.deepEqual(
    [byName.get('behind')?.ahead, byName.get('behind')?.behind, byName.get('behind')?.unique],
    [1, 2, 1],
  )
  const dotLogCalls = commands.filter(argv => argv.includes('log') && argv.includes('"."'))
  assert.equal(dotLogCalls.length, 0, `expected 0 dot-count jj log calls, got ${dotLogCalls.length}`)
})
