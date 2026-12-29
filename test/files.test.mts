/**
 * Organizing working-tree files through the real route: nothing is
 * overwritten or lost, the index stays as it is, and the answer to every
 * action takes it back exactly.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { movedPath, topmostPaths } from '../dist/core/files.js'
import { git, initRepo } from './.helpers/host-harness.mts'
import { HAS_JJ, jjRepository, repository, serve, writeFiles } from './.helpers/working-tree.mts'

/** Every path below a directory with its content, leaving metadata out. */
function snapshot(root: string, dir = ''): Record<string, string> {
  return Object.assign({}, ...readdirSync(join(root, dir), { withFileTypes: true }).filter(entry => !['.git', '.jj'].includes(entry.name)).map(entry => {
    const path = `${dir}${entry.name}`
    if (entry.isDirectory()) return { [`${path}/`]: '', ...snapshot(root, `${path}/`) }
    return { [path]: entry.isSymbolicLink() ? `-> ${readlinkSync(join(root, path))}` : readFileSync(join(root, path), 'utf8') }
  }))
}

const trashOf = (root: string) => join(root, '.git/repo-atelier/trash')
const refusal = ({ status, body }: { status: number, body: any }) => [status, body.error?.code, body.error?.path]

test('a move carries what lies below it, and a nested selection counts once', () => {
  const moves = [{ from: 'src/', to: 'lib/core/' }, { from: 'a.txt', to: 'b.txt' }]
  assert.deepEqual(['src/', 'src/x/y.ts', 'a.txt', 'src2/x', 'a.txt.bak'].map(path => movedPath(path, moves)),
    ['lib/core/', 'lib/core/x/y.ts', 'b.txt', 'src2/x', 'a.txt.bak'])
  assert.deepEqual(topmostPaths(['src/x/y.ts', 'src/', 'src2/x', 'src/']), ['src/', 'src2/x'])
})

test('creating makes the missing directories too, and undo removes exactly what it made', async t => {
  const { root, cwd, policies, organize } = serve(t, repository({ 'src/a.ts': 'a\n' }))
  const before = snapshot(root)
  const file = await organize({ action: 'create', path: 'src/themes/dark/base.css' })
  assert.deepEqual([file.status, file.body.outcome, file.body.undo.dirs], [200, 'done', ['src/themes/', 'src/themes/dark/']])
  assert.equal(readFileSync(join(root, 'src/themes/dark/base.css'), 'utf8'), '')
  assert.deepEqual(policies, [{ mode: 'workspace-write', workspaceRoot: cwd, scope: 's' }])
  const dir = await organize({ action: 'create', path: 'src/themes/light/' })
  assert.deepEqual([dir.body.undo.path, dir.body.undo.dirs], ['src/themes/light/', []])
  assert.ok(statSync(join(root, 'src/themes/light')).isDirectory())

  // Undone out of order, the directory another entry still uses stays.
  assert.deepEqual((await organize({ action: 'undo', undo: file.body.undo })).body, { outcome: 'undone' })
  assert.deepEqual(readdirSync(join(root, 'src/themes')), ['light'])
  assert.equal((await organize({ action: 'undo', undo: dir.body.undo })).status, 200)
  rmSync(join(root, 'src/themes'), { recursive: true })
  assert.deepEqual(snapshot(root), before)
})

test('creating never replaces an entry, and undo keeps one that was filled since', async t => {
  const { root, organize } = serve(t, repository({ 'src/a.ts': 'a\n' }))
  for (const [path, taken] of [['src/a.ts', 'src/a.ts'], ['src/', 'src'], ['src', 'src'], ['src/a.ts/b.ts', 'src/a.ts']]) {
    assert.deepEqual(refusal(await organize({ action: 'create', path })), [409, 'file-exists', taken], path)
  }
  assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'a\n')

  const file = (await organize({ action: 'create', path: 'new.ts' })).body.undo
  writeFileSync(join(root, 'new.ts'), 'an agent wrote this\n')
  assert.deepEqual(refusal(await organize({ action: 'undo', undo: file })), [409, 'file-undo-stale', 'new.ts'])
  const dir = (await organize({ action: 'create', path: 'made/' })).body.undo
  writeFileSync(join(root, 'made/x'), 'x')
  assert.deepEqual(refusal(await organize({ action: 'undo', undo: dir })), [409, 'file-undo-stale', 'made'])
  assert.equal(readFileSync(join(root, 'new.ts'), 'utf8'), 'an agent wrote this\n')
  assert.equal(readFileSync(join(root, 'made/x'), 'utf8'), 'x')
})

test('a failed creation leaves no directories behind', async t => {
  const { root, organize } = serve(t, repository({ 'a.txt': 'a\n' }), { failWrite: true })
  const answer = await organize({ action: 'create', path: 'x/y/z.txt' })
  assert.deepEqual([answer.status, answer.body.error.code], [500, 'file-action-failed'])
  assert.ok(!JSON.stringify(answer.body).includes(root))
  assert.deepEqual(Object.keys(snapshot(root)), ['a.txt'])
})

test('a move takes files, links, and directories along without touching the index, and undo brings them back', async t => {
  const { root, organize } = serve(t, root => {
    repository({ 'src/a.ts': 'a\n', 'src/deep/b.ts': 'b\n', 'run.sh': '#!/bin/sh\n' })(root)
    chmodSync(join(root, 'run.sh'), 0o755)
    symlinkSync('src/a.ts', join(root, 'link'))
    writeFileSync(join(root, 'src/untracked.txt'), 'only here\n')
  })
  const before = snapshot(root)
  const index = git(root, ['ls-files', '-s'])
  const moved = await organize({ action: 'move', moves: [
    { from: 'src/', to: 'packages/core/src/' }, { from: 'run.sh', to: 'bin/run.sh' }, { from: 'link', to: 'bin/link' },
  ] })
  assert.equal(moved.status, 200)
  assert.deepEqual(moved.body.undo, {
    kind: 'move',
    moves: [{ from: 'packages/core/src/', to: 'src/' }, { from: 'bin/run.sh', to: 'run.sh' }, { from: 'bin/link', to: 'link' }],
    dirs: ['packages/', 'packages/core/', 'bin/'],
  })
  const after = snapshot(root)
  assert.deepEqual([after['packages/core/src/deep/b.ts'], after['packages/core/src/untracked.txt'], after['bin/link']], ['b\n', 'only here\n', '-> src/a.ts'])
  assert.equal(statSync(join(root, 'bin/run.sh')).mode & 0o777, 0o755)
  assert.ok(!existsSync(join(root, 'src')))
  assert.equal(git(root, ['ls-files', '-s']), index)

  assert.equal((await organize({ action: 'undo', undo: moved.body.undo })).status, 200)
  assert.deepEqual(snapshot(root), before)
})

test('a move is refused whole when one name is taken, and can change only the case of a name', async t => {
  const { root, organize } = serve(t, repository({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'dir/b.txt': 'other\n', 'dir/c.txt': 'c\n' }))
  const before = snapshot(root)
  const rejected: [object[], unknown[]][] = [
    [[{ from: 'a.txt', to: 'dir/a.txt' }, { from: 'b.txt', to: 'dir/b.txt' }], [409, 'file-exists', 'dir/b.txt']],
    [[{ from: 'a.txt', to: 'x' }, { from: 'b.txt', to: 'x' }], [409, 'file-exists', 'x']],
    [[{ from: 'a.txt', to: 'b.txt/a.txt' }], [409, 'file-exists', 'b.txt']],
    [[{ from: 'dir/', to: 'dir/inner/' }], [400, 'bad-request', undefined]],
    [[{ from: 'dir/', to: 'x/' }, { from: 'dir/c.txt', to: 'c.txt' }], [400, 'bad-request', undefined]],
    [[{ from: 'gone.txt', to: 'x' }], [404, 'not-found', undefined]],
    [[{ from: 'dir/', to: 'x' }], [400, 'bad-request', undefined]],
    [[], [400, 'bad-request', undefined]],
  ]
  for (const [moves, expected] of rejected) assert.deepEqual(refusal(await organize({ action: 'move', moves })), expected, JSON.stringify(moves))
  assert.deepEqual(snapshot(root), before)

  assert.equal((await organize({ action: 'move', moves: [{ from: 'a.txt', to: 'A.txt' }, { from: 'dir/', to: 'Dir/' }] })).status, 200)
  assert.deepEqual(readdirSync(root).filter(name => name !== '.git').sort(), ['A.txt', 'Dir', 'b.txt'])
})

test('a move that fails halfway puts back what it had moved', { skip: process.getuid?.() === 0 }, async t => {
  const { root, organize } = serve(t, repository({ 'a.txt': 'a\n', 'locked/b.txt': 'b\n' }))
  const before = snapshot(root)
  chmodSync(join(root, 'locked'), 0o555)
  const answer = await organize({ action: 'move', moves: [{ from: 'a.txt', to: 'new/a.txt' }, { from: 'locked/b.txt', to: 'new/b.txt' }] })
  chmodSync(join(root, 'locked'), 0o755)
  assert.deepEqual([answer.status, answer.body.error.code], [500, 'file-action-failed'])
  assert.deepEqual(snapshot(root), before)
})

test('undoing a move does not replace what took the old name', async t => {
  const { root, organize } = serve(t, repository({ 'a.txt': 'a\n' }))
  const { undo } = (await organize({ action: 'move', moves: [{ from: 'a.txt', to: 'b.txt' }] })).body
  writeFileSync(join(root, 'a.txt'), 'new\n')
  assert.deepEqual(refusal(await organize({ action: 'undo', undo })), [409, 'file-exists', 'a.txt'])
  assert.deepEqual(snapshot(root), { 'a.txt': 'new\n', 'b.txt': 'a\n' })
})

test('a deletion asks only about content Git has not recorded, and undo restores all of it', async t => {
  const { root, organize } = serve(t, root => {
    repository({ '.gitignore': 'cache/\n', 'clean.txt': 'clean\n', 'src/a.ts': 'a\n', 'src/b.ts': 'b\n', 'src/run': 'run\n' })(root)
    chmodSync(join(root, 'src/run'), 0o755)
    symlinkSync('nowhere', join(root, 'src/link'))
    writeFiles(root, { 'src/b.ts': 'changed\n', 'src/new.bin': Buffer.from([0, 255, 1]), 'src/cache/x/y': 'cached\n', 'staged.txt': 'staged\n' })
    git(root, ['add', 'staged.txt'])
  })
  const always = await organize({ action: 'delete', paths: ['clean.txt'], ask: 'always' })
  assert.deepEqual(always.body, { outcome: 'confirm', unrecorded: { paths: [], total: 0, more: false } })
  // The index holds these in full, so nothing is asked.
  for (const path of ['clean.txt', 'staged.txt']) {
    assert.equal((await organize({ action: 'delete', paths: [path], ask: 'unrecorded' })).body.outcome, 'done', path)
  }
  const before = snapshot(root)
  const bytes = readFileSync(join(root, 'src/new.bin'))
  const asked = await organize({ action: 'delete', paths: ['src/', 'src/a.ts'], ask: 'unrecorded' })
  assert.deepEqual([asked.status, asked.body.outcome, asked.body.unrecorded.total], [200, 'confirm', 5])
  assert.deepEqual(asked.body.unrecorded.paths.toSorted(), ['src/b.ts', 'src/cache/', 'src/link', 'src/new.bin', 'src/run'])
  assert.deepEqual(snapshot(root), before)

  const index = git(root, ['ls-files', '-s'])
  const deleted = await organize({ action: 'delete', paths: ['src/', 'src/a.ts'], ask: 'never' })
  assert.deepEqual([deleted.body.outcome, existsSync(join(root, 'src'))], ['done', false])
  assert.equal(git(root, ['ls-files', '-s']), index)
  assert.equal((await organize({ action: 'undo', undo: deleted.body.undo })).status, 200)
  assert.deepEqual(snapshot(root), before)
  assert.deepEqual(readFileSync(join(root, 'src/new.bin')), bytes)
  assert.equal(lstatSync(join(root, 'src/run')).mode & 0o777, 0o755)
  assert.equal((await organize({ action: 'undo', undo: deleted.body.undo })).status, 404, 'one deletion is undone once')
})

test('undoing a deletion recreates a missing parent, and never replaces a new file', async t => {
  const { root, organize } = serve(t, repository({ 'dir/a.txt': 'a\n', 'b.txt': 'b\n' }))
  const nested = (await organize({ action: 'delete', paths: ['dir/a.txt'], ask: 'unrecorded' })).body.undo
  rmSync(join(root, 'dir'), { recursive: true })
  assert.equal((await organize({ action: 'undo', undo: nested })).status, 200)
  assert.equal(readFileSync(join(root, 'dir/a.txt'), 'utf8'), 'a\n')

  const taken = (await organize({ action: 'delete', paths: ['b.txt'], ask: 'unrecorded' })).body.undo
  writeFileSync(join(root, 'b.txt'), 'new\n')
  assert.deepEqual(refusal(await organize({ action: 'undo', undo: taken })), [409, 'file-exists', 'b.txt'])
  assert.equal(readFileSync(join(root, 'b.txt'), 'utf8'), 'new\n')
  rmSync(join(root, 'b.txt'))
  assert.equal((await organize({ action: 'undo', undo: taken })).status, 200, 'the deleted file was still kept')
  assert.equal(readFileSync(join(root, 'b.txt'), 'utf8'), 'b\n')
})

test('deleted files are dropped after a week, and only they', async t => {
  const { root, organize } = serve(t, repository({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' }))
  const ids = []
  for (const paths of [['a.txt'], ['b.txt']]) ids.push((await organize({ action: 'delete', paths, ask: 'unrecorded' })).body.undo.id)
  const age = (id: string, days: number) => {
    const old = `${(Date.now() - days * 86_400_000).toString(36)}-${id.split('-')[1]}`
    renameSync(join(trashOf(root), id), join(trashOf(root), old))
    return old
  }
  const [expired, kept] = [age(ids[0], 8), age(ids[1], 6)]
  mkdirSync(join(trashOf(root), 'notes'))
  const latest = (await organize({ action: 'delete', paths: ['c.txt'], ask: 'unrecorded' })).body.undo.id
  assert.deepEqual(readdirSync(trashOf(root)).sort(), [kept, latest, 'notes'].sort())
  assert.equal((await organize({ action: 'undo', undo: { kind: 'delete', id: expired } })).body.error.code, 'not-found')
  assert.equal((await organize({ action: 'undo', undo: { kind: 'delete', id: kept } })).status, 200)
})

test('nested repositories, conflicts, and a directory another session works in stay where they are', async t => {
  const { root, organize } = serve(t, root => {
    repository({ 'a.txt': 'base\n', 'used/deep/x': 'x\n', 'mods/keep': 'k\n' })(root)
    initRepo(join(root, 'mods/clone'))
    writeFileSync(join(root, 'mods/clone/f'), 'f')
    initRepo(join(root, 'linked/sub'))
    git(join(root, 'linked/sub'), ['commit', '-q', '--allow-empty', '-m', 'sub'])
    git(root, ['add', 'linked/sub'], { ...process.env })
    git(root, ['commit', '-qm', 'gitlink'])
    git(root, ['checkout', '-qb', 'other'])
    writeFileSync(join(root, 'a.txt'), 'theirs\n')
    git(root, ['commit', '-qam', 'theirs'])
    git(root, ['checkout', '-q', 'main'])
    writeFileSync(join(root, 'a.txt'), 'ours\n')
    git(root, ['commit', '-qam', 'ours'])
    try { git(root, ['merge', '-q', 'other']) } catch { /* the conflict is the point */ }
  }, { alsoLive: ['used/deep'] })
  const before = snapshot(root)
  const cases: [string, string, string][] = [
    ['mods/clone/', 'file-nested-repository', 'mods/clone'], ['mods/', 'file-nested-repository', 'mods/clone'],
    ['linked/', 'file-nested-repository', 'linked/sub'], ['a.txt', 'file-conflicted', 'a.txt'], ['used/', 'file-in-use', 'used'],
  ]
  for (const [path, code, named] of cases) {
    const to = path.endsWith('/') ? 'elsewhere/' : 'elsewhere'
    assert.deepEqual(refusal(await organize({ action: 'move', moves: [{ from: path, to }] })), [409, code, named], path)
    assert.deepEqual(refusal(await organize({ action: 'delete', paths: [path], ask: 'never' })), [409, code, named], path)
  }
  assert.deepEqual(snapshot(root), before)
})

test('files are organized inside the scope directory of the entry checkout, outside repository metadata', async t => {
  const { root, organize } = serve(t, root => {
    repository({ 'outside.txt': 'o\n', 'pkg/in.txt': 'i\n' })(root)
    symlinkSync('..', join(root, 'pkg/up'))
  }, { below: 'pkg' })
  const before = snapshot(root)
  const requests: [object, string][] = [
    [{ action: 'create', path: 'new.txt' }, 'file-outside-scope'],
    [{ action: 'create', path: 'pkg/up/new.txt' }, 'file-outside-scope'],
    [{ action: 'move', moves: [{ from: 'pkg/in.txt', to: 'in.txt' }] }, 'file-outside-scope'],
    [{ action: 'move', moves: [{ from: 'outside.txt', to: 'pkg/x' }] }, 'file-outside-scope'],
    [{ action: 'delete', paths: ['outside.txt'], ask: 'never' }, 'file-outside-scope'],
    [{ action: 'delete', paths: ['pkg/'], ask: 'never' }, 'file-outside-scope'],
    ...['../x', '/x', '.git/x', 'pkg/.jj/x', ''].map(path => [{ action: 'create', path }, 'bad-request'] as [object, string]),
    [{ action: 'delete', paths: ['.git/'], ask: 'never' }, 'bad-request'],
    [{ action: 'undo', undo: { kind: 'delete', id: '../../x' } }, 'bad-request'],
    [{ action: 'undo', undo: { kind: 'create', path: 'pkg/in.txt', version: null, dirs: [] } }, 'bad-request'],
    [{ action: 'copy', path: 'pkg/in.txt' }, 'bad-request'],
  ]
  for (const [request, code] of requests) assert.equal((await organize(request)).body.error?.code, code, JSON.stringify(request))
  assert.equal((await organize({ action: 'create', path: 'pkg/x' }, { worktree: root })).body.error.code, 'forbidden')
  assert.deepEqual(snapshot(root), before)
  // Deleting a link removes the link alone.
  assert.equal((await organize({ action: 'delete', paths: ['pkg/up'], ask: 'never' })).body.outcome, 'done')
  assert.ok(existsSync(join(root, 'outside.txt')))
})

test('Jujutsu records what it tracks before a deletion, and asks about the rest', { skip: !HAS_JJ }, async t => {
  const { root, organize, get } = serve(t, jjRepository({ '.gitignore': 'cache/\n', 'src/a.ts': 'a\n', 'src/cache/x': 'x\n', 'b.txt': 'b\n' }))
  mkdirSync(join(root, 'empty/inner'), { recursive: true })
  const listing = (await get('tree', { scope: 'commit', rev: '@', path: '' })).body
  assert.deepEqual(listing.entries.map((entry: any) => entry.path), ['empty/', 'src/', '.gitignore', 'b.txt'])
  const inner = (await get('tree', { scope: 'commit', rev: '@', path: 'empty/' })).body
  assert.deepEqual([inner.kind, inner.entries.map((entry: any) => entry.path)], ['dir', ['empty/inner/']])

  writeFileSync(join(root, 'b.txt'), 'edited just now\n')
  assert.equal((await organize({ action: 'delete', paths: ['b.txt'], ask: 'unrecorded' })).body.outcome, 'done')
  assert.equal(execFileSync('jj', ['--ignore-working-copy', 'file', 'show', '-r', '@', 'b.txt'], { cwd: root, encoding: 'utf8' }), 'edited just now\n')
  const before = snapshot(root)
  assert.deepEqual((await organize({ action: 'delete', paths: ['src/'], ask: 'unrecorded' })).body, {
    outcome: 'confirm', unrecorded: { paths: ['src/cache/'], total: 1, more: false },
  })
  const { undo } = (await organize({ action: 'delete', paths: ['src/'], ask: 'never' })).body
  assert.ok(!existsSync(join(root, 'src')))
  assert.equal((await organize({ action: 'undo', undo })).status, 200)
  assert.deepEqual(snapshot(root), before)
})
