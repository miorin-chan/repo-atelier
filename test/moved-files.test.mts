/**
 * A move that Git has not been told about reads as one rename, is staged as
 * one, and stops being one as soon as the content differs.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { git, postJson } from './.helpers/host-harness.mts'
import { repository, serve, writeFiles } from './.helpers/working-tree.mts'

/** The unstaged and untracked rows as `letter old -> new`. */
const rows = ({ groups }: any) => [...groups.unstaged, ...groups.untracked].map((entry: any) => (
  `${entry.untracked ? '?' : entry.status} ${entry.origPath === undefined ? '' : `${entry.origPath} -> `}${entry.path}`
))

test('a moved file is one row, and an untracked directory lists what else is in it', async t => {
  const { root, get } = serve(t, repository({ 'src/a.ts': 'alpha\n', 'src/b.ts': 'beta\n', 'c.ts': 'gamma\n', 'twin/1.ts': 'same\n', 'twin/2.ts': 'same\n', 'empty.txt': '' }))
  mkdirSync(join(root, 'lib/deep'), { recursive: true })
  renameSync(join(root, 'src/a.ts'), join(root, 'lib/deep/a.ts'))
  renameSync(join(root, 'c.ts'), join(root, 'd.ts'))
  renameSync(join(root, 'twin'), join(root, 'pair'))
  renameSync(join(root, 'empty.txt'), join(root, 'blank.txt'))
  writeFiles(root, { 'lib/new.ts': 'one\ntwo\n', 'other/x.ts': 'x\n' })
  const { body } = await get('status', {})
  assert.deepEqual(rows(body), [
    'R c.ts -> d.ts', 'D empty.txt', 'R src/a.ts -> lib/deep/a.ts', 'R twin/1.ts -> pair/1.ts', 'R twin/2.ts -> pair/2.ts',
    '? blank.txt', '? lib/new.ts', '? other/',
  ])
  assert.deepEqual([body.total, body.untrackedAdded], [8, 3])
  const diff = (await get('diff', { scope: 'unstaged', path: 'lib/deep/a.ts', oldPath: 'src/a.ts' })).body
  assert.deepEqual([diff.kind, diff.before, diff.after, diff.hunks], ['text', true, true, []])
})

test('a file that changed after its move, a link, and an edited original stay apart', async t => {
  const { root, get } = serve(t, repository({ 'a.ts': 'alpha\n', 'b.ts': 'beta\n', 'c.ts': 'gamma\n' }))
  rmSync(join(root, 'a.ts'))
  writeFileSync(join(root, 'a2.ts'), 'alpha\nmore\n')
  rmSync(join(root, 'b.ts'))
  symlinkSync('c.ts', join(root, 'b2.ts'))
  writeFileSync(join(root, 'c2.ts'), 'gamma\n')
  assert.deepEqual(rows((await get('status', {})).body), ['D a.ts', 'D b.ts', '? a2.ts', '? b2.ts', '? c2.ts'])
  assert.equal((await get('diff', { scope: 'unstaged', path: 'a2.ts', oldPath: 'a.ts' })).body.error.code, 'stale-diff')
})

test('staging a moved row stages both names, alone or with others', async t => {
  const { root, routes, get } = serve(t, repository({ 'a.ts': 'alpha\n', 'b.ts': 'beta\n', 'c.ts': 'gamma\n' }))
  const stage = (body: object) => postJson(routes.stage, '/api/vcs.stage', { scopeId: 's', repo: root, scope: 'unstaged', ...body })
  const staged = () => git(root, ['diff', '--cached', '--name-status', '-M'])
  mkdirSync(join(root, 'lib'))
  // The index already holds an edit of the first file, which stays staged under its old name until then.
  writeFileSync(join(root, 'a.ts'), 'alpha 2\n')
  git(root, ['add', 'a.ts'])
  for (const name of ['a.ts', 'b.ts']) renameSync(join(root, name), join(root, 'lib', name))
  const status = (await get('status', {})).body
  assert.deepEqual([status.groups.staged.map((entry: any) => entry.path), rows(status)], [['a.ts'], ['R a.ts -> lib/a.ts', 'R b.ts -> lib/b.ts']])

  assert.equal((await stage({ path: 'lib/b.ts', oldPath: 'b.ts' })).status, 200)
  assert.equal(staged(), 'M\ta.ts\nR100\tb.ts\tlib/b.ts')
  writeFileSync(join(root, 'c.ts'), 'changed\n')
  assert.equal((await stage({ files: [{ path: 'lib/a.ts', oldPath: 'a.ts' }, { path: 'c.ts' }] })).status, 200)
  assert.equal(git(root, ['status', '--porcelain', '--no-renames']), 'D  a.ts\nD  b.ts\nM  c.ts\nA  lib/a.ts\nA  lib/b.ts'.trim())

  // Refused: an old name that is still on disk, or a new one that is not there.
  for (const file of [{ path: 'new.ts', oldPath: 'c.ts' }, { path: 'nowhere.ts', oldPath: 'a.ts' }]) {
    assert.equal((await stage(file)).body.error.code, 'stale-diff', JSON.stringify(file))
  }
})
