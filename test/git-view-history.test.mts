import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { gitViewCommit, gitViewLog, gitViewRefs, requireGitViewCommit } from '../dist/node/git/view-history.js'
import { GitRunner } from '../dist/node/git/runner.js'
import { GitBackend } from '../dist/node/vcs/git.js'
import { applyGitTestEnv, createFakeFs, createFakeSubprocess, git, initRepo } from './.helpers/host-harness.mts'

applyGitTestEnv()
const signal = new AbortController().signal
const page = { ref: 'all', skip: 0, limit: 20 }

function fixture(t: TestContext, objectFormat = 'sha1') {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'atelier-local-log-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'repo')
  initRepo(root, { objectFormat })
  const run = (...args: string[]) => git(root, args)
  const commands: string[][] = []
  const subprocess = createFakeSubprocess({ beforeSpawn: ({ argv }) => commands.push(argv) })
  const ctx = { fs: createFakeFs(), subprocess } as never
  const backend = new GitBackend(ctx, new GitRunner(ctx, 'git-readonly'))
  return { home, root, run, commands, backend }
}

test('the local walk includes only the selected detached checkout, local branches and commit tags before pagination', async t => {
  const { home, root, run, commands, backend } = fixture(t)
  run('commit', '-qm', 'base', '--allow-empty')
  const base = run('rev-parse', 'HEAD')
  const tip = (name: string) => run('commit-tree', '-m', name, '-p', base, 'HEAD^{tree}')
  const [branch, detached, tagged, sibling, hidden, remote, stash] = ['branch', 'selected', 'tag', 'sibling', 'old @', 'remote', 'stash'].map(tip)
  run('branch', 'topic', branch)
  run('tag', '-a', 'release', '-m', 'release', tagged)
  run('worktree', 'add', '-q', '--detach', join(home, 'other'), sibling)
  run('checkout', '-q', '--detach', detached)
  run('update-ref', 'refs/jj/keep/example', hidden)
  run('update-ref', 'refs/remotes/origin/other', remote)
  run('update-ref', 'refs/remotes/origin/main', base)
  run('update-ref', 'refs/stash', stash)
  run('symbolic-ref', 'refs/heads/alias', 'refs/remotes/origin/other')

  const log = await gitViewLog(backend, root, page, signal)
  assert.equal('stashes' in log, false)
  assert.deepEqual(log.commits.map(commit => commit.sha).sort(), [branch, detached, tagged, base].sort())
  assert.deepEqual(log.commits.find(commit => commit.sha === detached)!.refs, [{ name: 'HEAD', kind: 'head' }])
  assert.deepEqual(log.commits.find(commit => commit.sha === base)!.refs, [{ name: 'main', kind: 'branch' }])
  const head = await gitViewLog(backend, root, { ...page, ref: 'HEAD' }, signal)
  assert.deepEqual(head.commits.map(commit => commit.sha), [detached, base])
  for (const skip of [0, 2, 4]) {
    const batch = await gitViewLog(backend, root, { ...page, skip, limit: 2 }, signal)
    assert.equal(batch.historyVersion, log.historyVersion)
    assert.deepEqual(batch.commits, log.commits.slice(skip, skip + 2))
    assert.equal(batch.nextSkip, skip === 4 ? null : skip + 2)
  }
  for (const sha of [sibling, hidden, remote, stash]) {
    await assert.rejects(gitViewCommit(backend, root, sha, signal), { code: 'not-found' })
  }
  assert.deepEqual((await gitViewCommit(backend, root, base, signal)).commit.refs, [{ name: 'main', kind: 'branch' }])
  assert.equal(commands.some(args => args.some(arg => ['--all', 'stash', 'remote', 'reflog'].includes(arg))), false)

  run('tag', '-d', 'release')
  assert.notEqual((await gitViewLog(backend, root, page, signal)).historyVersion, log.historyVersion)
  await assert.rejects(requireGitViewCommit(backend, root, tagged, signal), { code: 'not-found' })
})

test('an unborn HEAD stays empty while local tag lookup peels commit tags and excludes trees before offsets', async t => {
  const { root, run, backend } = fixture(t, 'sha256')
  assert.deepEqual((await gitViewLog(backend, root, page, signal)).commits, [])
  const tree = run('write-tree')
  const sha = run('commit-tree', '-m', 'local release', tree)
  run('tag', 'release-a', tree)
  run('tag', '-a', 'release-b', '-m', 'annotated release', sha)
  run('tag', 'release-c', sha)
  const query = { kind: 'tag', search: 'Release' } as const
  const result = await gitViewRefs(backend, root, query, signal)
  assert.deepEqual(result.entries.map(entry => [entry.name, entry.sha]), [['release-b', sha], ['release-c', sha]])
  assert.equal(result.entries[0].oid, run('rev-parse', 'release-b'))
  assert.equal(result.current, 'main')
  assert.equal(result.head, null)
  assert.deepEqual((await gitViewRefs(backend, root, { ...query, offset: 1 }, signal)).entries, result.entries.slice(1))
  assert.deepEqual((await gitViewLog(backend, root, { ...page, ref: 'HEAD' }, signal)).commits, [])
  assert.deepEqual((await gitViewLog(backend, root, page, signal)).commits.map(commit => commit.sha), [sha])
  await assert.rejects(gitViewRefs(backend, root, { kind: 'remote' }, signal), { code: 'bad-request' })
  await assert.rejects(gitViewRefs(backend, root, { kind: 'branch', base: 'refs/remotes/origin/main' }, signal), { code: 'bad-request' })
})

test('a fixed ancestor is readable by object ID without exposing metadata paths, remotes or checkout directories', async t => {
  const { root, run, backend } = fixture(t)
  mkdirSync(join(root, '.jj'))
  writeFileSync(join(root, '.jj', 'private'), 'hidden')
  writeFileSync(join(root, 'story'), 'public')
  run('add', '-f', '.jj/private', 'story')
  run('commit', '-qm', 'base')
  const base = run('rev-parse', 'HEAD')
  run('commit', '-qm', 'child', '--allow-empty')
  run('remote', 'add', 'origin', '/not/a/remote')
  run('update-ref', 'refs/remotes/origin/main', 'HEAD')
  run('branch', '--set-upstream-to=origin/main', 'main')
  assert.equal(await requireGitViewCommit(backend, root, base.slice(0, 12), signal), base)
  const { commit } = await gitViewCommit(backend, root, base, signal)
  assert.deepEqual(commit.files.map(file => file.path), ['story'])
  const listing = await gitViewRefs(backend, root, { kind: 'branch', name: 'main' }, signal)
  assert.deepEqual(listing.remotes, [])
  const branchEntry = listing.entries[0]
  assert.equal(branchEntry.kind, 'branch')
  assert.equal(branchEntry.current, true)
  assert.equal(branchEntry.checkout, null)
  assert.equal(branchEntry.upstream, null)
  await assert.rejects(requireGitViewCommit(backend, root, 'HEAD^', signal), { code: 'bad-request' })
})
