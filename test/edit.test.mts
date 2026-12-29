/**
 * Quick edits through the real routes: a save replaces exactly the content
 * that was opened, inside the scope's directory, and leaves everything else.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { EDIT_MAX_BYTES, lineEndingOf, toLineFeeds, withLineEnding } from '../dist/core/edit.js'
import { GIT_WORKTREE_CAPABILITIES } from '../dist/core/capabilities.js'
import { git } from './.helpers/host-harness.mts'
import { HAS_JJ, jjRepository, repository, serve } from './.helpers/working-tree.mts'

test('a line ending is one kind throughout, and restoring it is exact', () => {
  assert.equal(lineEndingOf(''), 'lf')
  assert.equal(lineEndingOf('a\nb\n'), 'lf')
  assert.equal(lineEndingOf('a\r\nb\r\n'), 'crlf')
  assert.equal(withLineEnding(toLineFeeds('a\r\n\r\nb'), 'crlf'), 'a\r\n\r\nb')
  // Rejected: a mix, in either order, or a bare carriage return.
  for (const mixed of ['a\r\nb\n', 'a\nb\r\n', 'a\rb', 'a\r\r\n', '\n\r\n']) assert.equal(lineEndingOf(mixed), null, JSON.stringify(mixed))
})

test('a save writes the working tree alone and keeps the index and the line endings', async t => {
  const { root, cwd, policies, open, save } = serve(t, repository({ 'src/a.txt': 'one\ntwo\n', 'dos.txt': 'one\r\ntwo\r\n' }))
  const opened = await open('src/a.txt')
  assert.equal(opened.status, 200)
  assert.deepEqual({ ...opened.body, version: '' }, { path: 'src/a.txt', text: 'one\ntwo\n', lineEnding: 'lf', version: '' })
  const saved = await save({ ...opened.body, text: 'one\n2\n' })
  assert.equal(saved.status, 200)
  // The answer names the version now on disk, so the next save starts from it.
  assert.deepEqual(saved.body, { path: 'src/a.txt', version: (await open('src/a.txt')).body.version })
  assert.equal(readFileSync(join(root, 'src/a.txt'), 'utf8'), 'one\n2\n')
  assert.equal(git(root, ['diff', '--cached', '--name-only']), '')
  assert.equal(git(root, ['diff', '--name-only']), 'src/a.txt')
  assert.deepEqual(policies, [{ mode: 'workspace-write', workspaceRoot: cwd, scope: 's' }])

  const dos = (await open('dos.txt')).body
  assert.deepEqual([dos.text, dos.lineEnding], ['one\ntwo\n', 'crlf'])
  assert.equal((await save({ ...dos, text: 'one\nzwei\n' })).status, 200)
  assert.equal(readFileSync(join(root, 'dos.txt'), 'utf8'), 'one\r\nzwei\r\n')
})

test('a save is refused once the file changed, or left, since it was opened', async t => {
  const { root, open, save } = serve(t, repository({ 'a.txt': 'one\n', 'gone.txt': 'one\n' }))
  const opened = (await open('a.txt')).body
  writeFileSync(join(root, 'a.txt'), 'agent wrote this\n')
  const refused = await save({ ...opened, text: 'mine\n' })
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'file-changed'])
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'agent wrote this\n')

  const gone = (await open('gone.txt')).body
  rmSync(join(root, 'gone.txt'))
  const missing = await save({ ...gone, text: 'mine\n' })
  assert.deepEqual([missing.status, missing.body.error.code], [404, 'not-found'])
  assert.throws(() => statSync(join(root, 'gone.txt')))
})

test('only regular text files with one line ending and a modest size open', async t => {
  const { root, open, save } = serve(t, repository({
    'mixed.txt': 'a\r\nb\n', 'nul.bin': Buffer.from([1, 0, 2]), 'latin.txt': Buffer.from([0x63, 0xe9]),
    'full.txt': 'x'.repeat(EDIT_MAX_BYTES), 'big.txt': 'x'.repeat(EDIT_MAX_BYTES + 1), 'dir/a.txt': 'a\n',
  }))
  symlinkSync('dir/a.txt', join(root, 'link.txt'))
  for (const path of ['mixed.txt', 'nul.bin', 'latin.txt', 'link.txt', 'dir']) {
    const answer = await open(path)
    assert.deepEqual([answer.status, answer.body.error?.code], [409, 'file-not-editable'], path)
  }
  assert.equal((await open('big.txt')).body.error.code, 'file-too-large')
  assert.equal((await open('absent.txt')).body.error.code, 'not-found')
  const full = await open('full.txt')
  assert.equal(full.status, 200)
  const grown = await save({ ...full.body, text: `${full.body.text}y` })
  assert.deepEqual([grown.status, grown.body.error.code], [413, 'file-too-large'])
  assert.equal(statSync(join(root, 'full.txt')).size, EDIT_MAX_BYTES)
})

test('an edit stays in the repository, the scope directory, and the entry checkout', async t => {
  const { root, open, save, policies } = serve(t, root => {
    repository({ 'outside.txt': 'one\n', 'pkg/inside.txt': 'one\n' })(root)
    symlinkSync(tmpdir(), join(root, 'pkg/escape'))
  }, { below: 'pkg' })
  const inside = await open('pkg/inside.txt')
  assert.equal(inside.status, 200)
  const outside = await open('outside.txt')
  assert.deepEqual([outside.status, outside.body.error.code], [409, 'file-outside-scope'])
  assert.equal((await save({ ...inside.body, path: 'outside.txt', text: 'x' })).body.error.code, 'file-outside-scope')
  for (const path of ['../a', '/etc/hosts', '.git/config', 'sub/.jj/repo', 'pkg/escape/a.txt']) {
    assert.equal((await open(path)).body.error.code, 'bad-request', path)
  }
  assert.equal((await open('pkg/inside.txt', { worktree: root })).body.error.code, 'forbidden')
  assert.equal((await save({ ...inside.body, worktree: root })).body.error.code, 'forbidden')
  assert.equal(GIT_WORKTREE_CAPABILITIES.fileEdit, false)
  for (const broken of [{ text: 'a\r\n' }, { text: 'a\0' }, { text: 1 }, { lineEnding: 'cr' }, { version: '' }, { path: undefined }]) {
    assert.equal((await save({ ...inside.body, ...broken })).status, 400, JSON.stringify(broken))
  }
  assert.deepEqual(policies, [], 'no rejected request reaches the filesystem')
  assert.equal(readFileSync(join(root, 'pkg/inside.txt'), 'utf8'), 'one\n')
})

test('a link into repository metadata does not make it editable', async t => {
  const { root, open, save } = serve(t, root => {
    repository({ 'a.txt': 'one\n' })(root)
    symlinkSync('.git', join(root, 'metadata'))
  })
  const config = readFileSync(join(root, '.git/config'), 'utf8')
  assert.equal((await open('metadata/config')).body.error.code, 'bad-request')
  const { version } = (await open('a.txt')).body
  assert.equal((await save({ path: 'metadata/config', text: 'x\n', lineEnding: 'lf', version })).body.error.code, 'bad-request')
  assert.equal(readFileSync(join(root, '.git/config'), 'utf8'), config)
})

test('a failed write is reported without the host path', async t => {
  const { root, open, save } = serve(t, repository({ 'a.txt': 'one\n' }), { failWrite: true })
  const answer = await save({ ...(await open('a.txt')).body, text: 'two\n' })
  assert.deepEqual([answer.status, answer.body.error.code], [500, 'file-write-failed'])
  assert.ok(!JSON.stringify(answer.body).includes(root))
})

test('a Jujutsu working copy takes the edit in its next snapshot', { skip: !HAS_JJ }, async t => {
  const { root, open, save } = serve(t, jjRepository({ 'a.txt': 'one\n' }))
  const opened = await open('a.txt')
  assert.equal(opened.status, 200)
  assert.equal((await save({ ...opened.body, text: 'two\n' })).status, 200)
  assert.equal(execFileSync('jj', ['file', 'show', '-r', '@', 'a.txt'], { cwd: root, encoding: 'utf8' }), 'two\n')
})

test('an unresolved Jujutsu file is read-only even with no diff and a previously opened version', { skip: !HAS_JJ }, async t => {
  const { root, open, save, policies } = serve(t, jjRepository({ 'a.txt': 'base\n', 'ok.txt': 'ordinary\n' }))
  const jj = (...args: string[]) => execFileSync('jj', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' })
  const path = join(root, 'a.txt')
  jj('new', '-m', 'left')
  writeFileSync(path, 'left\n')
  jj('bookmark', 'create', 'left')
  jj('new', '@-', '-m', 'right')
  writeFileSync(path, 'right\n')
  const original = await open('a.txt')
  assert.equal(original.status, 200)
  jj('new', '@', 'left')
  assert.equal(jj('diff', '--summary'), '')
  const markers = readFileSync(path, 'utf8')
  const operation = () => jj('--ignore-working-copy', 'op', 'log', '-G', '-n', '1', '-T', 'id')
  const before = operation()
  assert.equal((await open('ok.txt')).status, 200)
  for (const refused of [await open('a.txt'), await save({ ...original.body, text: 'replacement\n' })]) {
    assert.deepEqual([refused.status, refused.body.error?.code], [409, 'file-not-editable'])
  }
  assert.deepEqual(policies, [])
  assert.equal(readFileSync(path, 'utf8'), markers)
  assert.equal(operation(), before)
  writeFileSync(path, 'resolved\n')
  jj('status')
  assert.equal((await open('a.txt')).status, 200)
})
