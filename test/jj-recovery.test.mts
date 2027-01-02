import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'

import type { RecoveryQuery, RecoveryWrite } from '../dist/core/operations.js'
import { previewJjRecovery, runJjRecovery } from '../dist/node/jj/recovery.js'
import { JujutsuRunner } from '../dist/node/jj/runner.js'
import { createFakeFs, createFakeSubprocess, GIT_TEST_ENV, type FakeSubprocessOptions } from './.helpers/host-harness.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

function fixture(t: TestContext, colocated = false, beforeSpawn?: FakeSubprocessOptions['beforeSpawn']) {
  const tmp = realpathSync(tmpdir())
  const home = mkdtempSync(join(tmp, 'atelier-recovery-'))
  const root = join(home, 'source')
  mkdirSync(root)
  t.after(() => {
    assert.equal(realpathSync(home), home)
    assert.equal(dirname(home), tmp)
    assert.match(basename(home), /^atelier-recovery-[\w-]{6}$/u)
    rmSync(home, { recursive: true })
  })
  const env = {
    ...process.env, ...GIT_TEST_ENV, HOME: home, XDG_CONFIG_HOME: home, JJ_CONFIG: join(home, 'config.toml'),
    JJ_USER: 'Test User', JJ_EMAIL: 'test@example.com', GIT_CONFIG_COUNT: '0', GIT_ALLOW_PROTOCOL: 'file',
  }
  const run = (command: string, ...args: string[]) => execFileSync(command, args, {
    cwd: root, env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  const jj = (...args: string[]) => run('jj', ...args)
  const read = (...args: string[]) => jj('--ignore-working-copy', '--at-op=@', ...args)
  const id = (rev = '@') => read('log', '-G', '-r', rev, '-T', 'commit_id')
  const op = () => read('op', 'log', '-G', '-n', '1', '-T', 'id')
  jj('git', 'init', colocated ? '--colocate' : '--no-colocate')
  const runner = new JujutsuRunner({ fs: createFakeFs(), subprocess: createFakeSubprocess({ env, beforeSpawn }) } as never)
  let changes = 0
  const changed = () => { changes++ }
  const preview = (query: RecoveryQuery) => previewJjRecovery(runner, root, query, t.signal)
  const write = (data: RecoveryWrite) => runJjRecovery(runner, root, data, t.signal, changed)
  const prepare = async (query: RecoveryQuery) => {
    const initial = [op(), id(), changes]
    const impact = await preview(query)
    assert.deepEqual([op(), id(), changes], initial)
    assert.equal(impact.action, query.action)
    assert.match(impact.fingerprint, /^[0-9a-f]{64}$/u)
    return { impact, form: { ...query, fingerprint: impact.fingerprint } }
  }
  const apply = async (query: RecoveryQuery) => {
    const { impact, form } = await prepare(query)
    const before = changes
    assert.deepEqual(await write(form), { action: impact.action, name: impact.name, to: impact.to })
    assert.equal(changes, before + 1)
    assert.equal(id(query.action === 'bookmark' ? query.name : '@'), impact.to)
    return impact
  }
  return { home, root, file: join(root, 'story'), jj, run, read, op, id, preview, write, prepare, apply, changes: () => changes }
}

test('recover an abandoned version from the selected side without recording pending work', { skip: !HAS_JJ }, async t => {
  const { file, jj, id, op, prepare, preview, write, read } = fixture(t)
  writeFileSync(file, 'lost\n')
  jj('status')
  const sha = id()
  jj('abandon', '@')
  const abandoned = op()
  const current = id()
  writeFileSync(file, 'pending\n')
  const query = { action: 'bookmark', id: abandoned, side: 'before', sha, name: 'save/lost' } as const
  await assert.rejects(preview({ ...query, side: 'after' }), { code: 'worktree-failed' })
  await assert.rejects(preview({ ...query, name: '--help' }), { code: 'bad-request' })
  const { impact, form } = await prepare(query)
  assert.deepEqual([impact.from, impact.to, impact.name], [null, sha, query.name])
  assert.match(impact.diff, /save\/lost/u)
  assert.equal(read('bookmark', 'list'), '')
  await write(form)
  assert.equal(id(query.name), sha)
  assert.equal(id(), current)
  assert.equal(readFileSync(file, 'utf8'), 'pending\n')
  await assert.rejects(write(form), { code: 'worktree-exists' })
  assert.equal(id(query.name), sha)
})

test('consecutive undo and redo restore checkout bytes, working position and colocated Git HEAD', { skip: !HAS_JJ }, async t => {
  const { file, jj, run, id, op, apply } = fixture(t, true)
  writeFileSync(file, 'earlier\n')
  jj('new')
  const earlier = id()
  writeFileSync(file, 'later\n')
  jj('status')
  const later = id()
  jj('new')
  const child = id()
  for (const [action, target, contents] of [
    ['undo', later, 'later\n'], ['undo', earlier, 'earlier\n'], ['redo', later, 'later\n'], ['redo', child, 'later\n'],
  ] as const) {
    const previous = id()
    const impact = await apply({ action, id: op() })
    assert.deepEqual([impact.from, impact.to, impact.name], [previous, target, 'default'])
    assert.equal(readFileSync(file, 'utf8'), contents)
    assert.equal(run('git', 'rev-parse', 'HEAD'), id('@-'))
  }
})

test('selective revert keeps later work, restore returns both files and local refs to the selected state', { skip: !HAS_JJ }, async t => {
  const { file, jj, run, id, op, apply, read } = fixture(t, true)
  writeFileSync(file, 'original')
  jj('status')
  const sha = id()
  jj('abandon', '@')
  const abandoned = op()
  const saved = await apply({ action: 'bookmark', id: abandoned, side: 'before', name: 'saved', sha })
  assert.equal(existsSync(file), false)
  assert.equal(run('git', 'rev-parse', 'refs/heads/saved'), saved.to)
  const save = op()
  writeFileSync(file, 'later')
  jj('status')
  const later = id()
  const revert = await apply({ action: 'revert', id: save })
  assert.match(revert.diff, /saved/u)
  assert.equal(id(), later)
  assert.equal(readFileSync(file, 'utf8'), 'later')
  assert.equal(read('bookmark', 'list'), '')
  assert.equal(run('git', 'branch', '--list', 'saved'), '')
  const restored = await apply({ action: 'restore', id: save })
  assert.ok(restored.diff.startsWith(`"saved"  ∅ → ${sha.slice(0, 12)}\nD "story"\n\n`))
  assert.equal(existsSync(file), false)
  assert.equal(run('git', 'rev-parse', 'refs/heads/saved'), saved.to)
})

test('preview refuses an oversized target checkout before undo recreates either file', { skip: !HAS_JJ }, async t => {
  const { root, file, jj, op, preview, changes } = fixture(t)
  const second = join(root, 'second')
  writeFileSync(file, Buffer.alloc(4 * 1024 * 1024, 65))
  writeFileSync(second, Buffer.alloc(4 * 1024 * 1024 + 1, 66))
  jj('--config', 'snapshot.max-new-file-size=5000000', 'status')
  jj('abandon', '@')
  const id = op()
  await assert.rejects(preview({ action: 'undo', id }), { code: 'output-too-large' })
  assert.deepEqual([changes(), op(), existsSync(file), existsSync(second)], [0, id, false, false])
})

test('late edits, changed operations and stale undo selections refuse recovery without writing', { skip: !HAS_JJ }, async t => {
  const { root, file, jj, id, op, prepare, preview, write, changes } = fixture(t)
  const initial = op()
  writeFileSync(file, 'recorded')
  jj('status')
  const head = id()
  const anchor = op()
  const { form } = await prepare({ action: 'restore', id: initial })
  writeFileSync(file, 'pending')
  await assert.rejects(write(form), { code: 'worktree-dirty' })
  assert.equal(readFileSync(file, 'utf8'), 'pending')
  writeFileSync(file, 'recorded')
  writeFileSync(join(root, 'other'), 'unrecorded')
  await assert.rejects(write(form), { code: 'worktree-dirty' })
  assert.equal(op(), anchor)
  jj('--ignore-working-copy', 'bookmark', 'create', 'late')
  const next = op()
  await assert.rejects(write(form), { code: 'worktree-stale' })
  await assert.rejects(preview({ action: 'undo', id: anchor }), { code: 'worktree-stale' })
  assert.deepEqual([changes(), op(), id(), id('late')], [0, next, head, head])
})

test('protected history and removal of a sibling workspace are refused before integration', { skip: !HAS_JJ }, async t => {
  const { home, jj, id, op, preview, changes } = fixture(t)
  const initial = op()
  jj('new')
  jj('workspace', 'add', '--name', 'review', join(home, 'review'))
  const sibling = id('review@')
  const current = op()
  await assert.rejects(preview({ action: 'restore', id: initial }), { code: 'worktree-protected' })
  writeFileSync(join(home, 'config.toml'), `[revset-aliases]\n"immutable_heads()" = 'bookmarks("keep")'\n`)
  await assert.rejects(preview({ action: 'bookmark', id: current, side: 'after', sha: id(), name: 'keep' }), { code: 'worktree-protected' })
  assert.deepEqual([changes(), op(), id('review@')], [0, current, sibling])
})

test('a fork arriving during confirmation remains divergent and neither checkout nor bookmarks move', { skip: !HAS_JJ }, async t => {
  let fork: (() => void) | undefined
  const { file, jj, id, op, prepare, write, changes } = fixture(t, false, ({ argv }) => {
    if (fork && argv.includes('--no-integrate-operation') && argv.includes('undo')) fork()
  })
  writeFileSync(file, 'one')
  jj('status')
  const ancestor = op()
  writeFileSync(file, 'two')
  jj('status')
  const current = op()
  const head = id()
  const { form } = await prepare({ action: 'undo', id: current })
  fork = () => jj(`--at-op=${ancestor}`, 'bookmark', 'create', 'concurrent')
  await assert.rejects(write(form), { code: 'worktree-protected' })
  assert.throws(op, /resolved to more than one operation/u)
  assert.equal(jj(`--at-op=${current}`, 'log', '-G', '-r', '@', '-T', 'commit_id'), head)
  assert.equal(jj(`--at-op=${current}`, 'bookmark', 'list'), '')
  assert.equal(readFileSync(file, 'utf8'), 'two')
  assert.equal(changes(), 0)
})

test('a late ignored obstruction prevents checkout', { skip: !HAS_JJ }, async t => {
  const { root, file, jj, op, prepare, write, changes } = fixture(t, true)
  writeFileSync(file, 'preserved')
  jj('status')
  const target = op()
  jj('abandon', '@')
  const before = op()
  const { form } = await prepare({ action: 'restore', id: target })
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'story\n')
  writeFileSync(file, 'ignored')
  await assert.rejects(write(form), { code: 'worktree-dirty' })
  assert.equal(readFileSync(file, 'utf8'), 'ignored')
  assert.deepEqual([changes(), op()], [0, before])
})

test('a staged Git change prevents resetting the index even with an up-to-date jj checkout', { skip: !HAS_JJ }, async t => {
  const { file, jj, run, op, prepare, write, changes } = fixture(t, true)
  writeFileSync(file, 'original')
  jj('new')
  writeFileSync(file, 'recorded')
  jj('status')
  const before = op()
  const { form } = await prepare({ action: 'undo', id: before })
  run('git', 'add', 'story')
  await assert.rejects(write(form), { code: 'worktree-dirty' })
  assert.deepEqual([changes(), op(), run('git', 'show', ':story')], [0, before, 'recorded'])
})

test('recovery rechecks the entire index after the detached snapshot check', { skip: !HAS_JJ }, async t => {
  let stage: (() => void) | undefined
  const { root, file, jj, run, op, prepare, write, changes } = fixture(t, true, ({ argv }) => {
    if (argv.includes('--no-integrate-operation') && argv.includes('log')) stage?.()
  })
  writeFileSync(file, 'original')
  jj('new')
  writeFileSync(file, 'recorded')
  jj('status')
  const before = op()
  const { form } = await prepare({ action: 'undo', id: before })
  stage = () => {
    stage = undefined
    writeFileSync(file, 'only in the index')
    run('git', 'add', 'story')
    writeFileSync(file, 'recorded')
  }
  await assert.rejects(write(form), { code: 'worktree-dirty' })
  assert.equal(stage, undefined)
  assert.deepEqual([changes(), op(), run('git', 'show', ':story'), readFileSync(join(root, 'story'), 'utf8')],
    [0, before, 'only in the index', 'recorded'])
})

test('a recovered bookmark cannot collide with the Git branch that would contain it', { skip: !HAS_JJ }, async t => {
  const { jj, run, id, op, preview, changes } = fixture(t, true)
  jj('bookmark', 'create', 'saved')
  const head = id()
  const before = op()
  await assert.rejects(preview({ action: 'bookmark', id: before, side: 'after', sha: head, name: 'saved/child' }),
    { code: 'worktree-protected' })
  assert.deepEqual([changes(), op(), run('git', 'rev-parse', 'refs/heads/saved')], [0, before, head])
})

test('an edit between native checkout and verification is reported as partial and never retried', { skip: !HAS_JJ }, async t => {
  let writes = 0
  let edit = false
  const { file, jj, op, prepare, write, changes } = fixture(t, false, ({ argv }) => {
    if (argv.includes('undo') && !argv.includes('--no-integrate-operation')) {
      writes++
      edit = true
    } else if (edit) {
      edit = false
      writeFileSync(file, 'agent')
    }
  })
  writeFileSync(file, 'one')
  jj('status')
  writeFileSync(file, 'two')
  jj('status')
  const { form } = await prepare({ action: 'undo', id: op() })
  await assert.rejects(write(form), { code: 'worktree-partial' })
  assert.deepEqual([changes(), writes, readFileSync(file, 'utf8')], [1, 1, 'agent'])
})
