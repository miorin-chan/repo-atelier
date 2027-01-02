import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { GitRunner } from '../dist/node/git/runner.js'
import { gitViewIdentity } from '../dist/node/git/view-identity.js'
import { createFakeFs, createFakeSubprocess, gitRaw } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

function fixture(t: TestContext, kind: 'colocated' | 'linked' | 'jujutsu' = 'colocated') {
  const f = jujutsuFixture(t, kind)
  const directories: string[] = []
  const subprocess = createFakeSubprocess({ env: f.env, beforeSpawn: ({ cwd }) => directories.push(cwd) })
  const ctx = { fs: createFakeFs(), subprocess } as never
  const git = new GitRunner(ctx, 'git-readonly')
  const read = (root = f.repo, anchor = f.repo) => gitViewIdentity(ctx, git, anchor, root, t.signal)
  return { ...f, read, directories }
}

test('a staged and locked checkout remains identifiable without reconciling divergent operations', { skip: !HAS_JJ }, async t => {
  const { read, repo, jj, op, env } = fixture(t)
  const initial = await read()
  const base = op()
  jj('new', '-m', 'one')
  jj(`--at-op=${base}`, 'new', '-m', 'two')
  writeFileSync(join(repo, 'sample'), 'staged\n')
  gitRaw(repo, ['add', 'sample'], env)
  writeFileSync(join(repo, 'sample'), 'editing\n')
  writeFileSync(join(repo, '.git', 'index.lock'), 'busy')
  const heads = () => readdirSync(join(repo, '.jj', 'repo', 'op_heads', 'heads')).sort()
  const before = heads()
  const index = readFileSync(join(repo, '.git', 'index'))
  assert.equal(before.length, 2)
  assert.deepEqual(await read(), initial)
  assert.deepEqual(heads(), before)
  assert.deepEqual(readFileSync(join(repo, '.git', 'index')), index)
  assert.equal(readFileSync(join(repo, '.git', 'index.lock'), 'utf8'), 'busy')
})

test('a standalone anchor can authorize a colocated sibling only while all operation heads agree', { skip: !HAS_JJ }, async t => {
  const { read, home, repo, jj, op, env, directories } = fixture(t, 'jujutsu')
  const base = op()
  const root = join(home, 'colocated')
  jj('workspace', 'add', '--colocate', '-r', 'root()', root)
  const target = await read(root)
  assert.equal(target.jjCommon, join(repo, '.jj', 'repo'))
  assert.equal(target.common, join(target.jjCommon, 'store', 'git'))
  assert.equal(target.gitDir, gitRaw(root, ['rev-parse', '--absolute-git-dir'], env).trim())
  jj(`--at-op=${base}`, 'new', '-m', 'without sibling')
  directories.length = 0
  await assert.rejects(read(root), { code: 'not-a-repo' })
  assert.ok(directories.every(cwd => cwd === repo))
  assert.equal(readdirSync(join(target.jjCommon, 'op_heads', 'heads')).length, 2)
})

test('a sibling cannot borrow another registered checkout’s Git directory in the same store', { skip: !HAS_JJ }, async t => {
  const { read, repo, home, jj } = fixture(t, 'linked')
  const anchor = join(home, 'primary')
  const other = join(home, 'other')
  jj('workspace', 'add', '--colocate', '-r', 'root()', other)
  const selected = await read(repo, anchor)
  const alternate = await read(other, anchor)
  assert.equal(selected.common, alternate.common)
  assert.notEqual(selected.gitDir, alternate.gitDir)
  writeFileSync(join(repo, '.git'), `gitdir: ${alternate.gitDir}\n`)
  await assert.rejects(read(repo, anchor), { code: 'not-a-repo' })
})

test('an independently initialized Git repository is not the Jujutsu backing store', { skip: !HAS_JJ }, async t => {
  const { read, repo, env } = fixture(t, 'jujutsu')
  gitRaw(repo, ['init', '-q'], env)
  await assert.rejects(read(), { code: 'not-a-repo' })
})

test('a foreign checkout cannot be probed as a sibling and replacing the authorized root changes its identity', { skip: !HAS_JJ }, async t => {
  const { read, directories, repo, home, jj } = fixture(t)
  const original = await read()
  const previous = join(home, 'original')
  assert.equal(realpathSync(repo), join(home, 'source'))
  renameSync(repo, previous)
  mkdirSync(repo)
  jj('git', 'init', '--colocate')
  assert.notEqual((await read()).identity, original.identity)
  await assert.rejects(read(previous), { code: 'not-a-repo' })
  assert.ok(directories.every(cwd => cwd === repo))
})
