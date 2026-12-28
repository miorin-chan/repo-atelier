/**
 * Quick edits through the real routes: a save replaces exactly the content
 * that was opened, inside the scope's directory, and leaves everything else.
 */

import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { EDIT_MAX_BYTES, lineEndingOf, toLineFeeds, withLineEnding } from '../dist/core/edit.js'
import { GIT_WORKTREE_CAPABILITIES } from '../dist/core/capabilities.js'
import { createHandlers } from '../dist/node/index.js'
import { applyGitTestEnv, callJson, createFakeFs, createFakeSubprocess, git, initRepo, postJson, route } from './.helpers/host-harness.mts'

applyGitTestEnv()
process.env.JJ_CONFIG = '/dev/null'
process.env.JJ_USER = 'Test User'
process.env.JJ_EMAIL = 'test@example.com'

const HAS_JJ = (() => {
  try {
    execFileSync('jj', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const EDIT = '/api/vcs.edit'

/** Route handlers over one directory whose filesystem guards writes by version, as DSH's does. */
function serve(t: TestContext, setup: (cwd: string) => void, { below = '', failWrite = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atelier-edit-')))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  setup(root)
  const cwd = join(root, below)
  const base = createFakeFs()
  const versionOf = (path: string) => {
    const info = statSync(path, { bigint: true })
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  }
  const policies: unknown[] = []
  const lifetime = new AbortController()
  t.after(() => { lifetime.abort() })
  const routes = createHandlers({
    fs: {
      ...base,
      async stat(target: { targetKey: string }) {
        const info = await base.stat(target)
        return info === undefined ? undefined : { ...info, version: versionOf(target.targetKey) }
      },
      async writeText(target: { targetKey: string }, text: string, guard: { kind: string, version: string }, _signal: unknown, policy: unknown) {
        policies.push(policy)
        if (failWrite) throw Object.assign(new Error(`EACCES ${target.targetKey}`), { code: 'FS_PERMISSION_DENIED' })
        assert.equal(guard.kind, 'replaceIfVersion')
        if (guard.version !== versionOf(target.targetKey)) throw Object.assign(new Error('changed'), { code: 'FS_STALE_VERSION' })
        writeFileSync(target.targetKey, text)
        return { version: versionOf(target.targetKey) }
      },
    },
    subprocess: createFakeSubprocess(),
    scopes: { get: (id: string) => id === 's' ? { cwd } : undefined, directories: () => [cwd] },
  } as never, { signal: lifetime.signal })
  const open = (path: string, extra = {}) => callJson(routes.editFile, route(EDIT, { scopeId: 's', repo: root, path, ...extra }))
  const save = (file: object, extra = {}) => postJson(routes.saveFile, EDIT, { scopeId: 's', repo: root, ...file, ...extra })
  return { root, cwd, routes, policies, open, save }
}

/** One committed repository holding the given files. */
function repository(files: Record<string, string | Buffer>) {
  return (root: string) => {
    initRepo(root)
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    git(root, ['add', '-A'])
    git(root, ['commit', '-qm', 'init'])
  }
}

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

test('a failed write is reported without the host path', async t => {
  const { root, open, save } = serve(t, repository({ 'a.txt': 'one\n' }), { failWrite: true })
  const answer = await save({ ...(await open('a.txt')).body, text: 'two\n' })
  assert.deepEqual([answer.status, answer.body.error.code], [500, 'file-write-failed'])
  assert.ok(!JSON.stringify(answer.body).includes(root))
})

test('a Jujutsu working copy takes the edit in its next snapshot', { skip: !HAS_JJ }, async t => {
  const { root, open, save } = serve(t, root => {
    execFileSync('jj', ['git', 'init', '--no-colocate', root], { stdio: 'ignore' })
    writeFileSync(join(root, 'a.txt'), 'one\n')
  })
  const opened = await open('a.txt')
  assert.equal(opened.status, 200)
  assert.equal((await save({ ...opened.body, text: 'two\n' })).status, 200)
  assert.equal(execFileSync('jj', ['file', 'show', '-r', '@', 'a.txt'], { cwd: root, encoding: 'utf8' }), 'two\n')
})
