import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import type { OperationQuery, OperationView } from '../dist/core/operations.js'
import { jjOperationDetail, jjOperations, resolveJjOperation } from '../dist/node/jj/operations.js'
import { JujutsuRunner } from '../dist/node/jj/runner.js'
import { createFakeSubprocess } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

function fixture(t: TestContext) {
  const context = jujutsuFixture(t)
  const { env, repo } = context
  const commands: string[][] = []
  const subprocess = createFakeSubprocess({ env, beforeSpawn: ({ argv }) => commands.push(argv) })
  const runner = new JujutsuRunner({ subprocess } as never)
  const signal = new AbortController().signal
  const page = { skip: 0, limit: 50 }
  const list = (options: Partial<OperationQuery> = {}) => jjOperations(runner, repo, { ...page, ...options }, signal)
  const detail = (id: string, view: OperationView['view'], options: Partial<OperationView> = {}) =>
    jjOperationDetail(runner, repo, { ...page, id, view, ...options }, signal)
  const resolve = (id: string, parent?: string) => resolveJjOperation(runner, repo, { id, parent }, signal)
  t.after(() => {
    for (const command of commands) {
      assert.ok(command.includes('--ignore-working-copy'))
      assert.ok(command.includes('--at-op=@') || command.some(arg => /^--at-op=[a-f0-9]{128}$/u.test(arg)))
    }
  })
  return { ...context, list, detail, resolve }
}

test('operation pages filter before slicing, omit command arguments and reject a moved anchor', { skip: !HAS_JJ }, async t => {
  const { repo, home, jj, add, run, op, list } = fixture(t)
  jj('describe', '-m', 'private command argument')
  add('other', '@')
  run(join(home, 'other'), 'describe', '-m', 'second workspace')
  const other = op()
  writeFileSync(join(repo, 'tracked'), 'recorded\n')
  jj('status')
  const current = op()
  const first = await list({ limit: 1 })
  assert.deepEqual(first.filters, ['default', 'other'])
  assert.equal(first.next, 1)
  assert.equal(first.truncated, false)
  assert.equal(first.entries[0].id, current)
  assert.ok(first.entries[0].time > 0 && first.entries[0].time < 1e11)
  assert.ok(first.entries[0].kind === 'jj' && first.entries[0].current && first.entries[0].snapshot)
  const rest = await list({ skip: first.next, anchor: first.anchor })
  assert.equal(rest.next, null)
  assert.equal(rest.entries[0].id, other)
  assert.doesNotMatch(JSON.stringify(rest), /attributes|private command argument/u)
  const filtered = await list({ search: 'DESCRIBE', filter: 'other', limit: 1 })
  assert.deepEqual(filtered.entries.map(entry => entry.id), [other])
  assert.equal(filtered.next, null)
  assert.deepEqual((await list({ search: 'private command argument' })).entries, [])
  await assert.rejects(list({ anchor: first.anchor, skip: 1, filter: 'other' }), { code: 'ref-stale' })
  jj('new')
  await assert.rejects(list({ anchor: first.anchor, skip: 1 }), { code: 'ref-stale' })
})

test('custom log templates and aliases cannot replace operation identities or expose command arguments', { skip: !HAS_JJ }, async t => {
  const { home, jj, read, op, list, detail, resolve } = fixture(t)
  const parent = op()
  jj('--config', 'fixture.note="private argument"', 'describe', '-m', 'subject')
  assert.match(read('op', 'log', '-G', '-n1', '-T', 'self.attributes()'), /private argument/u)
  const id = op()
  writeFileSync(join(home, 'jj.toml'), `
[templates]
op_log = 'self.attributes()'
op_summary = 'self.attributes()'
commit_summary = 'self.description()'
[template-aliases]
id = '"${parent}"'
`)
  const diff = await detail(id, 'diff')
  assert.doesNotMatch(diff.diff, /private argument|fixture.note/u)
  assert.ok(diff.commits.some(commit => commit.subject === 'subject'))
  writeFileSync(join(home, 'jj.toml'), `'json(x)' = '"overridden"'\n`, { flag: 'a' })
  assert.equal((await resolve(id)).parent, parent)
  const result = await list()
  assert.equal(result.entries[0].id, id)
  assert.doesNotMatch(JSON.stringify(result), /private argument|fixture.note/u)
})

test('abandon links both versions and preserves the recorded graph and working copy when compared to today', { skip: !HAS_JJ }, async t => {
  const { repo, jj, field, op, list, detail } = fixture(t)
  jj('describe', '-m', 'base')
  const base = field('commit_id')
  jj('new', '-m', 'lost change')
  const created = op()
  const lost = field('commit_id')
  jj('bookmark', 'create', 'rescue')
  const before = op()
  jj('abandon', '@')
  const abandon = op()
  const replacement = field('commit_id')
  jj('new', '-m', 'today')
  const current = op()
  const today = field('commit_id')
  writeFileSync(join(repo, 'pending'), 'not recorded\n')

  const ids = (await list({ search: lost.toUpperCase() })).entries.map(entry => entry.id)
  assert.ok(ids.includes(created) && ids.includes(abandon) && ids.includes(before))
  const diff = await detail(abandon, 'diff')
  assert.deepEqual([diff.from, diff.to], [before, abandon])
  assert.match(diff.diff, /Changed working copy default@/u)
  assert.match(diff.diff, /Changed local bookmarks:\nrescue:/u)
  assert.deepEqual(diff.commits.map(commit => commit.sha).sort(), [lost, replacement].sort())
  const preview = await detail(abandon, 'before', { limit: 1 })
  assert.equal(preview.to, before)
  assert.equal(preview.next, 1)
  assert.equal(preview.commits[0].sha, lost)
  assert.equal(preview.commits[0].subject, 'lost change')
  assert.equal(preview.commits[0].workingCopy, true)
  assert.deepEqual(preview.commits[0].names, ['rescue'])
  assert.deepEqual(preview.commits[0].parents, [base])
  const older = await detail(abandon, 'before', { skip: preview.next, limit: 1 })
  assert.equal(older.next, null)
  assert.deepEqual(older.commits.map(commit => commit.sha), [base])
  assert.deepEqual((await detail(abandon, 'after')).commits.map(commit => commit.sha), [replacement, base])
  for (const [view, from] of [['compareBefore', before], ['compareAfter', abandon]] as const) {
    const compared = await detail(abandon, view)
    assert.deepEqual([compared.from, compared.to], [from, current])
    assert.ok(compared.commits.some(commit => commit.sha === today))
  }
  assert.equal(op(), current)
  assert.equal(field('commit_id'), today)
  assert.equal(readFileSync(join(repo, 'pending'), 'utf8'), 'not recorded\n')
})

test('a snapshot displays its patch and a later conflicting merge identifies the affected commit', { skip: !HAS_JJ }, async t => {
  const { repo, jj, op, field, detail } = fixture(t)
  jj('describe', '-m', 'left')
  writeFileSync(join(repo, 'file'), 'left content\n')
  jj('status')
  const left = field('commit_id')
  const diff = await detail(op(), 'diff')
  assert.match(diff.diff, /\n\+left content\n/u)
  assert.doesNotMatch(diff.diff, /\0/u)
  jj('new', 'root()', '-m', 'right')
  writeFileSync(join(repo, 'file'), 'right content\n')
  jj('new', left, '@', '-m', 'merge')
  const merge = field('commit_id')
  assert.equal((await detail(op(), 'diff')).commits.find(row => row.sha === merge)?.conflict, true)
  assert.equal((await detail(op(), 'after')).commits[0].conflict, true)
})

test('oversized patches fall back to a complete file summary with paginated commit links', { skip: !HAS_JJ }, async t => {
  const { repo, jj, field, op, detail } = fixture(t)
  const old = field('commit_id')
  writeFileSync(join(repo, 'large'), 'long text\n'.repeat(230_000))
  jj('--config', 'snapshot.max-new-file-size=3000000', 'status')
  const id = op()
  const diff = await detail(id, 'diff', { limit: 1 })
  assert.equal(diff.truncated, true)
  assert.match(diff.diff, /\nA large\n/u)
  assert.doesNotMatch(diff.diff, /long text/u)
  assert.equal(diff.next, 1)
  const rest = await detail(id, 'diff', { limit: 1, skip: diff.next })
  assert.equal(rest.next, null)
  assert.deepEqual([...diff.commits, ...rest.commits].map(row => row.sha).sort(), [old, field('commit_id')].sort())
})

test('reading a fork never reconciles it, and comparing a subsequent merge requires its actual parent', { skip: !HAS_JJ }, async t => {
  const { jj, op, list, detail, resolve } = fixture(t)
  const base = op()
  jj('new', '-m', 'first')
  const first = op()
  jj(`--at-op=${base}`, 'new', '-m', 'parallel')
  await assert.rejects(list(), { code: 'diverged' })
  await assert.rejects(detail(first, 'after'), { code: 'diverged' })
  assert.throws(op, /more than one operation/u)
  jj('status')
  const merge = op()
  const { entry, parent, heads } = await resolve(merge)
  assert.equal(parent, null)
  assert.deepEqual(heads, [merge])
  assert.equal(entry.parents.length, 2)
  assert.ok(entry.parents.includes(first))
  await assert.rejects(detail(merge, 'diff'), { code: 'bad-request' })
  await assert.rejects(resolve(merge, base), { code: 'bad-request' })
  for (const parent of entry.parents) {
    const diff = await detail(merge, 'diff', { parent })
    assert.deepEqual([diff.from, diff.to], [parent, merge])
  }
  assert.equal(op(), merge)
})

test('recover and preview reject retained objects outside the reachable log and revision expressions', { skip: !HAS_JJ }, async t => {
  const { jj, op, detail, resolve } = fixture(t)
  jj('describe', '-m', 'old')
  const old = op()
  jj('new')
  jj('op', 'abandon', old)
  const current = op()
  assert.equal(jj('--ignore-working-copy', `--at-op=${old}`, 'op', 'log', '-G', '-n1', '-T', 'id'), old)
  await assert.rejects(resolve(old), { code: 'not-found' })
  await assert.rejects(detail(old, 'after'), { code: 'not-found' })
  await assert.rejects(resolve('@-'), { code: 'bad-request' })
  await assert.rejects(resolve(current.slice(0, 12)), { code: 'bad-request' })
  assert.equal(op(), current)
})
