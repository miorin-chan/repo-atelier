import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'

import { TRASH_DAYS } from '../dist/core/files.js'
import { createHandlers } from '../dist/node/index.js'
import { createFakeFs, createFakeSubprocess, git, postJson } from './.helpers/host-harness.mts'
import { HAS_JJ, repository, serve, writeFiles } from './.helpers/working-tree.mts'

/** Close the linked checkout's session before trying to remove it from the main checkout. */
async function organize(worktree: string, action: object) {
  const lifetime = new AbortController()
  const routes = createHandlers({
    fs: createFakeFs(), subprocess: createFakeSubprocess(),
    scopes: { get: () => ({ cwd: worktree }), directories: () => [worktree] },
  } as never, { signal: lifetime.signal })
  try {
    return await postJson(routes.organizeFiles, '/api/vcs.files', { scopeId: 'copy', repo: worktree, ...action })
  } finally {
    lifetime.abort()
  }
}

function linked(t: TestContext) {
  const { root, routes } = serve(t, repository({ 'base.txt': 'base\n' }))
  const worktree = join(root, 'copy')
  git(root, ['worktree', 'add', '-qb', 'topic', worktree])
  const metadata = git(worktree, ['rev-parse', '--absolute-git-dir'])
  assert.equal(metadata, join(root, '.git', 'worktrees', 'copy'))
  const remove = () => postJson(routes.worktreeOp, '/api/vcs.worktree', {
    scopeId: 's', repo: root, action: 'remove', worktree,
  })
  return { root, worktree, metadata, remove }
}

test('removing a clean Git worktree preserves its recent deletions until they are recovered', async t => {
  const { root, worktree, metadata, remove } = linked(t)
  writeFiles(worktree, { notes: 'local notes' })
  const deletion = await organize(worktree, { action: 'delete', paths: ['notes'], ask: 'never' })
  assert.equal(deletion.body.outcome, 'done')
  const saved = join(metadata, 'repo-atelier', 'trash', deletion.body.undo.id, '0')
  assert.equal(readFileSync(saved, 'utf8'), 'local notes')
  assert.equal(git(worktree, ['status', '--porcelain']), '')

  const refusal = await remove()
  assert.deepEqual([refusal.status, refusal.body.error?.code], [409, 'worktree-trash'])
  assert.deepEqual(refusal.body.error.paths, ['notes'])
  assert.equal(git(worktree, ['branch', '--show-current']), 'topic')
  assert.equal(readFileSync(saved, 'utf8'), 'local notes')
  assert.equal((await organize(worktree, { action: 'undo', undo: deletion.body.undo })).body.outcome, 'undone')
  assert.equal(readFileSync(join(worktree, 'notes'), 'utf8'), 'local notes')

  git(worktree, ['add', 'notes'])
  git(worktree, ['commit', '-qm', 'keep notes'])
  assert.equal((await remove()).status, 200, 'the empty trash directory left after undo does not block removal')
  assert.ok(!existsSync(worktree))
  assert.equal(git(root, ['show', 'topic:notes']), 'local notes')
})

test('expired deletions allow removal and another checkout keeps its own trash', async t => {
  const { root, worktree, metadata, remove } = linked(t)
  const expired = `${(Date.now() - (TRASH_DAYS + 1) * 86_400_000).toString(36)}-0123456789abcdef`
  writeFiles(metadata, {
    [`repo-atelier/trash/${expired}/0`]: 'old',
    [`repo-atelier/trash/${expired}/manifest.json`]: JSON.stringify({ paths: ['old'] }),
  })
  writeFiles(root, { notes: 'main notes' })
  const deletion = await organize(root, { action: 'delete', paths: ['notes'], ask: 'never' })
  assert.equal(deletion.body.outcome, 'done')
  assert.equal((await remove()).status, 200)
  assert.ok(!existsSync(worktree))
  assert.equal((await organize(root, { action: 'undo', undo: deletion.body.undo })).body.outcome, 'undone')
  assert.equal(readFileSync(join(root, 'notes'), 'utf8'), 'main notes')
})

test('worktree removal preserves unrecognized trash entries', async t => {
  const { metadata, remove } = linked(t)
  writeFiles(metadata, { 'repo-atelier/trash/unfinished/0': 'partial recovery' })
  const refusal = await remove()
  assert.equal(refusal.body.error?.code, 'worktree-trash')
  assert.equal(readFileSync(join(metadata, 'repo-atelier/trash/unfinished/0'), 'utf8'), 'partial recovery')
})

test('trash messages only sample safe relative names with surviving copies', async t => {
  const { metadata, remove } = linked(t)
  const directory = join(metadata, 'repo-atelier', 'trash', `${Date.now().toString(36)}-0123456789abcdef`)
  writeFiles(directory, { '1': 'local', 'manifest.json': JSON.stringify({ paths: ['missing', 'folder/notes'] }) })
  assert.deepEqual((await remove()).body.error?.paths, ['folder/notes'])
  for (const manifest of ['broken', JSON.stringify({ paths: ['missing', metadata] })]) {
    writeFiles(directory, { 'manifest.json': manifest })
    const refusal = await remove()
    assert.deepEqual([refusal.body.error?.code, refusal.body.error?.paths], ['worktree-trash', []])
    assert.equal(readFileSync(join(directory, '1'), 'utf8'), 'local')
  }
})

test('worktree removal refuses redirected trash storage', async t => {
  const { root, worktree, metadata, remove } = linked(t)
  const target = join(root, 'empty')
  mkdirSync(target)
  symlinkSync(target, join(metadata, 'repo-atelier'), 'dir')
  assert.equal((await remove()).body.error?.code, 'worktree-trash')
  assert.ok(existsSync(worktree))
})

const supportsRemove = HAS_JJ && (() => {
  try { execFileSync('jj', ['workspace', 'remove', '-h'], { stdio: 'ignore' }); return true } catch { return false }
})()

for (const colocated of [false, true]) {
  test(`Jujutsu protects trash in ${colocated ? 'colocated Git' : 'workspace'} metadata`, { skip: !supportsRemove }, async t => {
    const { root, routes } = serve(t, cwd => {
      execFileSync('jj', ['git', 'init', colocated ? '--colocate' : '--no-colocate', cwd], { cwd, stdio: 'ignore' })
      writeFiles(cwd, { base: 'base' })
      execFileSync('jj', ['commit', '-m', 'base'], { cwd, stdio: 'ignore' })
      execFileSync('jj', ['workspace', 'add', 'copy'], { cwd, stdio: 'ignore' })
    })
    const worktree = join(root, 'copy')
    const run = (action: string) => postJson(routes.worktreeOp, '/api/vcs.worktree', { scopeId: 's', repo: root, action, worktree })
    const metadata = colocated ? git(worktree, ['rev-parse', '--absolute-git-dir']) : join(worktree, '.jj')
    const saved = join('repo-atelier', 'trash', `${Date.now().toString(36)}-0123456789abcdef`, '0')
    writeFiles(metadata, { [saved]: 'local notes' })
    const refusal = await run(colocated ? 'forget' : 'remove')
    assert.deepEqual([refusal.body.error?.code, refusal.body.error?.paths], ['worktree-trash', []])
    if (!colocated) assert.equal((await run('forget')).status, 200, 'forget keeps the workspace files and its .jj trash')
    assert.equal(readFileSync(join(metadata, saved), 'utf8'), 'local notes')
  })
}
