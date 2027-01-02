import assert from 'node:assert/strict'
import test from 'node:test'
import { createApi, createGitViewApi } from '../dist/react/api.js'

const anchor = '/root'
const root = '/second tree'
const scopeId = 'reader 1'
const path = 'one file'
const viewKey = 'key'
const target = { anchor, root, viewKey }
const parse = (url: RequestInfo | URL) => new URL(String(url), 'http://localhost').searchParams

test('a bound reader targets one sibling and sends freshness tokens only to the relevant reads', async () => {
  const calls: URLSearchParams[] = []
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.equal(init?.method, 'GET')
    const params = parse(url)
    assert.equal(params.get('scopeId'), scopeId)
    assert.equal(params.get('repo'), anchor)
    assert.equal(params.get('view'), 'git-readonly')
    assert.deepEqual(params.getAll('worktree'), [root])
    calls.push(params)
    return Response.json({ viewKey, repo: { path: root, name: 'second tree' }, indexVersion: 'index',
      fileVersions: { [path]: 'file' }, gitUpdate: 'unavailable', historyVersion: 'page' })
  }
  const signal = new AbortController().signal
  const probe = createGitViewApi(scopeId, { anchor, root }, { fetchImpl })
  assert.equal((await probe.probe(signal)).viewKey, viewKey)
  assert.equal(calls[0].get('probe'), '1')
  assert.ok(!calls[0].has('viewKey'))
  const status = await createGitViewApi(scopeId, target, { fetchImpl }).status(root)
  assert.deepEqual(status.stageHistory, { undo: null, redo: null })
  const selection = { ...target }
  const api = createGitViewApi(scopeId, selection, { fetchImpl, status })
  selection.anchor = '/another'
  assert.ok(Object.isFrozen(api))
  await api.status(root)
  const first = await api.log(root, { ref: 'all' })
  await api.log(root, { ref: 'all', skip: 10, historyVersion: first.historyVersion })
  assert.equal(calls.at(-1)!.get('historyVersion'), 'page')
  await api.refs(root, { kind: 'branch', search: 'a' })
  await api.commit(root, 'a')
  await api.diff(root, { scope: 'commit', path, rev: 'a' })
  await api.file(root, { scope: 'commit', path, rev: 'a' })
  await api.treeSearch(root, { scope: 'commit', rev: 'a' }, 'a')
  assert.ok(calls.every(p => !p.has('indexVersion') && !p.has('fileVersion')))
  const working = calls.length
  await api.tree(root, { scope: 'worktree', path: '' })
  await api.contentSearch(root, { scope: 'worktree' }, 'text')
  await api.untracked(root, 'folder/')
  await api.file(root, { scope: 'worktree', path: 'constructor' })
  assert.ok(calls.every(p => !p.has('fileVersion')))
  await api.file(root, { scope: 'worktree', path })
  await api.diff(root, { scope: 'staged', path })
  await api.diff(root, { scope: 'unstaged', path })
  assert.ok(calls.slice(-3).every(p => p.get('fileVersion') === 'file'))
  assert.ok(calls.slice(working).every(p => p.get('indexVersion') === 'index'))
  assert.ok(calls.slice(1).every(p => p.get('viewKey') === viewKey))
})

test('read-only transport rejects ordinary actions, remote previews and multi-tree selectors before dispatch', async () => {
  const calls: (RequestInfo | URL)[] = []
  const fetchImpl: typeof fetch = async url => {
    calls.push(url)
    return Response.json({ viewKey })
  }
  const api = createGitViewApi(scopeId, target, { fetchImpl })
  for (const rejected of [
    () => api.repositories(), () => api.overview(() => {}), () => api.editableFile(root, path),
    () => api.file(anchor, { scope: 'index', path }), () => api.diff(root, { scope: 'stash', path }),
    () => api.tree(root, { scope: 'worktree', path: '', ignored: true }), () => api.refs(root, { kind: 'remote' }),
    () => api.refs(root, { kind: 'branch', base: 'refs/heads/main' }), () => api.log(root, { worktrees: [root, anchor] }),
    () => api.compare(root, { path, base: { scope: 'commit', rev: 'a' }, version: { scope: 'worktree' } }),
    () => api.remoteTags(root, 'origin'), () => api.fetch(root, { mode: 'auto' }), () => api.sync(root),
    () => api.stage(root, { scope: 'unstaged', path }), () => api.snapshotImpact(root, 'a', new AbortController().signal),
  ]) await assert.rejects(rejected, { code: 'forbidden' })
  assert.throws(() => api.watch(root, [anchor], () => {}, () => {}), { code: 'forbidden' })
  assert.deepEqual(calls, [])
  await createApi(scopeId, { fetchImpl }).sync(root)
  assert.deepEqual(calls, ['/api/vcs.sync'])
})

test('retired identities and stale results invalidate the right view without reporting cancellations or ordinary failures', async () => {
  const failures: string[] = []
  let response: Response
  const api = createGitViewApi(scopeId, target, { onFailure: code => failures.push(code), fetchImpl: async () => response })
  for (const code of ['stale-diff', 'ref-stale', 'no-session', 'no-cwd', 'forbidden', 'not-a-repo', 'not-found']) {
    response = Response.json({ error: { code } }, { status: 409 })
    await assert.rejects(api.log(root), { code })
  }
  for (const body of [{}, { viewKey: 'other' }, { viewKey, repo: { path: anchor } }]) {
    response = Response.json(body)
    await assert.rejects(api.status(root), { code: 'not-a-repo' })
  }
  response = Response.json({ error: { code: 'stale-diff' } }, { status: 409 })
  await assert.rejects(api.status(root, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(failures, ['stale-diff', 'ref-stale', 'no-session', 'no-cwd', 'forbidden', 'not-a-repo',
    'not-a-repo', 'not-a-repo', 'not-a-repo'])
})

test('watch binds the same target, distinguishes manual fallback from recovery and drops late events', () => {
  const events: unknown[] = []
  let source!: Stream
  class Stream extends EventTarget {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    readyState = 1
    query: URLSearchParams
    constructor(url: string | URL) { super(); this.query = parse(url); source = this }
    close() { this.readyState = Stream.CLOSED }
  }
  const watch = (watchRoot: string) => createGitViewApi(scopeId, { anchor, root: watchRoot, viewKey }, {
    EventSourceImpl: Stream as unknown as typeof EventSource, onManual: manual => events.push(manual),
  }).watch(watchRoot, [], () => events.push('ready'), domains => events.push(domains), () => events.push('reconnect'))
  const stop = watch(root)
  assert.deepEqual(Object.fromEntries(source.query), { scopeId, repo: anchor, worktree: root, view: 'git-readonly', viewKey })
  source.dispatchEvent(new MessageEvent('ready', { data: '{"manual":true}' }))
  source.dispatchEvent(new Event('error'))
  source.dispatchEvent(new MessageEvent('ready', { data: '{}' }))
  source.dispatchEvent(new MessageEvent('invalidate', { data: '{"domains":["working"]}' }))
  stop()
  assert.equal(source.readyState, Stream.CLOSED)
  source.dispatchEvent(new Event('error'))
  source.dispatchEvent(new Event('ready'))
  source.dispatchEvent(new MessageEvent('invalidate', { data: '{"domains":["history"]}' }))
  assert.deepEqual(events, [true, 'ready', true, false, 'ready', 'reconnect', ['working']])
  const stopAnchor = watch(anchor)
  assert.ok(!source.query.has('worktree'))
  stopAnchor()
})
