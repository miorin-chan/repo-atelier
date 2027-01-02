import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import type { RevisionAction, RevisionImpact, RevisionQuery, RevisionResult } from '../dist/core/revision.js'
import { callJson, gitRaw, postJson, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

const path = '/api/vcs.revision'

function fixture(...args: Parameters<typeof jujutsuFixture>) {
  const context = jujutsuFixture(...args)
  const { repo, routes, jj, read, field } = context
  const id = (rev = '@') => field('commit_id', rev)
  const record = (description: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text)
    jj('describe', '-m', description)
    return id()
  }
  const content = (rev: string, file: string) => read('file', 'show', '-r', rev, '--', file)
  const files = (rev: string) => read('file', 'list', '-r', rev).split('\n').filter(Boolean).sort()
  const revision = routes.find(item => item.path === path)
  const query = (action: RevisionAction, target = id(), options: Omit<RevisionQuery, 'action' | 'target' | 'head'> = {}) => ({
    action, target, head: id(), ...options,
  })
  const get = (params: Record<string, string | string[] | boolean>) => {
    assert.ok(revision && revision.methods.includes('GET'), `GET ${path} is registered`)
    const fields = Object.entries(params).map(([key, value]) => [key, typeof value === 'boolean' ? String(value) : value])
    return callJson(revision.fetch, route(path, { scopeId: 'session', repo, selected: repo, ...Object.fromEntries(fields) }))
  }
  const preview = async (params: RevisionQuery, blocked: RevisionImpact['blocked'] = null) => {
    const { status, body } = await get({ ...params })
    assert.equal(status, 200, JSON.stringify(body))
    const info: RevisionImpact = body
    assert.equal(info.head, params.head)
    assert.equal(info.workspace, args[1] === 'linked' ? 'source' : 'default')
    assert.equal(info.source.sha, params.target)
    assert.equal(info.blocked, blocked, JSON.stringify(info))
    assert.ok(typeof info.fingerprint === 'string' && info.fingerprint.length > 0)
    const form = { ...params, workspace: info.workspace, fingerprint: info.fingerprint }
    return { info, form }
  }
  const post = (body: object) => {
    assert.ok(revision && revision.methods.includes('POST'), `POST ${path} is registered`)
    return postJson(revision.fetch, path, { scopeId: 'session', repo, selected: [repo], ...body })
  }
  async function apply<T extends RevisionQuery>(form: T): Promise<RevisionResult> {
    const { status, body } = await post(form)
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.action, form.action)
    assert.equal(body.target, form.target)
    assert.equal(body.head, id())
    assert.equal(body.changeId, field('change_id'))
    assert.match(body.focus, /^[0-9a-f]{40}$/u)
    assert.equal(body.focusChangeId, field('change_id', body.focus))
    assert.equal(field('hidden', body.focus), 'false')
    return body
  }
  return { ...context, id, record, content, files, query, get, preview, post, apply }
}

function refused(result: Awaited<ReturnType<typeof postJson>>, status: number, code: string) {
  assert.deepEqual([result.status, result.body.error?.code], [status, code], JSON.stringify(result.body))
}

test('a global revision review cannot be transferred to another scope', { skip: !HAS_JJ }, async t => {
  const { record, op, query, preview, post, apply } = fixture(t)
  const target = record('original', { file: 'update\n' })
  const params = { ...query('duplicate', target), scopeId: 'global' }
  const { form } = await preview(params)
  const before = op()
  refused(await post({ ...form, scopeId: 'parent' }), 409, 'worktree-stale')
  assert.equal(op(), before)
  await apply(form)
})

test('a second copy or inverse needs a fresh preview even when @ and the source stayed put', { skip: !HAS_JJ }, async t => {
  const { record, op, query, preview, apply, post } = fixture(t)
  const source = record('original', { file: 'update\n' })
  for (const action of ['duplicate', 'revert'] as const) {
    const params = query(action, source)
    const { form } = await preview(params)
    await apply(form)
    const after = op()
    refused(await post(form), 409, 'worktree-stale')
    assert.equal(op(), after)
    assert.notEqual((await preview(params)).form.fingerprint, form.fingerprint)
  }
})

test('duplicate copies the recorded tree and parent under a fresh change id without moving the bookmark or @', { skip: !HAS_JJ }, async t => {
  const { repo, jj, field, id, record, content, files, parents, op, query, preview, apply } = fixture(t)
  const base = record('base', { common: 'keep\n' })
  jj('new')
  const target = record('original\n\nbody', { original: 'copied\n' })
  jj('bookmark', 'create', 'topic')
  const changeId = field('change_id')
  jj('new')
  const head = record('current', { later: 'separate\n' })
  const before = op()
  writeFileSync(join(repo, 'pending'), 'not recorded\n')
  const { info, form } = await preview(query('duplicate', target))
  assert.deepEqual(info.source, {
    sha: target, changeId, description: 'original\n\nbody\n', parents: [base], conflict: false, immutable: false,
    empty: false, bookmarks: ['topic'],
  })
  assert.equal(info.affected, 0)
  assert.deepEqual(info.affectedWorkspaces, [])
  assert.equal(op(), before)
  assert.equal(id(), head)
  assert.equal(readFileSync(join(repo, 'pending'), 'utf8'), 'not recorded\n')
  const result = await apply(form)
  assert.equal(result.head, head)
  assert.notEqual(result.focusChangeId, changeId)
  assert.deepEqual(parents(result.focus), [base])
  assert.equal(field('description', result.focus), 'original\n\nbody')
  assert.deepEqual(files(result.focus), ['common', 'original'])
  assert.equal(content(result.focus, 'original'), 'copied')
  assert.equal(id('topic'), target)
  assert.deepEqual(result.conflicts, [])
})

test('revert applies the inverse above @ while keeping later files and the protected source intact', { skip: !HAS_JJ }, async t => {
  const { repo, jj, id, record, content, files, parents, query, preview, apply } = fixture(t)
  record('base', { file: 'base\n' })
  jj('new')
  const target = record('update', { file: 'updated\n', extra: 'remove me\n' })
  jj('new')
  const head = record('later', { later: 'keep\n' })
  jj('tag', 'set', 'v1', '-r', target)
  writeFileSync(join(repo, 'file'), 'pending\n')
  const { info, form } = await preview(query('revert', target))
  assert.equal(info.source.immutable, true)
  const result = await apply(form)
  assert.equal(result.head, head)
  assert.deepEqual(parents(result.focus), [head])
  assert.deepEqual(files(result.focus), ['file', 'later'])
  assert.equal(content(result.focus, 'file'), 'base')
  assert.equal(content(result.focus, 'later'), 'keep')
  assert.equal(id('tags(exact:"v1")'), target)
  assert.equal(content(head, 'file'), 'updated')
  assert.equal(readFileSync(join(repo, 'file'), 'utf8'), 'pending\n')
  assert.deepEqual(result.conflicts, [])
})

for (const action of ['insertBefore', 'insertAfter'] as const) {
  test(`${action} edits a new empty revision and reconnects the named revisions on each side`, { skip: !HAS_JJ }, async t => {
    const { repo, jj, id, record, field, parents, files, op, query, preview, apply } = fixture(t)
    const base = record('base', { base: 'base\n' })
    jj('new')
    const target = record('target', { source: 'source\n' })
    const sourceChange = field('change_id')
    jj('bookmark', 'create', 'topic')
    jj('new')
    record('child', { child: 'child\n' })
    const childChange = field('change_id')
    jj('bookmark', 'create', 'tip')
    jj('new', 'root()')
    const { info, form } = await preview(query(action, target))
    assert.equal(info.mayAbandon, true)
    assert.equal(info.affected, action === 'insertBefore' ? 2 : 1)
    assert.deepEqual(info.bookmarks, ['tip'])
    const result = await apply(form)
    assert.equal(result.focus, result.head)
    assert.equal(field('empty'), 'true')
    assert.equal(field('hidden', `commit_id(${form.head})`), 'true')
    assert.equal(field('change_id', 'topic'), sourceChange)
    assert.equal(field('change_id', 'tip'), childChange)
    assert.deepEqual(files('tip'), ['base', 'child', 'source'])
    if (action === 'insertBefore') {
      assert.deepEqual(parents(), [base])
      assert.deepEqual(parents('topic'), [result.head])
      assert.deepEqual(parents('tip'), [id('topic')])
      assert.deepEqual(files('@'), ['base'])
    } else {
      assert.equal(id('topic'), target)
      assert.deepEqual(parents(), [target])
      assert.deepEqual(parents('tip'), [result.head])
      assert.deepEqual(files('@'), ['base', 'source'])
    }
    // Read disk first, then use a normal snapshot-capable command to detect a stale checkout.
    assert.equal(readFileSync(join(repo, 'base'), 'utf8'), 'base\n')
    assert.equal(existsSync(join(repo, 'source')), action === 'insertAfter')
    assert.equal(existsSync(join(repo, 'child')), false)
    const written = op()
    jj('status')
    assert.equal(id(), result.head)
    assert.equal(op(), written)
  })
}

test('insertBefore warns before replacing the unnamed empty checkout itself', { skip: !HAS_JJ }, async t => {
  const { repo, jj, id, record, op, field, parents, query, preview, apply } = fixture(t)
  const base = record('base', { base: 'keep\n' })
  jj('new')
  const target = id()
  const before = op()
  const { info, form } = await preview(query('insertBefore', target))
  assert.equal(info.source.empty, true)
  assert.equal(info.mayAbandon, true)
  assert.equal(op(), before)
  const result = await apply(form)
  assert.equal(result.focus, result.head)
  assert.notEqual(result.changeId, info.source.changeId)
  assert.equal(field('hidden', `commit_id(${target})`), 'true')
  assert.deepEqual(parents(), [base])
  assert.equal(readFileSync(join(repo, 'base'), 'utf8'), 'keep\n')
})

for (const descendants of [false, true]) {
  test(`rebase ${descendants ? 'with descendants' : 'of one revision'} verifies the actual checkout and both file trees`, { skip: !HAS_JJ }, async t => {
    const { jj, id, field, parents, record, files, query, preview, apply } = fixture(t)
    const base = record('base', { base: 'base\n' })
    jj('new')
    const destination = record('other', { other: 'other\n' })
    jj('new', base)
    const target = record('source', { source: 'source\n' })
    jj('bookmark', 'create', 'topic')
    jj('new')
    record('child', { child: 'child\n' })
    const child = field('change_id')
    const { info, form } = await preview(query('rebase', target, { destination, descendants }))
    assert.equal(info.destination?.sha, destination)
    assert.equal(info.affected, 2)
    const result = await apply(form)
    assert.equal(result.focusChangeId, info.source.changeId)
    assert.equal(result.focus, id('topic'))
    assert.deepEqual(parents('topic'), [destination])
    assert.deepEqual(files('topic'), ['base', 'other', 'source'])
    assert.equal(result.changeId, child)
    assert.deepEqual(parents(), [descendants ? result.focus : base])
    assert.deepEqual(files('@'), descendants ? ['base', 'child', 'other', 'source'] : ['base', 'child'])
    assert.deepEqual(result.conflicts, [])
  })
}

test('rebase reports the conflicted revision when both lines changed the same content', { skip: !HAS_JJ }, async t => {
  const { jj, field, parents, record, query, preview, apply } = fixture(t)
  const base = record('base', { file: 'base\n' })
  jj('new')
  const destination = record('left', { file: 'left\n' })
  jj('new', base)
  const target = record('right', { file: 'right\n' })
  const { form } = await preview(query('rebase', target, { destination }))
  const result = await apply(form)
  assert.equal(result.focus, result.head)
  assert.deepEqual(parents(), [destination])
  assert.equal(field('conflict'), 'true')
  assert.deepEqual(result.conflicts, [result.head])
})

test('squash combines both trees at the destination and leaves a new working copy above it', { skip: !HAS_JJ }, async t => {
  const { jj, id, field, parents, record, content, files, query, preview, apply } = fixture(t)
  const destination = record('destination', { first: 'original\n' })
  const destinationChange = field('change_id')
  jj('new')
  const target = record('source', { second: 'source\n' })
  jj('bookmark', 'create', 'topic')
  const { info, form } = await preview(query('squash', target, { destination }))
  assert.equal(info.destination?.changeId, destinationChange)
  const description = 'combined\n\nsecond line 中文'
  const result = await apply({ ...form, description })
  assert.equal(result.focusChangeId, destinationChange)
  assert.equal(id('topic'), result.focus)
  assert.notEqual(result.changeId, info.source.changeId)
  assert.equal(field('hidden', `commit_id(${target})`), 'true')
  assert.equal(field('description', result.focus), description)
  assert.deepEqual(files(result.focus), ['first', 'second'])
  assert.equal(content(result.focus, 'second'), 'source')
  assert.deepEqual(parents(), [result.focus])
  assert.equal(field('empty'), 'true')
})

test('split keeps the literal selected path on the original change and the remainder in its child', { skip: !HAS_JJ }, async t => {
  const { jj, field, id, parents, record, files, content, op, query, preview, post, apply } = fixture(t)
  const selected = 'glob:*.txt'
  const target = record('original', { [selected]: 'literal\n', 'other.txt': 'remaining\n' })
  jj('bookmark', 'create', 'topic')
  const { info, form } = await preview(query('split', target))
  assert.deepEqual(info.files.toSorted(), [selected, 'other.txt'].sort())
  const description = 'selected\n\nfirst part'
  const before = op()
  for (const files of [[], [selected, selected], info.files, ['missing'], ['../other.txt'], 'other.txt']) {
    refused(await post({ ...form, description, files }), 400, 'bad-request')
  }
  assert.equal(op(), before)
  const result = await apply({ ...form, description, files: [selected] })
  assert.equal(result.focusChangeId, info.source.changeId)
  assert.notEqual(result.focus, target)
  assert.deepEqual(files(result.focus), [selected])
  assert.equal(field('description', result.focus), description)
  assert.equal(result.remainder, result.head)
  assert.equal(id('topic'), result.head)
  assert.deepEqual(parents(), [result.focus])
  assert.deepEqual(files('@'), [selected, 'other.txt'].sort())
  assert.equal(content('@', 'other.txt'), 'remaining')
  assert.equal(field('description'), 'original')
})

for (const retainBookmarks of [false, true]) {
  test(`abandon ${retainBookmarks ? 'moves the source bookmark back' : 'deletes the source bookmark by default'} and rebases the checkout`, { skip: !HAS_JJ }, async t => {
    const { jj, id, field, parents, record, files, query, preview, apply, post, op } = fixture(t)
    const base = record('base', { base: 'base\n' })
    jj('new')
    const target = record('remove', { removed: 'remove\n' })
    jj('bookmark', 'create', 'topic')
    jj('new')
    record('keep', { child: 'child\n' })
    const child = field('change_id')
    const { info, form } = await preview(query('abandon', target, retainBookmarks ? { retainBookmarks } : {}))
    assert.deepEqual(info.source.bookmarks, ['topic'])
    assert.equal(info.affected, 2)
    const result = await apply(form)
    assert.equal(result.focus, result.head)
    assert.equal(result.changeId, child)
    assert.equal(field('hidden', `commit_id(${target})`), 'true')
    assert.deepEqual(parents(), [base])
    assert.deepEqual(files('@'), ['base', 'child'])
    assert.equal(id('bookmarks(exact:"topic")'), retainBookmarks ? base : '')
    const written = op()
    refused(await post(form), 409, 'worktree-stale')
    assert.equal(op(), written)
  })
}

test('a clone protects its trunk but allows abandoning @ on the same parent', { skip: !HAS_JJ }, async t => {
  const { repo, jj, id, record, field, parents, query, preview, apply } = fixture(t, 'clone')
  await preview(query('abandon', id('trunk()')), 'immutable')
  const base = record('base', { base: 'keep\n' })
  jj('new')
  const target = record('discard', { discard: 'remove\n' })
  const { info, form } = await preview(query('abandon', target))
  assert.equal(readFileSync(join(repo, 'discard'), 'utf8'), 'remove\n')
  const result = await apply(form)
  assert.equal(result.focus, result.head)
  assert.notEqual(result.changeId, info.source.changeId)
  assert.equal(field('hidden', `commit_id(${target})`), 'true')
  assert.equal(field('empty'), 'true')
  assert.deepEqual(parents(), [base])
  assert.equal(existsSync(join(repo, 'discard')), false)
  assert.equal(readFileSync(join(repo, 'base'), 'utf8'), 'keep\n')
  jj('status')
  assert.equal(id(), result.head)
  jj('config', 'set', '--repo', 'revset-aliases."trunk()"', 'main@origin | bookmarks()')
  await preview(query('abandon'), 'unknown')
})

test('abandon rejects bookmark retention when the merge has two possible parent targets', { skip: !HAS_JJ }, async t => {
  const { jj, id, record, parents, op, query, preview, post } = fixture(t)
  const left = record('left', { left: 'left\n' })
  jj('new', 'root()')
  const right = record('right', { right: 'right\n' })
  jj('new', left, right, '-m', 'merge')
  jj('bookmark', 'create', 'saved')
  const target = id()
  jj('new', '-m', 'current')
  const before = op()
  const { info, form } = await preview(query('abandon', target, { retainBookmarks: true }), 'conflict')
  assert.deepEqual(info.source.parents, [left, right])
  assert.deepEqual(info.source.bookmarks, ['saved'])
  assert.equal(info.source.conflict, false)
  refused(await post(form), 409, 'worktree-protected')
  assert.equal(op(), before)
  assert.equal(id('saved'), target)
  assert.equal(id(), form.head)
  assert.deepEqual(parents(), [target])
})

test('previews explain missing and cyclic destinations and an unsplittable source before writing', { skip: !HAS_JJ }, async t => {
  const { jj, id, record, query, preview, post, op } = fixture(t)
  const target = record('one file', { file: 'only file\n' })
  jj('new', '-m', 'child')
  const before = op()
  for (const action of ['squash', 'rebase'] as const) {
    const { form } = await preview(query(action, target), 'destination')
    refused(await post(action === 'squash' ? { ...form, description: 'combined' } : form), 400, 'bad-request')
  }
  await preview(query('rebase', target, { destination: id(), descendants: true }), 'cycle')
  await preview(query('split', target), 'files')
  assert.equal(op(), before)
})

test('immutable revisions can be copied but not abandoned, even with an unrecorded file', { skip: !HAS_JJ }, async t => {
  const { repo, jj, id, record, op, query, preview, post } = fixture(t)
  const target = record('published', { file: 'original\n' })
  jj('new', '-m', 'current')
  jj('tag', 'set', 'v1', '-r', target)
  const before = op()
  writeFileSync(join(repo, 'late'), 'do not record\n')
  const { info, form } = await preview(query('abandon', target), 'immutable')
  assert.equal(info.source.immutable, true)
  refused(await post(form), 409, 'worktree-protected')
  await preview(query('duplicate', target))
  assert.equal(op(), before)
  assert.equal(id(), form.head)
  assert.equal(id('tags(exact:"v1")'), target)
})

test('an unselected workspace descending from the source blocks history changes before any snapshot', { skip: !HAS_JJ }, async t => {
  const { repo, jj, id, record, add, query, preview, post, op } = fixture(t)
  const target = record('shared', { first: 'first\n', second: 'second\n' })
  add('review', '@')
  const review = id('review@')
  jj('new', 'root()')
  const head = record('session', { own: 'session\n' })
  const before = op()
  writeFileSync(join(repo, 'late'), 'not recorded\n')
  for (const params of [
    query('insertBefore', target), query('insertAfter', target), query('abandon', target),
    query('split', target), query('rebase', target, { destination: head }), query('squash', head, { destination: target }),
  ]) {
    const { info, form } = await preview(params, 'shared')
    assert.deepEqual(info.affectedWorkspaces, ['review'])
    const extra = form.action === 'split' ? { files: ['first'], description: 'part' }
      : form.action === 'squash' ? { description: 'combined' } : {}
    const result = await post({ ...form, ...extra })
    refused(result, 409, 'worktree-protected')
    assert.deepEqual(result.body.error.affectedWorkspaces, ['review'])
  }
  assert.equal(op(), before)
  assert.equal(id(), head)
  assert.equal(id('review@'), review)
})

test('a tag on a mutable source blocks a rewrite when its fate is unknown', { skip: !HAS_JJ }, async t => {
  const { env, jj, record, op, query, preview, post, id } = fixture(t)
  writeFileSync(env.JJ_CONFIG, '[revset-aliases]\n"immutable_heads()" = "none()"\n')
  const target = record('tagged', { source: 'original\n' })
  jj('tag', 'set', 'saved')
  jj('new')
  const before = op()
  const { info, form } = await preview(query('abandon', target), 'unknown')
  assert.equal(info.source.immutable, false)
  refused(await post(form), 409, 'worktree-protected')
  assert.equal(op(), before)
  assert.equal(id('tags(exact:"saved")'), target)
})

for (const when of ['before preview', 'after preview', 'during rehearsal', 'after snapshot'] as const) {
  test(`split preserves index-only content staged ${when} in a colocated checkout`, { skip: !HAS_JJ }, async t => {
    let staged = false
    let snapshot = false
    let rehearsal = false
    let split = false
    const { repo, env, record, jj, op, id, query, preview, post } = fixture(t, 'colocated', ({ argv }) => {
      if (argv.includes('split')) {
        if (!argv.includes('--no-integrate-operation')) split = true
        else {
          rehearsal = true
          if (when === 'during rehearsal') stage()
        }
      }
      if (argv.includes('log') && argv.includes('snapshot.auto-update-stale=false')) snapshot = true
      if (when === 'after snapshot' && snapshot && !staged && argv.includes('op') && argv.includes('log')) stage()
    })
    const git = (...args: string[]) => gitRaw(repo, args, env)
    const path = join(repo, 'f')
    function stage() {
      writeFileSync(path, 'index-only\n')
      git('add', '--', 'f')
      writeFileSync(path, 'working\n')
      staged = true
    }
    record('base', { f: 'base\n' })
    jj('new')
    const target = record('both', { f: 'working\n', g: 'second\n' })
    const before = op()
    const head = git('rev-parse', 'HEAD')
    if (when === 'before preview') stage()
    const { form } = await preview(query('split', target), when === 'before preview' ? 'gitIndex' : null)
    if (when === 'after preview') stage()
    const reply = await post({ ...form, files: ['f'], description: 'part' })
    assert.ok(staged)
    assert.equal(git('show', ':f'), 'index-only\n')
    assert.equal(readFileSync(path, 'utf8'), 'working\n')
    assert.equal(git('rev-parse', 'HEAD'), head)
    assert.equal(op(), before)
    assert.equal(id(), target)
    assert.equal(rehearsal, when === 'during rehearsal' || when === 'after snapshot')
    assert.equal(snapshot, when === 'after snapshot')
    assert.equal(split, false)
    refused(reply, 409, 'worktree-dirty')
  })
}

test('split checks unmerged entries outside the selected revision even without a merge marker', { skip: !HAS_JJ }, async t => {
  const { repo, env, record, jj, op, query, preview, post } = fixture(t, 'colocated')
  record('base', { a: 'one\n', b: 'two\n' })
  jj('new')
  const target = record('both', { f: 'first\n', g: 'second\n' })
  const before = op()
  const git = (...args: string[]) => gitRaw(repo, args, env)
  const [a, b] = git('rev-parse', ':a', ':b').trim().split('\n')
  execFileSync('git', ['update-index', '--index-info'], { cwd: repo, env,
    input: `0 ${'0'.repeat(a.length)}\ta\n100644 ${a} 2\ta\n100644 ${b} 3\ta\n` })
  const entries = git('ls-files', '-u')
  assert.ok(entries.includes(a) && entries.includes(b))
  const { form } = await preview(query('split', target), 'gitIndex')
  refused(await post({ ...form, files: ['f'], description: 'part' }), 409, 'worktree-dirty')
  assert.equal(op(), before)
  assert.equal(git('ls-files', '-u'), entries)
})

test('split checks an index lock in the linked checkout instead of the primary worktree', { skip: !HAS_JJ }, async t => {
  const { repo, env, record, op, query, preview } = fixture(t, 'linked')
  const target = record('both', { a: 'updated\n', b: 'added\n' })
  const dir = gitRaw(repo, ['rev-parse', '--absolute-git-dir'], env).trim()
  assert.notEqual(dir, join(repo, '.git'))
  const before = op()
  await preview(query('split', target))
  writeFileSync(join(dir, 'index.lock'), 'busy', { flag: 'wx' })
  await preview(query('split', target), 'gitIndex')
  assert.equal(op(), before)
  assert.equal(readFileSync(join(dir, 'index.lock'), 'utf8'), 'busy')
})

test('a colocated split accepts recorded edits outside the index and updates Git HEAD', { skip: !HAS_JJ }, async t => {
  const { repo, env, record, jj, query, preview, apply, id } = fixture(t, 'colocated')
  record('base', { f: 'base\n' })
  jj('new')
  const target = record('both', { f: 'working\n', g: 'second\n' })
  const { form } = await preview(query('split', target))
  const result = await apply({ ...form, files: ['f'], description: 'part' })
  assert.equal(result.remainder, id())
  assert.equal(gitRaw(repo, ['rev-parse', 'HEAD'], env).trim(), result.focus)
  assert.equal(gitRaw(repo, ['show', ':f'], env), 'working\n')
  assert.equal(gitRaw(repo, ['diff', '--cached', '--name-only'], env), '')
  assert.equal(readFileSync(join(repo, 'g'), 'utf8'), 'second\n')
})

test('a late snapshot retires the split without separating or discarding any file', { skip: !HAS_JJ }, async t => {
  const { repo, record, id, field, files, query, preview, post } = fixture(t)
  const target = record('both', { first: 'one\n', second: 'two\n' })
  const { info, form } = await preview(query('split', target))
  writeFileSync(join(repo, 'late'), 'after preview\n')
  refused(await post({ ...form, files: ['first'], description: 'part' }), 409, 'worktree-stale')
  assert.notEqual(id(), target)
  assert.equal(field('change_id'), info.source.changeId)
  assert.equal(field('description'), 'both')
  assert.deepEqual(files('@'), ['first', 'late', 'second'])
})

test('changing the affected bookmark set retires an abandon confirmation even with unchanged commits', { skip: !HAS_JJ }, async t => {
  const { jj, record, id, op, query, preview, post } = fixture(t)
  const target = record('ancestor', { ancestor: 'old\n' })
  jj('new', '-m', 'current')
  const { form } = await preview(query('abandon', target))
  jj('bookmark', 'create', 'added', '-r', target)
  const before = op()
  refused(await post(form), 409, 'worktree-stale')
  assert.equal(op(), before)
  assert.equal(id('added'), target)
  assert.equal(id(), form.head)
})

test('abandon preserves a bookmark added between rehearsal and command execution', { skip: !HAS_JJ }, async t => {
  let rehearsed = false
  let external: string | undefined
  const { jj, id, record, op, query, preview, post } = fixture(t, 'jujutsu', ({ argv }) => {
    if (!argv.includes('abandon')) return
    if (argv.includes('--no-integrate-operation')) {
      rehearsed = true
      return
    }
    if (external) return
    jj('bookmark', 'create', 'late', '-r', target)
    external = op()
  })
  const target = record('remove', { source: 'keep\n' })
  jj('new', '-m', 'current')
  const { info, form } = await preview(query('abandon', target))
  assert.deepEqual(info.source.bookmarks, [])
  const { status, body } = await post(form)
  assert.ok(rehearsed && external)
  assert.deepEqual([status, body.error?.code, id('bookmarks(exact:"late")')], [409, 'worktree-stale', target])
  assert.equal(id(), form.head)
  assert.equal(op(), external)
})

test('a hidden source is stale but unrelated workspace activity does not invalidate the selected revision', { skip: !HAS_JJ }, async t => {
  const { home, add, run, jj, record, id, op, query, get, preview, apply, post } = fixture(t)
  const target = record('side', { side: 'side\n' })
  jj('new', 'root()', '-m', 'current')
  add('review', 'root()')
  const params = query('duplicate', target)
  const { form } = await preview(params)
  run(join(home, 'review'), 'new', '-m', 'independent edit')
  const review = id('review@')
  const result = await apply(form)
  assert.equal(result.head, form.head)
  assert.equal(id('review@'), review)
  jj('abandon', target)
  const before = op()
  refused(await get(params), 409, 'worktree-stale')
  refused(await post(form), 409, 'worktree-stale')
  assert.equal(op(), before)
})

test('revision requests reject malformed ids, selection, scope and action fields without taking a snapshot', { skip: !HAS_JJ }, async t => {
  const { home, repo, id, add, op, record, query, get, preview, post } = fixture(t)
  const target = record('source', { file: 'only\n' })
  add('review', 'root()')
  const review = join(home, 'review')
  const params = query('duplicate', target)
  const { form } = await preview(params)
  const before = op()
  writeFileSync(join(repo, 'pending'), 'do not snapshot\n')
  for (const invalid of [
    { action: 'delete' }, { target: '@' }, { target: `${target} | @` }, { target: target.slice(0, 12) },
    { head: '@' }, { selected: [] }, { selected: [repo, review] }, { selected: [repo, repo] },
  ]) {
    refused(await get({ ...params, ...invalid } as Record<string, string | string[] | boolean>), 400, 'bad-request')
    refused(await post({ ...form, ...invalid }), 400, 'bad-request')
  }
  for (const invalid of [
    { target: [target, target] }, { action: 'rebase', destination: '@' }, { action: 'rebase', descendants: '1' },
    { action: 'abandon', retainBookmarks: 'yes' },
  ]) refused(await get({ ...params, ...invalid }), 400, 'bad-request')
  for (const invalid of [
    { force: true }, { selected: repo }, { workspace: undefined }, { fingerprint: undefined }, { description: 'ignored' },
    { action: 'abandon', retainBookmarks: 'false' }, { action: 'rebase', destination: 'root()' },
    { action: 'rebase', destination: target, descendants: 'true' }, { action: 'squash', destination: target },
    { action: 'split', files: ['file'] }, { action: 'split', files: ['file'], description: 'invalid\0message' },
  ]) refused(await post({ ...form, ...invalid }), 400, 'bad-request')
  for (const invalid of [{ selected: [review] }, { scopeId: 'unknown' }, { scopeId: 'legacy' }]) {
    refused(await get({ ...params, ...invalid } as unknown as Record<string, string | string[] | boolean>), 403, 'forbidden')
    refused(await post({ ...form, ...invalid }), 403, 'forbidden')
  }
  assert.equal(op(), before)
  assert.equal(id(), form.head)
})

test('Git rejects Jujutsu revision queries and writes', async t => {
  const { get, post } = fixture(t, 'git')
  const params = { action: 'duplicate', head: '1'.repeat(40), target: '1'.repeat(40) }
  refused(await get(params), 400, 'bad-request')
  refused(await post({ ...params, workspace: 'default', fingerprint: 'a'.repeat(64) }), 400, 'bad-request')
})
