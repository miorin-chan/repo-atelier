import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { callJson, gitRaw, initRepo, postJson, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

const path = '/api/vcs.change'

function fixture(...args: Parameters<typeof jujutsuFixture>) {
  const context = jujutsuFixture(...args)
  const { repo, field, routes } = context
  const change = routes.find(entry => entry.path === path)
  const query = (head: string) => ({ scopeId: 'session', repo, selected: repo, head })
  const impact = (params: Record<string, string | string[]>) => {
    assert.ok(change && change.methods.includes('GET'), `GET ${path} is registered`)
    return callJson(change.fetch, route(path, params))
  }
  const request = (head = field('commit_id')) => ({ ...query(head), selected: [repo], workspace: 'default', action: 'new' })
  const preview = async (target: string, head = field('commit_id')) => {
    const { status, body } = await impact({ ...query(head), target })
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.target, target)
    assert.ok(typeof body.fingerprint === 'string' && body.fingerprint.length > 0)
    const form = { ...request(head), workspace: body.workspace, target, fingerprint: body.fingerprint }
    return { info: body, form }
  }
  const post = (body: object) => {
    assert.ok(change && change.methods.includes('POST'), `POST ${path} is registered`)
    return postJson(change.fetch, path, body)
  }
  const browse = async (endpoint: 'commit' | 'file', params: Record<string, string>) => {
    const entry = routes.find(item => item.path === `/api/vcs.${endpoint}`)
    assert.ok(entry && entry.methods.includes('GET'))
    const { status, body } = await callJson(entry.fetch, route(entry.path, { scopeId: 'session', repo, ...params }))
    assert.equal(status, 200, JSON.stringify(body))
    return body
  }
  return { ...context, query, impact, request, preview, post, browse }
}

test('change impact reads an empty @ without snapshotting unrecorded files or moving the operation head', { skip: !HAS_JJ }, async t => {
  const { repo, field, op, query, impact } = fixture(t)
  const head = field('commit_id')
  const changeId = field('change_id')
  const before = op()
  writeFileSync(join(repo, 'pending'), 'untouched\n')
  const { status, body } = await impact(query(head))
  assert.equal(status, 200)
  assert.deepEqual(body, { workspace: 'default', head, changeId, conflict: false, immutable: false, affectedWorkspaces: [] })
  assert.equal(field('empty'), 'true')
  assert.equal(field('commit_id'), head)
  assert.equal(op(), before)
  assert.equal(readFileSync(join(repo, 'pending'), 'utf8'), 'untouched\n')
})

test('change impact includes unselected descendant and shared workspaces but not a sibling', { skip: !HAS_JJ }, async t => {
  const { home, jj, add, run, field, op, query, impact } = fixture(t)
  jj('describe', '-m', 'common ancestor')
  const head = field('commit_id')
  add('review', '@')
  run(join(home, 'review'), 'new', '-m', 'second generation')
  add('sibling', '@-')
  add('shared', '@-')
  run(join(home, 'shared'), 'edit', 'default@')
  const before = op()
  const { status, body } = await impact(query(head))
  assert.equal(status, 200)
  assert.deepEqual(body.affectedWorkspaces.toSorted(), ['review', 'shared'])
  assert.equal(op(), before)
})

test('change impact reports a newly protected @ without creating a replacement', { skip: !HAS_JJ }, async t => {
  const { env, field, op, query, impact } = fixture(t)
  const head = field('commit_id')
  const before = op()
  writeFileSync(env.JJ_CONFIG, '[revset-aliases]\n"immutable_heads()" = "@"\n')
  const { status, body } = await impact(query(head))
  assert.equal(status, 200)
  assert.equal(body.immutable, true)
  assert.equal(field('commit_id'), head)
  assert.equal(op(), before)
})

test('outer sessions and global workspaces can describe the selected nested change with their own review', { skip: !HAS_JJ }, async t => {
  const { home, env, field, op, query, impact, request, post } = fixture(t)
  initRepo(home, { env })
  const outer = (...args: string[]) => gitRaw(home, args, env)
  outer('commit', '--allow-empty', '-m', 'parent')
  const initial = outer('rev-parse', 'HEAD')
  for (const scopeId of ['parent', 'global']) {
    const head = field('commit_id')
    const before = op()
    const { status, body } = await impact({ ...query(head), scopeId, target: head, action: 'describe' })
    assert.equal(status, 200, JSON.stringify(body))
    const form = { ...request(head), scopeId, action: 'describe', target: head, fingerprint: body.fingerprint, description: scopeId }
    const other = await post({ ...form, scopeId: scopeId === 'parent' ? 'global' : 'parent' })
    assert.deepEqual([other.status, other.body.error?.code], [409, 'worktree-stale'])
    assert.equal(op(), before)
    const saved = await post(form)
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    assert.equal(field('description'), scopeId)
    assert.equal(outer('rev-parse', 'HEAD'), initial)
    assert.equal(outer('ls-files'), '')
  }
})

test('a registered sibling needs its own authorized repository entry before it can move', { skip: !HAS_JJ }, async t => {
  const { home, add, field, post, impact, op } = fixture(t)
  add('review', '@-')
  const anchorHead = field('commit_id')
  const repo = join(home, 'review')
  const head = field('commit_id', 'review@')
  const before = op()
  const params = { scopeId: 'global', repo, selected: repo, head }
  const { status, body } = await impact(params)
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(body.workspace, 'review')
  const form = { ...params, selected: [repo], action: 'new', workspace: body.workspace }
  const denied = await post({ ...form, scopeId: 'session' })
  assert.deepEqual([denied.status, denied.body.error?.code], [400, 'not-a-repo'])
  assert.equal(op(), before)
  const saved = await post(form)
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  assert.notEqual(field('commit_id', 'review@'), head)
  assert.equal(field('commit_id'), anchorHead)
})

test('change impact rejects malformed selections, previews, undeclared scopes and stale commits before any snapshot', { skip: !HAS_JJ }, async t => {
  const { home, repo, jj, add, field, op, query, impact } = fixture(t)
  const old = field('commit_id')
  jj('new', '-m', 'current')
  add('review', '@-')
  const review = join(home, 'review')
  const params = query(field('commit_id'))
  const before = op()
  writeFileSync(join(repo, 'pending'), 'not recorded\n')
  const cases: [Record<string, string | string[]>, number, string][] = [
    [{ selected: [] }, 400, 'bad-request'],
    [{ selected: [repo, repo] }, 400, 'bad-request'],
    [{ selected: [repo, review] }, 400, 'bad-request'],
    [{ head: [] }, 400, 'bad-request'],
    [{ head: [params.head, params.head] }, 400, 'bad-request'],
    [{ head: params.head.slice(0, 12) }, 400, 'bad-request'],
    [{ head: '@' }, 400, 'bad-request'],
    [{ selected: review }, 403, 'forbidden'],
    [{ worktree: review }, 403, 'forbidden'],
    [{ repo: review, selected: review }, 400, 'not-a-repo'],
    [{ scopeId: 'unknown' }, 403, 'forbidden'],
    [{ scopeId: 'legacy' }, 403, 'forbidden'],
    [{ head: old }, 409, 'worktree-stale'],
  ]
  for (const [overrides, expected, code] of cases) {
    const { status, body } = await impact({ ...params, ...overrides })
    assert.deepEqual([status, body.error?.code], [expected, code], JSON.stringify(overrides))
  }
  assert.equal(op(), before)
  assert.equal(field('commit_id'), params.head)
  assert.equal(readFileSync(join(repo, 'pending'), 'utf8'), 'not recorded\n')
})

test('Git does not admit a Jujutsu change impact request', async t => {
  const { query, impact } = fixture(t, 'git')
  const { status, body } = await impact(query('1'.repeat(40)))
  assert.deepEqual([status, body.error?.code], [400, 'bad-request'])
})

test('new change keeps the empty parent and unrelated workspace intact and rejects replay', { skip: !HAS_JJ }, async t => {
  const { add, field, op, post, request } = fixture(t)
  add('sibling', '@-')
  const sibling = field('commit_id', 'sibling@')
  const parent = request()
  const changeId = field('change_id')
  const { status, body } = await post(parent)
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body, { head: field('commit_id'), changeId: field('change_id'), conflict: false })
  assert.notEqual(body.changeId, changeId)
  assert.equal(field('commit_id', '@-'), parent.head)
  assert.equal(field('empty'), 'true')
  assert.equal(field('commit_id', 'sibling@'), sibling)
  const beforeReplay = op()
  const replay = await post(parent)
  assert.deepEqual([replay.status, replay.body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), beforeReplay)
})

test('an immutable @ remains the exact parent of the new change', { skip: !HAS_JJ }, async t => {
  const { env, field, impact, query, request, post } = fixture(t)
  const parent = request()
  writeFileSync(env.JJ_CONFIG, `[revset-aliases]\n"immutable_heads()" = "commit_id(${parent.head})"\n`)
  assert.equal((await impact(query(parent.head))).body.immutable, true)
  const { status, body } = await post(parent)
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(field('commit_id', '@-'), parent.head)
  assert.equal(field('immutable', '@-'), 'true')
})

test('a late snapshot invalidates the selected parent and keeps the file on the same change', { skip: !HAS_JJ }, async t => {
  const { repo, read, field, query, impact, request, post } = fixture(t)
  const parent = request()
  const { status, body } = await impact(query(parent.head))
  assert.equal(status, 200)
  writeFileSync(join(repo, 'late'), 'after the preview\n')
  const stale = await post(parent)
  assert.deepEqual([stale.status, stale.body.error?.code], [409, 'worktree-stale'])
  const snapshot = request()
  assert.notEqual(snapshot.head, parent.head)
  assert.equal(field('change_id'), body.changeId)
  assert.equal(read('file', 'show', 'late'), 'after the preview')
  assert.equal(readFileSync(join(repo, 'late'), 'utf8'), 'after the preview\n')
  const retry = await post(snapshot)
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  assert.equal(field('commit_id', '@-'), snapshot.head)
})

test('renaming a workspace invalidates confirmation even when its head matches', { skip: !HAS_JJ }, async t => {
  const { jj, field, op, request, post } = fixture(t)
  const parent = request()
  jj('workspace', 'rename', 'renamed')
  assert.equal(field('commit_id'), parent.head)
  const before = op()
  const { status, body } = await post(parent)
  assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), before)
})

for (const relation of ['descendant', 'shared']) {
  test(`new change checks for a ${relation} workspace added after preview before snapshotting`, { skip: !HAS_JJ }, async t => {
    const { home, repo, jj, run, add, field, op, query, impact, request, post } = fixture(t)
    jj('describe', '-m', 'review target')
    const parent = request()
    const preview = await impact(query(parent.head))
    assert.equal(preview.status, 200)
    assert.deepEqual(preview.body.affectedWorkspaces, [])
    add('review', relation === 'shared' ? '@-' : '@')
    if (relation === 'shared') run(join(home, 'review'), 'edit', 'default@')
    const review = field('commit_id', 'review@')
    const before = op()
    writeFileSync(join(repo, 'pending'), 'do not snapshot\n')
    const { status, body } = await post(parent)
    assert.deepEqual([status, body.error?.code], [409, 'worktree-protected'])
    assert.deepEqual(body.error.affectedWorkspaces, ['review'])
    assert.equal(op(), before)
    assert.equal(field('commit_id'), parent.head)
    assert.equal(field('commit_id', 'review@'), review)
    assert.equal(readFileSync(join(repo, 'pending'), 'utf8'), 'do not snapshot\n')
  })
}

test('new change reports conflicts inherited from a merge', { skip: !HAS_JJ }, async t => {
  const { repo, jj, field, request, post } = fixture(t)
  const file = join(repo, 'file')
  writeFileSync(file, 'base\n')
  jj('new', '-m', 'left')
  writeFileSync(file, 'left\n')
  jj('bookmark', 'create', 'left')
  jj('new', '@-', '-m', 'right')
  writeFileSync(file, 'right\n')
  jj('new', 'left', '@')
  const parent = request()
  assert.equal(field('conflict'), 'true')
  const { status, body } = await post(parent)
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body, { head: field('commit_id'), changeId: field('change_id'), conflict: true })
  assert.equal(field('conflict'), 'true')
  assert.equal(field('commit_id', '@-'), parent.head)
})

test('new change reports an uncertain result if another workspace moves during verification', { skip: !HAS_JJ }, async t => {
  let created = false
  const { home, run, add, field, request, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (argv.includes('new')) created = true
    else if (created && argv.includes('workspace') && argv.includes('list')) {
      created = false
      run(join(home, 'sibling'), 'new', '-m', 'concurrent edit')
    }
  })
  add('sibling', '@-')
  const sibling = field('commit_id', 'sibling@')
  const parent = request()
  const { status, body } = await post(parent)
  assert.deepEqual([status, body.error?.code], [409, 'worktree-partial'])
  assert.equal(field('commit_id', '@-'), parent.head)
  assert.equal(field('commit_id', 'sibling@-'), sibling)
})

test('new change rejects invalid actions, extra fields, multi-selection and previews without a snapshot', { skip: !HAS_JJ }, async t => {
  const { home, repo, add, field, op, request, post } = fixture(t)
  add('review', '@-')
  const review = join(home, 'review')
  const parent = request()
  const before = op()
  writeFileSync(join(repo, 'pending'), 'not recorded\n')
  const cases: [object, number, string][] = [
    [{ action: 'edit' }, 400, 'bad-request'],
    [{ force: true }, 400, 'bad-request'],
    [{ workspace: undefined }, 400, 'bad-request'],
    [{ head: '@' }, 400, 'bad-request'],
    [{ head: parent.head.slice(0, 12) }, 400, 'bad-request'],
    [{ selected: repo }, 400, 'bad-request'],
    [{ selected: [] }, 400, 'bad-request'],
    [{ selected: [repo, repo] }, 400, 'bad-request'],
    [{ selected: [repo, review] }, 400, 'bad-request'],
    [{ selected: [review] }, 403, 'forbidden'],
    [{ repo: review, selected: [review] }, 400, 'not-a-repo'],
    [{ worktree: review }, 403, 'forbidden'],
    [{ scopeId: 'unknown' }, 403, 'forbidden'],
    [{ scopeId: 'legacy' }, 403, 'forbidden'],
  ]
  for (const [overrides, expected, code] of cases) {
    const { status, body } = await post({ ...parent, ...overrides })
    assert.deepEqual([status, body.error?.code], [expected, code], JSON.stringify(overrides))
  }
  assert.equal(op(), before)
  assert.equal(field('commit_id'), parent.head)
  assert.equal(readFileSync(join(repo, 'pending'), 'utf8'), 'not recorded\n')
})

test('Git rejects new change requests', async t => {
  const { request, post } = fixture(t, 'git')
  const { status, body } = await post(request('1'.repeat(40)))
  assert.deepEqual([status, body.error?.code], [400, 'bad-request'])
})

test('a historical target previews the empty checkout it may replace and becomes the sole parent', { skip: !HAS_JJ }, async t => {
  const { jj, field, op, preview, post } = fixture(t)
  jj('describe', '-m', 'subject\n\nbody')
  const target = field('commit_id')
  const targetChangeId = field('change_id')
  jj('new')
  const head = field('commit_id')
  const before = op()
  const { info, form } = await preview(target, head)
  assert.deepEqual(info, {
    workspace: 'default', head, changeId: field('change_id'), conflict: false, immutable: false, affectedWorkspaces: [],
    headEmpty: true, headMerge: false, headSubject: '', relation: 'ancestor',
    target, targetChangeId, description: 'subject\n\nbody\n', targetConflict: false, targetImmutable: false,
    descendants: 1, rewriteWorkspaces: [], mayAbandon: true, fingerprint: form.fingerprint,
  })
  assert.equal(op(), before)
  const { status, body } = await post(form)
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body, {
    head: field('commit_id'), changeId: field('change_id'), conflict: false, target, targetChangeId, descendants: 1,
  })
  assert.notEqual(body.changeId, info.changeId)
  assert.equal(field('commit_id', '@-'), target)
  assert.equal(field('empty'), 'true')
  assert.equal(field('hidden', `commit_id(${head})`), 'true')
})

test('describe sends multiline text over stdin and preserves change identities when rewriting descendants', { skip: !HAS_JJ }, async t => {
  const description = '--ignore-immutable\n\n中文 ✨\nJJ: literal text\n'
  const inputs: string[] = []
  const { jj, field, op, preview, post } = fixture(t, 'jujutsu', ({ argv, stdio }) => {
    if (!argv.includes('describe')) return
    assert.ok(argv.includes('--stdin'))
    assert.ok(!argv.some(arg => arg.includes('literal text')))
    assert.ok(typeof stdio.stdin === 'object' && stdio.stdin !== null)
    inputs.push(Buffer.from(stdio.stdin.data).toString())
  })
  jj('describe', '-m', 'original')
  const target = field('commit_id')
  jj('new', '-m', 'middle')
  const middle = field('change_id')
  jj('new', '-m', 'tip')
  const { info, form } = await preview(target)
  assert.equal(info.descendants, 2)
  assert.equal(info.mayAbandon, false)
  const edit = { ...form, action: 'describe', description }
  const { status, body } = await post(edit)
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(inputs, [description])
  assert.deepEqual(body, {
    head: field('commit_id'), changeId: info.changeId, conflict: false,
    target: field('commit_id', '@--'), targetChangeId: info.targetChangeId, descendants: 2,
  })
  assert.notEqual(body.head, form.head)
  assert.notEqual(body.target, target)
  assert.equal(field('change_id'), info.changeId)
  assert.equal(field('change_id', '@-'), middle)
  assert.equal(field('change_id', '@--'), info.targetChangeId)
  assert.equal(field('json(description)', '@--'), JSON.stringify(description))
  const beforeReplay = op()
  const replay = await post(edit)
  assert.deepEqual([replay.status, replay.body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), beforeReplay)
  const updated = await preview(body.target, body.head)
  assert.equal(updated.info.description, description)
  const clear = await post({ ...updated.form, action: 'describe', description: '' })
  assert.equal(clear.status, 200, JSON.stringify(clear.body))
  assert.deepEqual(inputs, [description, ''])
  assert.equal(field('json(description)', '@--'), '""')
})

test('editing an independent branch leaves @ fixed and tolerates unrelated workspace progress', { skip: !HAS_JJ }, async t => {
  const { home, run, add, jj, field, preview, post, op } = fixture(t)
  jj('describe', '-m', 'side branch')
  const target = field('commit_id')
  jj('new', '@-', '-m', 'current')
  add('review', '@-')
  const { info, form } = await preview(target)
  run(join(home, 'review'), 'new', '-m', 'independent')
  const review = field('commit_id', 'review@')
  const before = op()
  const same = await post({ ...form, action: 'describe', description: 'side branch' })
  assert.deepEqual([same.status, same.body.error?.code], [400, 'bad-request'])
  assert.equal(op(), before)
  const { status, body } = await post({ ...form, action: 'describe', description: 'revised' })
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(body.head, form.head)
  assert.equal(field('commit_id'), form.head)
  assert.equal(field('commit_id', 'review@'), review)
  assert.equal(body.target, field('commit_id', `change_id(${info.targetChangeId})`))
  assert.equal(field('description', body.target), 'revised')
})

test('a side rewrite between inspection and command execution retires confirmation without changing the target', { skip: !HAS_JJ }, async t => {
  let side: string
  let external: string | undefined
  const { jj, field, op, preview, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (!argv.includes('describe')) return
    jj('describe', side, '-m', 'external')
    external = op()
  })
  jj('describe', '-m', 'ancestor')
  const target = field('commit_id')
  jj('new', '-m', 'side')
  side = field('commit_id')
  jj('new', '@-', '-m', 'current')
  const { form } = await preview(target)
  const { status, body } = await post({ ...form, action: 'describe', description: 'obsolete' })
  assert.equal(field('commit_id', '@-'), target)
  assert.equal(op(), external)
  assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
})

test('a hidden target is stale even when its full commit id still resolves and @ has not moved', { skip: !HAS_JJ }, async t => {
  const { jj, field, op, query, impact, preview, post } = fixture(t)
  jj('describe', '-m', 'temporary side branch')
  const target = field('commit_id')
  jj('new', '@-', '-m', 'current')
  const { form } = await preview(target)
  jj('abandon', target)
  assert.equal(field('hidden', `commit_id(${target})`), 'true')
  assert.equal(field('commit_id'), form.head)
  const before = op()
  const stale = await impact({ ...query(form.head), target })
  assert.deepEqual([stale.status, stale.body.error?.code], [409, 'worktree-stale'])
  const result = await post(form)
  assert.deepEqual([result.status, result.body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), before)
})

test('changing a side descendant invalidates a description preview even at equal descendant count', { skip: !HAS_JJ }, async t => {
  const { jj, field, op, preview, post } = fixture(t)
  jj('describe', '-m', 'ancestor')
  const target = field('commit_id')
  jj('new', '-m', 'side')
  const side = field('commit_id')
  jj('new', '@-', '-m', 'current')
  const { info, form } = await preview(target)
  jj('describe', side, '-m', 'changed externally')
  const updated = await preview(target, form.head)
  assert.equal(info.descendants, 2)
  assert.equal(updated.info.descendants, 2)
  assert.notEqual(updated.info.fingerprint, form.fingerprint)
  const before = op()
  const { status, body } = await post({ ...form, action: 'describe', description: 'old confirmation' })
  assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), before)
})

for (const guard of ['immutable', 'shared']) {
  test(`the ${guard} ancestor permits a new child but blocks editing and description rewrites`, { skip: !HAS_JJ }, async t => {
    const { jj, env, add, field, op, preview, post } = fixture(t)
    jj('describe', '-m', 'ancestor')
    const target = field('commit_id')
    jj('new', '-m', 'keep this checkout')
    if (guard === 'shared') add('review', '@-')
    else writeFileSync(env.JJ_CONFIG, `[revset-aliases]\n"immutable_heads()" = "commit_id(${target})"\n`)
    const review = guard === 'shared' ? field('commit_id', 'review@') : null
    const { info, form } = await preview(target)
    assert.equal(info.targetImmutable, guard === 'immutable')
    assert.deepEqual(info.affectedWorkspaces, [])
    assert.deepEqual(info.rewriteWorkspaces, review ? ['review'] : [])
    assert.equal(info.descendants, review ? 2 : 1)
    const before = op()
    for (const command of [{ action: 'describe', description: 'blocked' }, { action: 'edit' }]) {
      const refused = await post({ ...form, ...command })
      assert.deepEqual([refused.status, refused.body.error?.code], [409, 'worktree-protected'])
      if (review) assert.deepEqual(refused.body.error.affectedWorkspaces, ['review'])
    }
    assert.equal(op(), before)
    const child = await post(form)
    assert.equal(child.status, 200, JSON.stringify(child.body))
    assert.equal(field('commit_id', '@-'), target)
    assert.equal(field('hidden', `commit_id(${form.head})`), 'false')
    if (review) assert.equal(field('commit_id', 'review@'), review)
  })
}

test('a shared checkout blocks all change actions even on an unrelated target before a snapshot', { skip: !HAS_JJ }, async t => {
  const { repo, jj, add, field, op, preview, post } = fixture(t)
  jj('describe', '-m', 'other branch')
  const target = field('commit_id')
  jj('new', '@-', '-m', 'current')
  add('review', '@')
  const { info, form } = await preview(target)
  assert.deepEqual(info.affectedWorkspaces, ['review'])
  assert.deepEqual(info.rewriteWorkspaces, [])
  const before = op()
  writeFileSync(join(repo, 'late'), 'not recorded\n')
  for (const action of ['new', 'describe', 'edit', 'merge']) {
    const { status, body } = await post({ ...form, action, ...(action === 'describe' ? { description: 'blocked' } : {}) })
    assert.deepEqual([status, body.error?.code, body.error?.affectedWorkspaces], [409, 'worktree-protected', ['review']])
  }
  assert.equal(op(), before)
})

for (const action of ['describe', 'new', 'edit', 'merge']) {
  test(`a late snapshot blocks ${action} on a historical target still visible after snapshotting`, { skip: !HAS_JJ }, async t => {
    const { repo, jj, read, field, preview, post } = fixture(t)
    jj('describe', '-m', 'ancestor')
    const target = field('commit_id')
    jj('new', '-m', 'current')
    const { info, form } = await preview(target)
    writeFileSync(join(repo, 'late'), 'after preview\n')
    const { status, body } = await post({ ...form, action, ...(action === 'describe' ? { description: 'outdated' } : {}) })
    assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
    assert.notEqual(field('commit_id'), form.head)
    assert.equal(field('change_id'), info.changeId)
    assert.equal(field('commit_id', '@-'), target)
    assert.equal(read('file', 'show', 'late'), 'after preview')
  })
}

test('after a rename only fresh confirmation can describe @ at the UTF-8 byte limit', { skip: !HAS_JJ }, async t => {
  const { jj, field, op, preview, post } = fixture(t)
  const { form } = await preview(field('commit_id'))
  jj('workspace', 'rename', 'renamed')
  const before = op()
  const { status, body } = await post({ ...form, action: 'describe', description: 'old workspace' })
  assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), before)
  const fresh = await preview(form.target, form.head)
  assert.equal(fresh.form.workspace, 'renamed')
  const description = '中'.repeat(21_845) + '\n'
  assert.equal(Buffer.byteLength(description), 65_536)
  const result = await post({ ...fresh.form, action: 'describe', description })
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(result.body.target, result.body.head)
  assert.equal(result.body.targetChangeId, fresh.info.changeId)
  assert.equal(field('json(description)'), JSON.stringify(description))
})

test('target routes reject revsets, duplicate ids, extra flags and invalid descriptions before writing', { skip: !HAS_JJ }, async t => {
  const { repo, jj, field, op, query, impact, preview, post } = fixture(t)
  jj('describe', '-m', 'ancestor')
  const target = field('commit_id')
  jj('new', '-m', 'current')
  const head = field('commit_id')
  const before = op()
  writeFileSync(join(repo, 'pending'), 'unrecorded\n')
  for (const bad of ['@-', target.slice(0, 12), `${target} | @`, [target, target]]) {
    const { status, body } = await impact({ ...query(head), target: bad })
    assert.deepEqual([status, body.error?.code], [400, 'bad-request'])
  }
  const { form } = await preview(target, head)
  const edit = { ...form, action: 'describe', description: 'new text' }
  for (const invalid of [
    { ...form, description: '' }, { ...form, target: undefined }, { ...form, fingerprint: undefined },
    { ...edit, target: '--ignore-immutable' }, { ...edit, target: '@' }, { ...edit, force: true },
    { ...edit, description: undefined }, { ...edit, description: 123 }, { ...edit, description: 'a\0b' },
    { ...edit, description: '中'.repeat(21_845) + 'ab' },
  ]) {
    const { status, body } = await post(invalid)
    assert.deepEqual([status, body.error?.code], [400, 'bad-request'])
  }
  assert.equal(op(), before)
})

test('edit checks out the original revision and preserves its named descendant and file contents', { skip: !HAS_JJ }, async t => {
  const { repo, jj, read, field, parents, op, preview, post } = fixture(t)
  const file = join(repo, 'file')
  writeFileSync(file, 'original\n')
  jj('describe', '-m', 'original')
  const target = field('commit_id')
  const targetChangeId = field('change_id')
  jj('new', '-m', 'next subject\n\nbody')
  writeFileSync(file, 'descendant\n')
  jj('bookmark', 'create', 'tip')
  const before = op()
  const { info, form } = await preview(target)
  assert.equal(info.headSubject, 'next subject')
  assert.equal(info.headEmpty, false)
  assert.equal(info.headMerge, false)
  assert.equal(info.relation, 'ancestor')
  assert.equal(info.mayAbandon, false)
  assert.equal(op(), before)
  const edit = { ...form, action: 'edit' }
  const { status, body } = await post(edit)
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body, {
    head: target, changeId: targetChangeId, conflict: false, target, targetChangeId, descendants: 1, parents: ['0'.repeat(40)],
  })
  assert.equal(field('commit_id'), target)
  assert.deepEqual(parents(), body.parents)
  assert.equal(field('commit_id', 'tip'), form.head)
  assert.equal(read('file', 'show', '-r', 'tip', 'file'), 'descendant')
  assert.equal(readFileSync(file, 'utf8'), 'original\n')
  const written = op()
  const replay = await post(edit)
  assert.deepEqual([replay.status, replay.body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), written)
})

for (const relation of ['ancestor', 'descendant']) {
  test(`merge keeps an empty first parent when the selected revision is its ${relation}`, { skip: !HAS_JJ }, async t => {
    const { jj, field, parents, preview, post } = fixture(t)
    jj('describe', '-m', 'base')
    jj('new')
    const head = field('commit_id')
    let target = field('commit_id', '@-')
    if (relation === 'descendant') {
      jj('new', '-m', 'descendant')
      target = field('commit_id')
      jj('edit', head)
    }
    const { info, form } = await preview(target, head)
    assert.equal(info.relation, relation)
    assert.equal(info.headEmpty, true)
    const { status, body } = await post({ ...form, action: 'merge' })
    assert.equal(status, 200, JSON.stringify(body))
    assert.deepEqual(body, {
      head: field('commit_id'), changeId: field('change_id'), conflict: false, target, targetChangeId: info.targetChangeId,
      descendants: info.descendants, parents: [head, target],
    })
    assert.deepEqual(parents(), [head, target])
    assert.notEqual(body.changeId, info.changeId)
    assert.notEqual(body.changeId, info.targetChangeId)
    assert.equal(field('hidden', `commit_id(${head})`), 'false')
  })
}

test('a revision checked out elsewhere is a valid second parent but cannot be edited from this session', { skip: !HAS_JJ }, async t => {
  const { home, repo, jj, add, field, parents, op, preview, post } = fixture(t)
  jj('describe', '-m', 'first')
  add('review', 'root()')
  const review = join(home, 'review')
  const target = field('commit_id', 'review@')
  writeFileSync(join(review, 'pending'), 'not recorded\n')
  const { info, form } = await preview(target)
  assert.equal(info.relation, 'unrelated')
  assert.deepEqual(info.rewriteWorkspaces, ['review'])
  assert.deepEqual(info.affectedWorkspaces, [])
  const before = op()
  for (const action of ['edit', 'merge']) {
    const multiple = await post({ ...form, action, selected: [repo, review] })
    assert.deepEqual([multiple.status, multiple.body.error?.code], [400, 'bad-request'])
    const other = await post({ ...form, action, selected: [review] })
    assert.deepEqual([other.status, other.body.error?.code], [403, 'forbidden'])
  }
  const edit = await post({ ...form, action: 'edit' })
  assert.deepEqual([edit.status, edit.body.error?.code, edit.body.error?.affectedWorkspaces], [409, 'worktree-protected', ['review']])
  assert.equal(op(), before)
  const merge = await post({ ...form, action: 'merge' })
  assert.equal(merge.status, 200, JSON.stringify(merge.body))
  assert.deepEqual(merge.body.parents, [form.head, target])
  assert.deepEqual(parents(), [form.head, target])
  assert.equal(field('commit_id', 'review@'), target)
  assert.equal(readFileSync(join(review, 'pending'), 'utf8'), 'not recorded\n')
})

function conflictingSides({ repo, jj, field }: ReturnType<typeof fixture>) {
  const path = 'both sides.txt'
  const file = join(repo, path)
  writeFileSync(file, 'base\n')
  jj('new', '-m', 'left')
  writeFileSync(file, 'left\n')
  jj('bookmark', 'create', 'left')
  const target = field('commit_id')
  jj('new', '@-', '-m', 'right')
  writeFileSync(file, 'right\n')
  jj('bookmark', 'create', 'right')
  return { file, path, target }
}

test('a zero-diff merge exposes read-only conflicts before edit abandons the unnamed merge', { skip: !HAS_JJ }, async t => {
  const context = fixture(t)
  const { field, parents, op, preview, post, browse } = context
  const { file, path, target } = conflictingSides(context)
  const { info, form } = await preview(target)
  const { status, body } = await post({ ...form, action: 'merge', reference: { kind: 'bookmark', name: 'left' } })
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body, {
    head: field('commit_id'), changeId: field('change_id'), conflict: true, target, targetChangeId: info.targetChangeId,
    descendants: 0, parents: [form.head, target], conflictFiles: [path],
  })
  assert.deepEqual(parents(), [form.head, target])
  assert.equal(field('commit_id', 'left'), target)
  assert.equal(field('commit_id', 'right'), form.head)
  assert.equal(field('empty'), 'true')
  assert.equal(field('conflict'), 'true')
  const before = op()
  const { commit } = await browse('commit', { sha: body.head })
  assert.equal(commit.sha, body.head)
  assert.deepEqual(commit.parents, body.parents)
  assert.equal(commit.conflict, true)
  assert.deepEqual(commit.files, [])
  assert.deepEqual(commit.conflictFiles, [path])
  const content = await browse('file', { scope: 'commit', rev: body.head, path })
  assert.equal(content.kind, 'text')
  assert.match(content.text, /^<<<<<<<[\s\S]*^>>>>>>>/mu)
  assert.match(content.text, /left/u)
  assert.match(content.text, /right/u)
  const leave = await preview(target)
  assert.equal(leave.info.headEmpty, true)
  assert.equal(leave.info.headMerge, true)
  assert.equal(leave.info.conflict, true)
  assert.equal(leave.info.mayAbandon, true)
  assert.equal(op(), before)
  const edit = await post({ ...leave.form, action: 'edit' })
  assert.equal(edit.status, 200, JSON.stringify(edit.body))
  assert.equal(edit.body.head, target)
  assert.equal(field('hidden', `commit_id(${body.head})`), 'true')
  assert.equal(readFileSync(file, 'utf8'), 'left\n')
})

test('a failed conflict path read keeps the verified merge successful without claiming an empty list', { skip: !HAS_JJ }, async t => {
  let attempted = false
  const context = fixture(t, 'jujutsu', ({ argv }) => {
    if (!argv.some(arg => arg.includes('conflicted_files()'))) return
    attempted = true
    throw new Error('conflict paths unavailable')
  })
  const { field, parents, preview, post } = context
  const { target } = conflictingSides(context)
  const { form } = await preview(target)
  const { status, body } = await post({ ...form, action: 'merge' })
  assert.equal(attempted, true)
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(body.conflict, true)
  assert.equal(Object.hasOwn(body, 'conflictFiles'), false)
  assert.equal(body.head, field('commit_id'))
  assert.equal(field('conflict'), 'true')
  assert.deepEqual(body.parents, [form.head, target])
  assert.deepEqual(parents(), body.parents)
})

test('a local tag supplies an immutable second parent without moving its target', { skip: !HAS_JJ }, async t => {
  const { jj, field, parents, preview, post } = fixture(t)
  jj('describe', '-m', 'release')
  const target = field('commit_id')
  jj('new', 'root()', '-m', 'current')
  jj('tag', 'set', 'v1.0', '-r', target)
  const { info, form } = await preview(target)
  assert.equal(info.targetImmutable, true)
  const { status, body } = await post({ ...form, action: 'merge', reference: { kind: 'tag', name: 'v1.0' } })
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(body.target, target)
  assert.deepEqual(body.parents, [form.head, target])
  assert.deepEqual(parents(), body.parents)
  assert.equal(field('commit_id', 'tags(exact:"v1.0")'), target)
})

for (const kind of ['bookmark', 'tag']) {
  test(`a moved ${kind} invalidates a merge even when the selected commit remains visible`, { skip: !HAS_JJ }, async t => {
    const { repo, env, jj, field, op, preview, post } = fixture(t)
    writeFileSync(env.JJ_CONFIG, '[revset-aliases]\n"immutable_heads()" = "none()"\n')
    jj('describe', '-m', 'target')
    const target = field('commit_id')
    jj(kind, 'set', 'topic')
    jj('new', '-m', 'next')
    const next = field('commit_id')
    jj('new', 'root()', '-m', 'current')
    const { form } = await preview(target)
    jj(kind, 'set', 'topic', '-r', next, ...(kind === 'tag' ? ['--allow-move'] : []))
    const before = op()
    writeFileSync(join(repo, 'pending'), 'unrecorded\n')
    const { status, body } = await post({ ...form, action: 'merge', reference: { kind, name: 'topic' } })
    assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
    assert.equal(op(), before)
    assert.equal(field('commit_id'), form.head)
    assert.equal(field('commit_id', `${kind}s(exact:"topic")`), next)
    assert.equal(field('hidden', `commit_id(${target})`), 'false')
  })
}

test('a bookmark moved between final inspection and merge execution cannot select either parent', { skip: !HAS_JJ }, async t => {
  let external: string | undefined
  const { jj, field, op, preview, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (external || !argv.includes('new')) return
    jj('bookmark', 'set', 'topic', '-r', next)
    external = op()
  })
  jj('describe', '-m', 'target')
  const target = field('commit_id')
  jj('bookmark', 'create', 'topic')
  jj('new', '-m', 'next')
  const next = field('commit_id')
  jj('new', 'root()', '-m', 'current')
  const { form } = await preview(target)
  const { status, body } = await post({ ...form, action: 'merge', reference: { kind: 'bookmark', name: 'topic' } })
  assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), external)
  assert.equal(field('commit_id'), form.head)
  assert.equal(field('commit_id', 'topic'), next)
})

test('edit detects a descendant rewrite after inspection without switching the checkout', { skip: !HAS_JJ }, async t => {
  let external: string | undefined
  const { jj, field, op, preview, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (external || !argv.includes('edit')) return
    jj('describe', side, '-m', 'external edit')
    external = op()
  })
  jj('describe', '-m', 'target')
  const target = field('commit_id')
  jj('new', '-m', 'side')
  const side = field('commit_id')
  jj('new', 'root()', '-m', 'current')
  const { form } = await preview(target)
  const { status, body } = await post({ ...form, action: 'edit' })
  assert.deepEqual([status, body.error?.code], [409, 'worktree-stale'])
  assert.equal(op(), external)
  assert.equal(field('commit_id'), form.head)
  assert.equal(field('hidden', `commit_id(${side})`), 'true')
})

test('edit cannot discard a conflicted empty merge when its last bookmark moves at execution', { skip: !HAS_JJ }, async t => {
  let external: string | undefined
  const context = fixture(t, 'jujutsu', ({ argv }) => {
    if (external || !argv.includes('edit')) return
    jj('bookmark', 'set', 'saved', '-r', 'left')
    external = op()
  })
  const { jj, field, op, preview, post } = context
  const { target } = conflictingSides(context)
  jj('new', 'right', 'left')
  jj('bookmark', 'create', 'saved')
  const { info, form } = await preview(target)
  assert.equal(info.headMerge, true)
  assert.equal(info.headEmpty, true)
  assert.equal(info.headSubject, '')
  assert.equal(info.conflict, true)
  assert.equal(info.mayAbandon, false)
  assert.equal(field('commit_id', 'saved'), form.head)
  const { status, body } = await post({ ...form, action: 'edit' })
  assert.ok(external)
  assert.equal(field('commit_id', 'saved'), target)
  assert.deepEqual([status, body.error?.code, field('commit_id'), field('hidden', `commit_id(${form.head})`)],
    [409, 'worktree-stale', form.head, 'false'])
  assert.equal(op(), external)
  assert.equal((await preview(target)).info.mayAbandon, true)
})

test('a late file before edit cannot rebase a review workspace attached at execution', { skip: !HAS_JJ }, async t => {
  let attached: string | undefined
  const { home, repo, jj, add, run, field, read, preview, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (attached || !argv.includes('edit')) return
    run(review, 'new', 'default@', '-m', 'reviewchild')
    attached = field('commit_id', 'review@')
  })
  jj('describe', '-m', 'target')
  const target = field('commit_id')
  jj('new', '-m', 'current')
  add('review', 'root()')
  const review = join(home, 'review')
  const original = field('commit_id', 'review@')
  const { info, form } = await preview(target)
  writeFileSync(join(repo, 'late'), 'after preview\n')
  const { status, body } = await post({ ...form, action: 'edit' })
  // An early snapshot can reject the edit before the external command ever runs.
  const expectedReview = attached ?? original
  assert.deepEqual([status, body.error?.code, field('commit_id', 'review@')], [409, 'worktree-stale', expectedReview])
  assert.equal(run(review, 'log', '-G', '-r', '@', '-T', 'commit_id'), expectedReview)
  assert.equal(field('change_id'), info.changeId)
  assert.notEqual(field('commit_id'), form.head)
  assert.equal(read('file', 'show', 'late'), 'after preview')
})

test('a rule protecting merge parents cannot silently freeze a sibling checkout', { skip: !HAS_JJ }, async t => {
  const { env, jj, add, field, op, preview, post } = fixture(t)
  jj('describe', '-m', 'first')
  add('review', 'root()')
  writeFileSync(env.JJ_CONFIG, '[revset-aliases]\n"immutable_heads()" = "merges()-"\n')
  const target = field('commit_id', 'review@')
  const before = op()
  const { info, form } = await preview(target)
  const result = await post({ ...form, action: 'merge' })
  assert.deepEqual([result.status, result.body.error?.code], [409, 'worktree-protected'])
  assert.deepEqual(info.uncertainWorkspaces, ['default', 'review'])
  assert.equal(op(), before)
  assert.equal(field('immutable', 'review@'), 'false')
  assert.equal(field('commit_id', 'review@'), target)
})

test('same-head changes, root merges and malformed reference inputs are rejected before snapshotting', { skip: !HAS_JJ }, async t => {
  const { repo, jj, field, op, preview, post } = fixture(t)
  jj('describe', '-m', 'parent')
  jj('bookmark', 'create', 'topic')
  jj('new', '-m', 'current')
  const head = field('commit_id')
  const before = op()
  writeFileSync(join(repo, 'late'), 'unrecorded\n')
  const same = await preview(head)
  assert.equal(same.info.relation, 'same')
  const root = await preview('0'.repeat(40))
  const { form } = await preview(field('commit_id', '@-'))
  const reference = { kind: 'bookmark', name: 'topic' }
  const merge = { ...form, action: 'merge' }
  for (const invalid of [
    { ...same.form, action: 'edit' }, { ...same.form, action: 'merge' }, { ...root.form, action: 'merge' },
    { ...form, action: 'edit', reference }, { ...form, action: 'edit', description: 'override' },
    { ...merge, description: 'override' }, { ...merge, target: undefined }, { ...merge, fingerprint: undefined },
    { ...merge, reference: 'topic' }, { ...merge, reference: { kind: 'remote', name: 'topic' } },
    { ...merge, reference: { ...reference, force: true } }, { ...merge, reference: { ...reference, name: '--ignore-immutable' } },
    { ...merge, reference: { ...reference, name: 'topic") | all()' } },
  ]) {
    const { status, body } = await post(invalid)
    assert.deepEqual([status, body.error?.code], [400, 'bad-request'], JSON.stringify(invalid))
  }
  assert.equal(op(), before)
  assert.equal(field('commit_id'), head)
})
