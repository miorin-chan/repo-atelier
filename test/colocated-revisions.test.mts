import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import type { RevisionQuery } from '../dist/core/revision.js'
import { callJson, gitRaw, postJson, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

function fixture(t: TestContext, observe: (argv: string[]) => void = () => {}) {
  const context = jujutsuFixture(t, 'colocated', ({ argv }) => observe(argv))
  const { repo, env, field, jj, routes } = context
  const git = (...args: string[]) => gitRaw(repo, args, env).trim()
  const put = (path: string, value: string) => writeFileSync(join(repo, path), value + '\n')
  const id = () => field('commit_id')
  put('story', 'base')
  jj('describe', '-m', 'base')
  const base = id()
  const branch = (name: string, from = base) => {
    jj('new', from)
    put(name, name)
    if (name === 'side') put('other', 'other')
    jj('describe', '-m', name)
    return id()
  }
  const side = branch('side')
  const alt = branch('alt')
  const parent = branch('parent')
  const head = branch('current', parent)
  const stage = () => {
    put('story', 'staged')
    git('add', 'story')
    git('update-index', '--add', '--cacheinfo', `100644,${git('rev-parse', ':story')},absent`)
    put('story', 'base')
  }
  const checkout = () => ({
    head: id(), gitHead: git('rev-parse', 'HEAD'), refs: git('for-each-ref', 'refs/heads', 'refs/tags'),
    index: readFileSync(join(repo, '.git', 'index')), disk: readFileSync(join(repo, 'story'), 'utf8'),
  })
  const endpoint = routes.find(item => item.path === '/api/vcs.revision')!
  const scope = { scopeId: 'session', repo }
  const preview = (query: RevisionQuery) => callJson(endpoint.fetch, route(endpoint.path, { ...scope, selected: repo,
    ...Object.fromEntries(Object.entries(query).map(([key, value]) => [key, String(value)])) }))
  const post = (query: RevisionQuery, { workspace, fingerprint }: { workspace: string, fingerprint: string }) =>
    postJson(endpoint.fetch, endpoint.path, { ...scope, selected: [repo], ...query, workspace, fingerprint,
      ...(query.action === 'split' && { description: 'part', files: ['side'] }),
      ...(query.action === 'squash' && { description: 'combined' }) })
  return { ...context, git, put, id, checkout, stage, side, alt, parent, head, preview, post }
}

test('revision previews protect both sides of a rewrite and insertions even on a side branch', { skip: !HAS_JJ }, async t => {
  const { stage, op, head, parent, side, alt, checkout, preview, post } = fixture(t)
  stage()
  const before = { op: op(), ...checkout() }
  const cases: RevisionQuery[] = [
    { head, action: 'insertBefore', target: side }, { head, action: 'insertAfter', target: side },
    { head, action: 'abandon', target: head }, { head, action: 'rebase', target: parent, destination: alt, descendants: true },
    { head, action: 'squash', target: side, destination: parent }, { head, action: 'squash', target: side, destination: head },
  ]
  for (const query of cases) {
    const impact = await preview(query)
    assert.deepEqual([impact.status, impact.body.blocked], [200, 'gitIndex'], JSON.stringify(query))
    const reply = await post(query, impact.body)
    assert.deepEqual([reply.status, reply.body.error?.code], [409, 'worktree-dirty'])
    assert.deepEqual({ op: op(), ...checkout() }, before)
  }
})

for (const action of ['duplicate', 'revert', 'abandon', 'rebase', 'squash', 'split'] as const) {
  test(`${action} without a checkout or bookmark change leaves a staged and edited file untouched`, { skip: !HAS_JJ }, async t => {
    const commands: string[][] = []
    const { head, side, alt, op, preview, post, checkout, stage, put } = fixture(t, argv => commands.push(argv))
    stage()
    put('story', 'unrecorded')
    const before = checkout()
    const previous = op()
    const query = { head, action, target: action === 'duplicate' || action === 'revert' ? head : side,
      ...(action === 'rebase' && { destination: head }), ...(action === 'squash' && { destination: alt }) }
    const impact = await preview(query)
    assert.equal(impact.body.blocked, null)
    const reply = await post(query, impact.body)
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    assert.equal(reply.body.head, head)
    assert.notEqual(op(), previous)
    assert.deepEqual(checkout(), before)
    for (const args of commands.filter(args => args.includes('--color=never'))) {
      assert.ok(args.includes('--ignore-working-copy') && args.some(arg => arg.startsWith('--at-op=')), args.join(' '))
    }
  })
}

test('a side rewrite with a bookmark needs a clean index and exports the new Git target', { skip: !HAS_JJ }, async t => {
  const { head, side, alt, git, jj, op, checkout, stage, preview, post } = fixture(t)
  jj('bookmark', 'create', 'topic', '-r', side)
  const query = { head, action: 'rebase', target: side, destination: alt } as const
  const impact = await preview(query)
  assert.equal(impact.body.blocked, null)
  stage()
  const before = { op: op(), ...checkout() }
  const blocked = await post(query, impact.body)
  assert.deepEqual([blocked.status, blocked.body.error?.code], [409, 'worktree-dirty'])
  assert.deepEqual({ op: op(), ...checkout() }, before)
  git('restore', '--staged', '--', 'story', 'absent')
  const success = await post(query, (await preview(query)).body)
  assert.equal(success.status, 200, JSON.stringify(success.body))
  assert.notEqual(success.body.focus, side)
  assert.equal(git('rev-parse', 'refs/heads/topic'), success.body.focus)
})

test('a Git merge starting during the rehearsal stops insertion before its snapshot', { skip: !HAS_JJ }, async t => {
  let merge = false
  const { head, side, parent, repo, op, checkout, preview, post } = fixture(t, argv => {
    if (argv.includes('new') && argv.includes('--no-integrate-operation')) {
      writeFileSync(join(repo, '.git', 'MERGE_HEAD'), side + '\n', { flag: 'wx' })
      merge = true
    }
    if (merge && argv.includes('snapshot.auto-update-stale=false')) assert.fail('unexpected snapshot or checkout')
  })
  const query = { head, action: 'insertBefore', target: parent } as const
  const before = { op: op(), ...checkout() }
  const reply = await post(query, (await preview(query)).body)
  assert.ok(merge)
  assert.deepEqual([reply.status, reply.body.error?.code], [409, 'worktree-dirty'])
  assert.deepEqual({ op: op(), ...checkout() }, before)
})

for (const when of ['rehearsal', 'after snapshot', 'discovery configuration change']) {
  test(`late changes stop a colocated rewrite before checkout (${when})`, { skip: !HAS_JJ }, async t => {
    let snapshot = false
    let injected = false
    let writes = 0
    const { head, repo, op, put, checkout, preview, post } = fixture(t, argv => {
      const candidate = argv.includes('--no-integrate-operation')
      if (argv.includes('abandon') && !candidate) writes++
      if (!injected && (when === 'after snapshot' ? snapshot : candidate)) {
        injected = true
        if (when === 'discovery configuration change') {
          mkdirSync(join(repo, '.kanon'), { recursive: true })
          put('.kanon/repositories.json', JSON.stringify({ repositoryLimit: 42 }))
        } else put('story', 'late')
      }
      if (argv.includes('log') && argv.includes('snapshot.auto-update-stale=false')) snapshot = true
    })
    const query = { head, action: 'abandon', target: head } as const
    const before = { op: op(), ...checkout() }
    const reply = await post(query, (await preview(query)).body)
    assert.deepEqual([injected, snapshot, writes], [true, when === 'after snapshot', 0])
    assert.deepEqual([reply.status, reply.body.error?.code, reply.body.error?.snapshotRecorded], [409, 'worktree-stale', undefined])
    assert.deepEqual({ op: op(), ...checkout() }, { ...before, disk: when === 'discovery configuration change' ? before.disk : 'late\n' })
  })
}

test('a changed @ on the same Git parent cannot trigger automatic checkout repair', { skip: !HAS_JJ }, async t => {
  const { head, id, jj, parent, git, op, checkout, preview } = fixture(t)
  jj('--ignore-working-copy', 'describe', '-m', 'external')
  assert.notEqual(id(), head)
  assert.equal(git('rev-parse', 'HEAD'), parent)
  const before = { op: op(), ...checkout() }
  const reply = await preview({ head: id(), action: 'abandon', target: parent })
  assert.deepEqual([reply.status, reply.body.error?.code], [409, 'worktree-stale'])
  assert.deepEqual({ op: op(), ...checkout() }, before)
})

test('a completed snapshot is reported when a late edit retires an abandon confirmation', { skip: !HAS_JJ }, async t => {
  let writes = 0
  const { head, op, preview, post, field, put, read } = fixture(t, argv => {
    if (argv.includes('log') && argv.includes('snapshot.auto-update-stale=false')) put('story', 'late')
    if (argv.includes('abandon') && !argv.includes('--no-integrate-operation')) writes++
  })
  const query = { head, action: 'abandon', target: head } as const
  const change = field('change_id')
  const before = op()
  const reply = await post(query, (await preview(query)).body)
  assert.deepEqual([reply.status, reply.body.error?.code, reply.body.error?.snapshotRecorded], [409, 'worktree-stale', true])
  assert.notEqual(op(), before)
  assert.equal(field('change_id'), change)
  assert.equal(read('file', 'show', '-r', '@', 'story'), 'late')
  assert.equal(writes, 0)
})

test('a new index lock during readback makes an applied revision uncertain without replay', { skip: !HAS_JJ }, async t => {
  let writes = 0
  let locked = false
  const { head, repo, op, preview, post } = fixture(t, argv => {
    if (argv.includes('abandon') && !argv.includes('--no-integrate-operation')) writes++
    if (writes && !locked && argv.includes('op') && argv.includes('log')) {
      writeFileSync(join(repo, '.git', 'index.lock'), 'busy', { flag: 'wx' })
      locked = true
    }
  })
  const before = op()
  const query = { head, action: 'abandon', target: head } as const
  const reply = await post(query, (await preview(query)).body)
  assert.ok(locked)
  assert.deepEqual([reply.status, reply.body.error?.code], [409, 'worktree-partial'])
  assert.notEqual(op(), before)
  assert.equal(writes, 1)
})
