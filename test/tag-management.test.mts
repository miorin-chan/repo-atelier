import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { runGitCommitOp } from '../dist/node/git/commit-ops.js'
import { GitRunner } from '../dist/node/git/runner.js'
import { runGitTagOp } from '../dist/node/git/tag-ops.js'
import type { TagRequest } from '../dist/core/refs.js'
import { createFakeFs, createFakeSubprocess, git, gitRaw, GIT_TEST_ENV, initRepo } from './.helpers/host-harness.mts'

/** Even a broken signing path must never see the user's keyring, agent, config or network. */
function fixture(t: TestContext, objectFormat?: 'sha256') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atelier-tags-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = {
    ...process.env, ...GIT_TEST_ENV, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '0',
    HOME: root, GNUPGHOME: join(root, 'no-keyring'), SSH_AUTH_SOCK: '',
  }
  initRepo(root, { env, objectFormat })
  const run = (...args: string[]) => git(root, args, env)
  const raw = (ref: string) => gitRaw(root, ['cat-file', 'tag', ref], env)
  const oid = (tag: string) => run('rev-parse', `refs/tags/${tag}`)
  const references = () => run('for-each-ref', '--format=%(refname) %(objectname)')
  run('commit', '--allow-empty', '-qm', 'base')
  const base = run('rev-parse', 'HEAD')
  run('commit', '--allow-empty', '-qm', 'tip')
  const tip = run('rev-parse', 'HEAD')
  const remote = (name = 'origin', path = join(root, '.git', `${name}.git`)) => {
    initRepo(path, { bare: true, env, objectFormat })
    const bare = (...args: string[]) => git(path, args, env)
    bare('config', 'user.name', 'Remote')
    bare('config', 'user.email', 'remote@example.com')
    run('remote', 'add', name, path)
    run('push', '-q', name, 'refs/heads/main')
    return { path, bare }
  }
  const signal = new AbortController().signal
  const runner = (beforeSpawn?: (args: string[]) => void) => new GitRunner({
    fs: createFakeFs(),
    subprocess: createFakeSubprocess({ env, beforeSpawn: spec => beforeSpawn?.(spec.argv) }),
  } as never)
  const gitRunner = runner()
  const create = (name: string, tagType: 'lightweight' | 'annotated' | 'signed', message = '') =>
    runGitCommitOp(gitRunner, root, { action: 'tag', name, sha: base, tagType, message }, signal)
  const act = (request: TagRequest, beforeSpawn?: (args: string[]) => void) =>
    runGitTagOp(beforeSpawn ? runner(beforeSpawn) : gitRunner, root, request, signal)
  return { root, env, run, raw, oid, references, base, tip, remote, create, act }
}

test('explicit unsigned types override signing defaults and an empty annotation is still a tag object', async t => {
  const { run, create, base, oid, raw, references } = fixture(t)
  run('config', 'tag.gpgSign', 'true')
  run('config', 'tag.forceSignAnnotated', 'true')
  run('config', 'gpg.program', 'false')
  assert.deepEqual(await create('light', 'lightweight'), { tag: 'light', sha: base, oid: base })
  assert.deepEqual(await create('blank', 'annotated'), { tag: 'blank', sha: base, oid: oid('blank') })
  assert.notEqual(oid('blank'), base)
  assert.equal(raw('refs/tags/blank').split('\n\n')[1], '')
  const before = references()
  await assert.rejects(create('wrong', 'lightweight', 'would be lost'), { code: 'bad-request' })
  await assert.rejects(create('blank', 'signed'), { code: 'tag-exists' })
  await assert.rejects(create('failed', 'signed', 'cannot sign'), { code: 'tag-sign-failed' })
  assert.equal(references(), before)
})

test('rename and move preserve every line, change the annotated header and use the current tagger', async t => {
  const { run, base, tip, create, act, oid, raw } = fixture(t)
  const message = '   version 1  \n\n# 安装说明 \ufffd\n\n  keep trailing spaces  \n\n'
  await create('release', 'annotated', message)
  const original = oid('release')
  run('config', 'user.name', 'New Tagger')
  run('branch', 'release', tip)
  const renamed = await act({ action: 'rename', tag: 'release', expectedTip: original, name: 'v/1' })
  assert.deepEqual(renamed, { tag: 'v/1', oid: oid('v/1') })
  assert.notEqual(renamed.oid, original)
  assert.equal(run('tag', '--list'), 'v/1')
  assert.equal(run('rev-parse', 'refs/heads/release'), tip)
  const check = (target: string) => {
    const object = raw('refs/tags/v/1')
    assert.ok(object.startsWith(`object ${target}\ntype commit\ntag v/1\ntagger New Tagger `))
    assert.equal(object.slice(object.indexOf('\n\n') + 2), message)
  }
  check(base)
  const moved = await act({ action: 'move', tag: 'v/1', expectedTip: oid('v/1'), sha: tip })
  assert.deepEqual(moved, { tag: 'v/1', oid: oid('v/1') })
  check(tip)
})

test('renaming an annotation on a tree preserves the direct object and moving requires an actual commit', async t => {
  const { run, oid, raw, act } = fixture(t)
  const tree = run('rev-parse', 'HEAD^{tree}')
  run('tag', '-a', 'contents', tree, '-m', 'tree note')
  await act({ action: 'rename', tag: 'contents', expectedTip: oid('contents'), name: 'snapshot' })
  const expectedTip = oid('snapshot')
  assert.ok(raw('refs/tags/snapshot').startsWith(`object ${tree}\ntype tree\ntag snapshot\n`))
  await assert.rejects(act({ action: 'move', tag: 'snapshot', expectedTip, sha: tree }), { code: 'not-found' })
  assert.equal(oid('snapshot'), expectedTip)
})

test('a non-UTF-8 annotation cannot be silently rewritten with replacement characters', async t => {
  const { root, env, oid, act, references } = fixture(t)
  execFileSync('git', ['tag', '--annotate', '--cleanup=verbatim', '--file=-', 'raw'], {
    cwd: root, env, input: Buffer.from([0x61, 0xff, 0x0a]),
  })
  const before = references()
  await assert.rejects(act({ action: 'rename', tag: 'raw', expectedTip: oid('raw'), name: 'copy' }), { code: 'tag-conflict' })
  assert.equal(references(), before)
})

test('the configured signer signs the final name and target, and failed or unconfirmed re-signing keeps the old ref', async t => {
  const { root, run, create, act, raw, oid, base, tip, references } = fixture(t, 'sha256')
  const signer = join(root, '.git', 'fixture-signer')
  // This fixture emits the status line Git expects and echoes what it was asked to sign. There are no keys.
  writeFileSync(signer, `#!/usr/bin/env node
let input = ''
process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk }).on('end', () => {
  console.log('-----BEGIN PGP SIGNATURE-----')
  console.log('fixture', input.split('\\n').slice(0, 3).join(' '))
  console.log('-----END PGP SIGNATURE-----')
  console.error('[GNUPG:] SIG_CREATED D 1 10 00 1234567890 EXAMPLE')
})
`, { mode: 0o700 })
  run('config', 'gpg.program', signer)
  const message = 'signed note\n\nline two\n'
  const created = await create('signed', 'signed', message)
  assert.deepEqual(created, { tag: 'signed', sha: base, oid: oid('signed') })
  const original = oid('signed')
  const before = references()
  await assert.rejects(act({ action: 'rename', tag: 'signed', expectedTip: original, name: 'pub' }), { code: 'tag-sign-failed' })
  run('config', 'gpg.program', 'false')
  await assert.rejects(act({ action: 'move', tag: 'signed', expectedTip: original, sha: tip, resign: true }), { code: 'tag-sign-failed' })
  assert.equal(references(), before)
  run('config', 'gpg.program', signer)
  await act({ action: 'rename', tag: 'signed', expectedTip: original, name: 'pub', resign: true })
  const check = (target: string) => {
    const body = raw('refs/tags/pub')
    assert.ok(body.endsWith(`\n\n${message}-----BEGIN PGP SIGNATURE-----\nfixture object ${target} type commit tag pub\n-----END PGP SIGNATURE-----\n`))
    assert.equal(run('tag', '--list'), 'pub')
  }
  check(base)
  await act({ action: 'move', tag: 'pub', expectedTip: oid('pub'), sha: tip, resign: true })
  check(tip)
})

test('re-annotating the same commit invalidates every old local confirmation, including a push', async t => {
  const { run, base, tip, oid, act, remote, references } = fixture(t)
  const { bare } = remote()
  run('tag', '-a', 'v1', base, '-m', 'one')
  const expectedTip = oid('v1')
  run('tag', '-f', '-a', 'v1', base, '-m', 'two')
  assert.notEqual(oid('v1'), expectedTip)
  assert.equal(run('rev-parse', 'refs/tags/v1^{}'), base)
  const before = references()
  for (const request of [
    { action: 'delete' }, { action: 'move', sha: tip }, { action: 'rename', name: 'v2' }, { action: 'push', remote: 'origin' },
  ] as const) {
    await assert.rejects(act({ tag: 'v1', expectedTip, ...request }), { code: 'ref-stale' })
  }
  assert.equal(references(), before)
  await assert.rejects(act({ action: 'push', tag: 'v1', expectedTip: oid('v1'), remote: 'origin' }, argv => {
    if (argv.includes('ls-remote')) run('tag', '-fa', 'v1', base, '-m', 'changed while checking the remote')
  }), { code: 'ref-stale' })
  assert.equal(bare('tag', '--list'), '')
})

test('only exact direct tags can change, and a racing edit cannot leave half of a rename', async t => {
  const { run, base, tip, oid, create, act, references } = fixture(t)
  run('tag', 'v/one', base)
  run('tag', 'busy', tip)
  run('symbolic-ref', 'refs/tags/link', 'refs/heads/main')
  run('symbolic-ref', 'refs/tags/dangling', 'refs/heads/missing')
  const before = references()
  await assert.rejects(act({ action: 'delete', tag: 'v', expectedTip: base }), { code: 'tag-missing' })
  await assert.rejects(act({ action: 'delete', tag: 'link', expectedTip: tip }), { code: 'tag-conflict' })
  await assert.rejects(create('dangling', 'lightweight'), { code: 'tag-exists' })
  assert.equal(run('symbolic-ref', 'refs/tags/dangling'), 'refs/heads/missing')
  await assert.rejects(act({ action: 'rename', tag: 'v/one', expectedTip: base, name: 'busy' }), { code: 'tag-exists' })
  await assert.rejects(act({ action: 'rename', tag: 'v/one', expectedTip: base, name: 'bad..name' }), { code: 'tag-invalid' })
  await assert.rejects(act({ action: 'move', tag: 'v/one', expectedTip: base, sha: tip.slice(0, 12) }), { code: 'bad-request' })
  assert.equal(references(), before)
  await assert.rejects(act({ action: 'rename', tag: 'v/one', expectedTip: base, name: 'new' }, argv => {
    if (argv.includes('update-ref')) run('update-ref', 'refs/tags/v/one', tip, base)
  }), { code: 'ref-stale' })
  assert.equal(oid('v/one'), tip)
  assert.equal(run('tag', '--list', 'new'), '')
  await act({ action: 'rename', tag: 'v/one', expectedTip: tip, name: 'new' })
  await act({ action: 'move', tag: 'new', expectedTip: tip, sha: base })
  assert.equal(oid('new'), base)
  assert.equal(run('rev-parse', 'refs/heads/main'), tip)
})

test('fetch creates only the named remote tag, ignoring tag tracking, pruning, follow settings and a suffix match', async t => {
  const { run, remote, act, oid, references } = fixture(t)
  const { bare } = remote()
  bare('tag', '-a', 'v1', '-m', 'wanted')
  bare('tag', '-a', 'other', '-m', 'unrelated')
  bare('tag', 'prefix/refs/tags/v1')
  const expectedTip = bare('rev-parse', 'refs/tags/v1')
  run('tag', 'private')
  run('config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/heads/*')
  run('config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*')
  run('config', 'remote.origin.tagOpt', '--tags')
  run('config', 'remote.origin.followRemoteHEAD', 'always')
  run('config', 'fetch.prune', 'true')
  run('config', 'fetch.pruneTags', 'true')
  const before = references()
  const request = { action: 'fetch', tag: 'v1', remote: 'origin', expectedTip } as const
  assert.deepEqual(await act(request), { tag: 'v1', remote: 'origin', oid: expectedTip })
  assert.equal(oid('v1'), expectedTip)
  assert.equal(run('cat-file', '-t', expectedTip), 'tag')
  assert.equal(references(), `${before}\nrefs/tags/v1 ${expectedTip}`)
  await assert.rejects(act(request), { code: 'tag-exists' })
  await assert.rejects(act({ ...request, expectedTip: bare('rev-parse', 'refs/tags/other') }), { code: 'tag-conflict' })
  assert.equal(oid('v1'), expectedTip)
})

test('fetch refuses both a stale remote annotation and a destination created while the objects were in flight', async t => {
  const { run, base, remote, act, oid } = fixture(t)
  const { bare } = remote()
  bare('tag', '-a', 'v1', '-m', 'old')
  const request = { action: 'fetch', tag: 'v1', remote: 'origin', expectedTip: bare('rev-parse', 'refs/tags/v1') } as const
  bare('tag', '-fa', 'v1', '-m', 'new')
  const commands: string[][] = []
  await assert.rejects(act(request, argv => commands.push(argv)), { code: 'ref-stale' })
  assert.equal(commands.some(argv => argv.includes('fetch')), false)
  const fresh = { ...request, expectedTip: bare('rev-parse', 'refs/tags/v1') }
  await assert.rejects(act(fresh, argv => {
    if (argv.includes('fetch')) bare('tag', '-fa', 'v1', '-m', 'changed during fetch')
  }), { code: 'ref-stale' })
  assert.equal(run('tag', '--list'), '')
  await assert.rejects(act({ ...request, expectedTip: bare('rev-parse', 'refs/tags/v1') }, argv => {
    if (argv.includes('update-ref')) run('tag', 'v1', base)
  }), { code: 'tag-exists' })
  assert.equal(oid('v1'), base)
})

test('a push pins the raw tag object, even with a hex-named branch, and a failed publication is retryable', async t => {
  const { run, remote, act, create, oid, tip } = fixture(t)
  const { bare, path } = remote()
  await create('chosen', 'annotated', 'release')
  const expectedTip = oid('chosen')
  run('branch', expectedTip, tip)
  run('config', 'push.followTags', 'true')
  run('tag', '-a', 'other', '-m', 'private')
  run('remote', 'set-url', 'origin', `${path}.absent`)
  const request = { action: 'push', tag: 'chosen', expectedTip, remote: 'origin' } as const
  await assert.rejects(act(request), { code: 'tag-push-failed' })
  assert.equal(oid('chosen'), expectedTip)
  run('remote', 'set-url', 'origin', path)
  const checked: string[] = []
  const result = await act(request, argv => {
    if (argv.includes('check-ref-format')) checked.push(argv.at(-1)!)
  })
  assert.equal(result.pushed, true)
  assert.equal(checked.length, 2)
  assert.ok(checked.includes('refs/tags/chosen'))
  assert.ok(checked.some(ref => ref.startsWith('refs/remotes/origin/')))
  assert.equal(bare('for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags'), `refs/tags/chosen ${expectedTip}`)
  bare('tag', '-fa', 'chosen', '-m', 'other object')
  const remoteTip = bare('rev-parse', 'refs/tags/chosen')
  await assert.rejects(act(request), { code: 'tag-conflict' })
  assert.equal(bare('rev-parse', 'refs/tags/chosen'), remoteTip)
  assert.equal(oid('chosen'), expectedTip)
})

test('remote deletion checks the exact lease at push time and preserves a different local tag and unrelated remote refs', async t => {
  const { run, base, remote, act, oid } = fixture(t)
  const { bare } = remote()
  run('tag', 'v1', base)
  run('config', 'push.followTags', 'true')
  run('tag', '-a', 'private', '-m', 'stay here')
  bare('tag', '-a', 'v1', '-m', 'old')
  bare('tag', 'prefix/refs/tags/v1')
  bare('branch', 'v1')
  const request = { action: 'delete-remote', tag: 'v1', remote: 'origin', expectedTip: bare('rev-parse', 'refs/tags/v1') } as const
  await assert.rejects(act(request, argv => {
    if (argv.includes('push')) bare('tag', '-fa', 'v1', '-m', 'changed since ls-remote')
  }), { code: 'ref-stale' })
  const replacement = bare('rev-parse', 'refs/tags/v1')
  assert.notEqual(replacement, request.expectedTip)
  await assert.rejects(act(request), { code: 'ref-stale' })
  assert.deepEqual(await act({ ...request, expectedTip: replacement }), { tag: 'v1', remote: 'origin' })
  assert.equal(oid('v1'), base)
  assert.equal(bare('tag', '--list'), 'prefix/refs/tags/v1')
  assert.equal(bare('rev-parse', 'refs/heads/v1'), run('rev-parse', 'HEAD'))
  await assert.rejects(act({ ...request, expectedTip: bare('rev-parse', 'refs/tags/prefix/refs/tags/v1') }), { code: 'ref-stale' })
})

test('an equal object at a different push URL or a local tag tracking mapping cannot authorize deletion', async t => {
  const { run, remote, act, oid, tip } = fixture(t)
  const origin = remote()
  const fork = remote('fork')
  run('tag', 'v1')
  origin.bare('tag', 'v1')
  fork.bare('tag', 'v1')
  const request = { action: 'delete-remote', tag: 'v1', remote: 'origin', expectedTip: tip } as const
  run('remote', 'set-url', '--push', 'origin', fork.path)
  await assert.rejects(act(request), { code: 'remote-unsafe' })
  run('config', '--unset', 'remote.origin.pushurl')
  run('config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*')
  await assert.rejects(act(request), { code: 'remote-unsafe' })
  assert.equal(origin.bare('rev-parse', 'refs/tags/v1'), tip)
  assert.equal(fork.bare('rev-parse', 'refs/tags/v1'), tip)
  assert.equal(oid('v1'), tip)
})

test('a symbolic remote tag cannot cause deletion of its target branch, even with a matching lease', async t => {
  const { run, remote, act, tip } = fixture(t)
  const { bare } = remote()
  bare('branch', 'keep')
  bare('symbolic-ref', 'refs/tags/alias', 'refs/heads/keep')
  run('config', 'protocol.version', '0')
  const request = { tag: 'alias', remote: 'origin', expectedTip: tip }
  await assert.rejects(act({ ...request, action: 'delete-remote' }), { code: 'remote-unsafe' })
  await assert.rejects(act({ ...request, action: 'fetch' }), { code: 'remote-unsafe' })
  assert.equal(bare('symbolic-ref', 'refs/tags/alias'), 'refs/heads/keep')
  assert.equal(bare('rev-parse', 'refs/heads/keep'), tip)
  assert.equal(run('tag', '--list'), '')
})

test('a configured remote with no URL must not fall back to a local directory of the same name', async t => {
  const { root, run, remote, act, tip } = fixture(t)
  const { bare } = remote('origin', join(root, 'origin'))
  bare('tag', 'v1')
  run('config', '--unset', 'remote.origin.url')
  const request = { tag: 'v1', remote: 'origin', expectedTip: tip }
  await assert.rejects(act({ ...request, action: 'fetch' }), { code: 'remote-missing' })
  await assert.rejects(act({ ...request, action: 'delete-remote' }), { code: 'remote-missing' })
  assert.equal(bare('rev-parse', 'refs/tags/v1'), tip)
  assert.equal(run('tag', '--list'), '')
})
