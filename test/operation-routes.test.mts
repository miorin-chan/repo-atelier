import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { callJson, git, postJson, route } from './.helpers/host-harness.mts'
import { jujutsuFixture } from './.helpers/jujutsu.mts'
import { HAS_JJ } from './.helpers/working-tree.mts'

function fixture(t: TestContext, vcs: 'git' | 'jujutsu') {
  const context = jujutsuFixture(t, vcs)
  const { repo, routes } = context
  const endpoint = (name: string) => {
    const found = routes.find(r => r.path === `/api/vcs.${name}`)
    assert.ok(found, `missing ${name} route`)
    return found
  }
  const get = (name: string, params: Record<string, string | string[]> = {}) => {
    const api = endpoint(name)
    return callJson(api.fetch, route(api.path, { scopeId: 'session', repo, ...params }))
  }
  const post = (fields: object, headers?: Record<string, string>) => {
    const api = endpoint('recovery')
    return postJson(api.fetch, api.path, { scopeId: 'session', repo, selected: [repo], ...fields }, headers)
  }
  return { ...context, get, post }
}

function refused(result: Awaited<ReturnType<typeof postJson>>, status = 400, code = 'bad-request') {
  assert.deepEqual([result.status, result.body.error?.code], [status, code], JSON.stringify(result.body))
}

test('only the enclosing conversation checkout can turn a reflog selection into a branch', async t => {
  const { repo, env, get, post } = fixture(t, 'git')
  const run = (...args: string[]) => git(repo, args, env).trim()
  run('commit', '--allow-empty', '-m', 'initial')
  const initial = run('rev-parse', 'HEAD')
  run('commit', '--allow-empty', '-m', 'next')
  const page = await get('operations', { scopeId: 'workspace', limit: '1' })
  assert.equal(page.status, 200, JSON.stringify(page.body))
  assert.equal(page.body.entries.length, 1)
  const { id, selector, before } = page.body.entries[0]
  assert.equal(before, initial)
  const request = { id, selector, action: 'branch', side: 'before', name: 'found' }
  const { body: impact, status } = await post(request)
  assert.equal(status, 200, JSON.stringify(impact))
  assert.equal(impact.to, initial)
  const confirmed = { ...request, fingerprint: impact.fingerprint }
  for (const fields of [{ scopeId: 'workspace' }, { scopeId: 'legacy' }, { scopeId: 'parent' }, { selected: ['/'] }, { worktree: repo }]) {
    refused(await post({ ...confirmed, ...fields }), 403, 'forbidden')
  }
  refused(await post(confirmed, { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }), 403, 'forbidden')
  for (const fields of [{ selected: [repo, repo] }, { sha: initial }, { side: 'HEAD' }, { selector: 'HEAD~1' },
    { parent: id }, { action: 'undo' }, { fingerprint: null }, { fingerprint: '' }, { action: 'moveBranch' }]) {
    refused(await post({ ...confirmed, ...fields }))
  }
  assert.equal(run('branch', '--list', 'found'), '')
  const applied = await post(confirmed)
  assert.equal(applied.status, 200, JSON.stringify(applied.body))
  assert.equal(run('rev-parse', 'found'), initial)
})

test('history routes reject duplicate fields, invalid boundaries and selectors from another backend', async t => {
  const { get } = fixture(t, 'git')
  for (const params of [{ skip: '-1' }, { limit: '201' }, { skip: '1' }, { anchor: 'invalid' }, { search: 's'.repeat(201) },
    { search: ['one', 'two'] }, { filter: 'a\0b' }, { option: 'reset' }] as Record<string, string | string[]>[]) refused(await get('operations', params))
  for (const params of [{ id: 'a'.repeat(128), view: 'before' }, { id: '0'.repeat(64), view: 'after' },
    { id: 'a'.repeat(64), selector: 'HEAD@{1}', view: 'restore' }] as Record<string, string | string[]>[]) refused(await get('operation', params))
})

test('operation inspection and recovery preview leave unrecorded files outside the jj log', { skip: !HAS_JJ }, async t => {
  const { repo, get, post, op, jj } = fixture(t, 'jujutsu')
  jj('describe', '-m', 'recorded')
  const current = op()
  writeFileSync(join(repo, 'no-snapshot'), 'unrecorded\n')
  const page = await get('operations')
  assert.equal(page.status, 200, JSON.stringify(page.body))
  assert.equal(page.body.entries[0].id, current)
  const view = { id: current, view: 'before' }
  const detail = await get('operation', view)
  assert.equal(detail.status, 200, JSON.stringify(detail.body))
  assert.equal(detail.body.to, page.body.entries[0].parents[0])
  refused(await get('operation', { ...view, selector: 'HEAD@{0}' }))
  refused(await get('operation', { ...view, parent: '@-' }))
  refused(await post({ id: current, action: 'branch', side: 'after', name: 'invalid' }))
  refused(await post({ id: current, action: 'bookmark', side: 'before', sha: '0'.repeat(40), name: 'root' }))
  const preview = await post({ id: current, action: 'undo' })
  assert.equal(preview.status, 200, JSON.stringify(preview.body))
  assert.match(preview.body.fingerprint, /^[0-9a-f]{64}$/u)
  for (const scopeId of ['parent', 'workspace', 'global', 'legacy']) {
    const request = { scopeId, id: current, action: 'undo' }
    refused(await post(request), 403, 'forbidden')
    refused(await post({ ...request, fingerprint: preview.body.fingerprint }), 403, 'forbidden')
  }
  refused(await post({ id: current, action: 'undo', fingerprint: preview.body.fingerprint }), 409, 'worktree-dirty')
  assert.equal(readFileSync(join(repo, 'no-snapshot'), 'utf8'), 'unrecorded\n')
  assert.equal(op(), current)
})
