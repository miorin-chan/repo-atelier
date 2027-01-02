import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { GitRunner } from '../dist/node/git/runner.js'
import { listGitRefs, listRemoteTags } from '../dist/node/git/ref-list.js'
import { createFakeSubprocess, type FakeSpawnSpec, git, initRepo, postJson } from './.helpers/host-harness.mts'
import { repository, serve } from './.helpers/working-tree.mts'

process.env.GIT_ALLOW_PROTOCOL = 'file'

function fixture(t: TestContext) {
  const { get, root, routes } = serve(t, repository({ note: 'base' }))
  const run = (...args: string[]) => git(root, args)
  const refs = async (kind: string, query = {}) => {
    const { status, body } = await get('refs', { kind, ...query })
    assert.equal(status, 200, JSON.stringify(body.error))
    return body
  }
  const addRemote = (remote: string) => {
    const bare = join(root, '.git', `${remote}.git`)
    initRepo(bare, { bare: true })
    run('remote', 'add', remote, bare)
    return bare
  }
  const remoteTags = (remote?: string) => postJson(routes.remoteTags, '/api/vcs.remote-tags', { scopeId: 's', repo: root, remote })
  return { root, run, get, refs, addRemote, remoteTags }
}

test('ref search filters before paging beyond the overview and branch picker limits', async t => {
  const { root, run, refs } = fixture(t)
  const tip = run('rev-parse', 'HEAD')
  const matches = Array.from({ length: 101 }, (_, index) => `z/Item-${String(index).padStart(3, '0')}`)
  // A single sorted pack keeps this fixture independent of thousands of loose ref and reflog writes.
  const names = [...matches, ...Array.from({ length: 2001 }, (_, index) => `a/${index}`)].sort()
  writeFileSync(join(root, '.git', 'packed-refs'), names.map(name => `${tip} refs/heads/${name}\n`).join(''))
  const first = await refs('branch', { search: '  iTeM- ' })
  const next = await refs('branch', { search: 'Item-', offset: String(first.entries.length) })
  assert.equal(first.more, true)
  assert.equal(first.entries.length, 100)
  assert.equal(next.more, false)
  assert.deepEqual([...first.entries, ...next.entries].map(entry => entry.name), matches)
  assert.deepEqual((await refs('branch', { name: 'z' })).entries, [])
  assert.equal((await refs('branch', { name: matches.at(-1) })).entries[0].oid, tip)
})

test('local refs distinguish unborn, checked-out and detached HEAD, preserving paths and missing upstream names', async t => {
  const { get } = serve(t, root => initRepo(root))
  const empty = await get('refs', { kind: 'branch' })
  assert.deepEqual(empty.body, { head: null, current: 'main', entries: [], remotes: [], more: false })

  const { root, run, refs, addRemote } = fixture(t)
  const tip = run('rev-parse', 'HEAD')
  const other = join(root, 'other\ncheckout')
  run('worktree', 'add', '-q', '-b', 'other', other)
  addRemote('origin')
  run('config', 'branch.main.remote', 'origin')
  run('config', 'branch.main.merge', 'refs/heads/gone')
  run('tag', 'main')
  run('tag', 'origin/gone')
  const listing = await refs('branch', { search: '  ' })
  assert.equal(listing.current, 'main')
  assert.equal(listing.head, tip)
  assert.deepEqual(listing.entries, [
    { kind: 'branch', ref: 'refs/heads/main', name: 'main', current: true, sha: tip, oid: tip, checkout: root, upstream: 'origin/gone' },
    { kind: 'branch', ref: 'refs/heads/other', name: 'other', current: false, sha: tip, oid: tip, checkout: other, upstream: null },
  ])
  run('switch', '-q', '--detach')
  const detached = await refs('branch', { name: 'main' })
  assert.equal(detached.current, null)
  assert.equal(detached.head, tip)
  assert.equal(detached.entries[0].checkout, null)
})

test('remote rows use the longest configured name and ignore symbolic and orphan tracking refs', async t => {
  const { run, refs, addRemote } = fixture(t)
  const bare = addRemote('origin')
  // Newer Git versions still read overlapping remote names but refuse to create them with `remote add`.
  run('config', 'remote.origin/fork.url', bare)
  run('config', 'remote.origin/fork.fetch', '+refs/heads/*:refs/remotes/origin/fork/*')
  const oid = run('rev-parse', 'HEAD')
  const ref = 'refs/remotes/origin/fork/topic/one'
  run('update-ref', ref, oid)
  run('update-ref', 'refs/remotes/missing/topic', oid)
  run('symbolic-ref', 'refs/remotes/origin/fork/alias', ref)
  run('symbolic-ref', 'refs/remotes/origin/HEAD', ref)
  const listed = await refs('remote')
  assert.deepEqual(listed.entries, [{ kind: 'remote', name: 'origin/fork/topic/one', ref, oid, sha: oid,
    remote: 'origin/fork', branch: 'topic/one' }])
  assert.deepEqual((await refs('remote', { name: 'origin/fork/topic' })).entries, [])
  assert.deepEqual((await refs('remote', { name: 'origin/fork/topic/one' })).entries, listed.entries)
})

test('comparison counts unmerged commits against the exact chosen base and pins both tips', async t => {
  const { run, refs, get, addRemote } = fixture(t)
  addRemote('origin')
  const oid = run('rev-parse', 'HEAD')
  const base = 'refs/remotes/origin/main'
  run('update-ref', base, oid)
  run('symbolic-ref', 'refs/remotes/origin/alias', base)
  run('branch', 'baseline')
  run('commit', '--allow-empty', '-qm', 'one')
  run('commit', '--allow-empty', '-qm', 'two')
  const tip = run('rev-parse', 'HEAD')
  run('tag', 'baseline')
  run('update-ref', 'refs/remotes/origin/topic', tip)
  run('branch', '--set-upstream-to', 'origin/topic', 'main')
  const compare = (base: string) => refs('branch', { name: 'main', base })
  const snapshot = await compare(base)
  assert.equal(snapshot.entries[0].upstream, 'origin/topic')
  assert.equal(snapshot.entries[0].oid, tip)
  assert.deepEqual(snapshot.comparison, { ref: base, oid, unique: 2 })
  assert.deepEqual((await compare('refs/heads/baseline')).comparison, { ref: 'refs/heads/baseline', oid, unique: 2 })
  assert.equal((await compare('refs/remotes/origin/topic')).comparison.unique, 0)
  for (const base of ['refs/remotes/origin/alias', 'refs/heads/absent']) {
    assert.equal((await get('refs', { kind: 'branch', name: 'main', base })).body.error.code, 'ref-stale')
  }
  for (const base of ['refs/heads/main', 'refs/tags/baseline', 'refs/heads/baseline~1']) {
    assert.equal((await get('refs', { kind: 'branch', name: 'main', base })).body.error.code, 'bad-request')
  }
})

test('tag pages peel nested tags, retaining the direct object and complete annotation only on exact lookup', async t => {
  const { root, run, refs } = fixture(t)
  const head = run('rev-parse', 'HEAD')
  const blob = run('rev-parse', 'HEAD:note')
  run('tag', 'main', head)
  run('tag', 'file', blob)
  run('tag', '-a', 'tree', '-m', 'directory', 'HEAD^{tree}')
  // A signature block is evidence of presence only. No key or verification program is needed.
  const signature = '-----BEGIN PGP SIGNATURE-----\nfixture\n-----END PGP SIGNATURE-----'
  const message = '\nfirst line\n\nsecond line\nthird line'
  git(root, ['tag', '-a', 'release/one', '--cleanup=verbatim', '-m', `${message}\n${signature}`], {
    ...process.env, GIT_COMMITTER_DATE: '@1700000000 +0000',
  })
  const inner = run('rev-parse', 'refs/tags/release/one')
  run('-c', 'advice.nestedTag=false', 'tag', '-a', 'outer', '-m', 'wrapper', 'refs/tags/release/one')
  const page = await refs('tag')
  assert.deepEqual(page.entries.map(({ name, sha, detail }: { name: string; sha: string | null; detail?: unknown }) => [name, sha, detail]), [
    ['file', null, undefined], ['main', head, undefined], ['outer', head, undefined],
    ['release/one', head, undefined], ['tree', null, undefined],
  ])
  const exact = async (name: string) => (await refs('tag', { name })).entries[0]
  assert.equal(await exact('release'), undefined)
  assert.deepEqual((await exact('file')).detail, {
    type: 'lightweight', target: blob, targetType: 'blob', tagger: null, time: null, message: '',
  })
  assert.deepEqual(await exact('release/one'), {
    kind: 'tag', name: 'release/one', ref: 'refs/tags/release/one', oid: inner, sha: head,
    detail: { type: 'signed', target: head, targetType: 'commit', tagger: 'Test User', time: 1700000000000, message },
  })
  const outer = await exact('outer')
  assert.equal(outer.oid, run('rev-parse', 'refs/tags/outer'))
  assert.equal(outer.sha, head)
  assert.equal(outer.detail.type, 'annotated')
  assert.equal(outer.detail.target, inner)
  assert.equal(outer.detail.targetType, 'tag')
})

test('remote tags require a named configured destination and compare unpeeled objects without fetching', async t => {
  const { run, refs, addRemote, remoteTags } = fixture(t)
  const bare = addRemote('origin')
  const peer = addRemote('other')
  run('tag', '-a', 'release', '-m', 'remote')
  const oid = run('rev-parse', 'refs/tags/release')
  run('push', '-q', 'origin', 'HEAD:refs/heads/main', 'refs/tags/release')
  run('tag', '-d', 'release')
  const before = run('show-ref')
  assert.deepEqual((await refs('tag')).entries, [])
  assert.deepEqual(await remoteTags('origin'), { status: 200, body: { remote: 'origin', tags: [{ name: 'release', oid }] } })
  assert.deepEqual((await remoteTags('other')).body, { remote: 'other', tags: [] })
  assert.equal((await remoteTags()).body.error.code, 'bad-request')
  assert.equal((await remoteTags(bare)).body.error.code, 'remote-missing')
  run('config', 'remote.unset.fetch', '+refs/heads/*:refs/remotes/unset/*')
  assert.equal((await remoteTags('unset')).body.error.code, 'remote-missing')
  git(bare, ['symbolic-ref', 'refs/tags/alias', 'refs/heads/main'])
  assert.equal((await remoteTags('origin')).body.error.code, 'remote-failed')
  run('remote', 'set-url', 'other', join(peer, 'missing-private-destination'))
  const failure = await remoteTags('other')
  assert.equal(failure.body.error.code, 'remote-failed')
  assert.equal(JSON.stringify(failure).includes('missing-private-destination'), false)
  assert.equal(run('show-ref'), before)
})

test('a single tag query validates only the chosen configured remote', async t => {
  const { root, addRemote } = fixture(t)
  addRemote('origin')
  addRemote('other')
  const checked: string[] = []
  const subprocess = createFakeSubprocess({ beforeSpawn: ({ argv }) => {
    if (argv.includes('check-ref-format')) checked.push(argv.at(-1)!)
  } })
  const runner = new GitRunner({ subprocess } as never)
  await listRemoteTags(runner, root, 'other', new AbortController().signal)
  assert.equal(checked.length, 1)
  assert.match(checked[0], /^refs\/remotes\/other\//u)
})

test('a truncated HEAD or remote listing cannot masquerade as an unborn branch or missing tags', async t => {
  const { root, run, addRemote } = fixture(t)
  addRemote('origin')
  run('push', '-q', 'origin', 'HEAD:refs/tags/release')
  const subprocess = createFakeSubprocess()
  const spawn = subprocess.spawn
  t.mock.method(subprocess, 'spawn', (spec: FakeSpawnSpec) => {
    if (spec.argv.includes('ls-remote') || spec.argv.includes('rev-parse')) spec.stdio.stdout.maxBytes = 8
    return spawn(spec)
  })
  const runner = new GitRunner({ subprocess } as never)
  const signal = new AbortController().signal
  await assert.rejects(listGitRefs(runner, root, { kind: 'branch' }, signal), { code: 'output-too-large' })
  await assert.rejects(listRemoteTags(runner, root, 'origin', signal), { code: 'output-too-large' })
})
